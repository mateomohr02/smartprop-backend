import {
  ApiErrorResponseSchema,
  AuthProvidersSchema,
  TotpVerifyResponseSchema,
  apiSuccessSchema,
} from "@smartprop/shared";
import { randomBytes } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseSetCookies } from "../../test-utils/auth-harness.js";
import {
  APP_BASE_URL,
  bhOf,
  FAILURE_URL,
  SUCCESS_PREFIX,
  startGoogleWorld,
  type GoogleWorld,
} from "../../test-utils/google-world.js";

const Envelope = apiSuccessSchema(TotpVerifyResponseSchema);
const ProvidersEnvelope = apiSuccessSchema(AuthProvidersSchema);
const SUB_A = "google-sub-owner-a-0001";
const SUB_B = "google-sub-owner-b-0002";

describe("Inicio de sesion con Google (D28, L12)", () => {
  let w: GoogleWorld;
  beforeAll(async () => {
    w = await startGoogleWorld();
  });
  afterEach(async () => {
    await w.h.reset();
    w.rebuild();
  });
  afterAll(async () => {
    await w?.h.close();
  });

  const ownerA = () => ({ email: w.h.seed.a.ownerEmail, sub: SUB_A });
  const googleSubOf = async (userId: string) =>
    (await w.h.migrator.query(`SELECT "googleSub" FROM "User" WHERE "id" = $1`, [userId])).rows[0]
      .googleSub as string | null;
  /** El estado del tenant solo lo cambia el superadmin (trigger `tenant_protect_columns`). */
  const setTenantStatus = async (status: string): Promise<void> => {
    await w.h.migrator.query("BEGIN");
    await w.h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
    await w.h.migrator.query(`UPDATE "Tenant" SET "status" = $2 WHERE "id" = $1`, [
      w.h.seed.a.id,
      status,
    ]);
    await w.h.migrator.query("COMMIT");
  };
  const auditActions = async () =>
    (await w.h.migrator.query(`SELECT "action", "after" FROM "AuditLog" ORDER BY "createdAt"`))
      .rows;

  function expectGenericFailure(res: request.Response): void {
    expect(res.status).toBe(302);
    expect(res.headers.location).toBe(FAILURE_URL);
    // Ninguna sesion ni ticket; la cookie del flujo se descarta.
    const cookies = parseSetCookies(res);
    expect(Object.keys(cookies)).toEqual(["sp_google"]);
    expect(cookies.sp_google!.attrs).toContain("Max-Age=0");
  }

  describe("GET /auth/providers y apagado", () => {
    it("con Google configurado dice { google: true } y sin secretos", async () => {
      const res = await request(w.app).get("/api/v1/auth/providers");
      expect(res.status).toBe(200);
      expect(ProvidersEnvelope.parse(res.body).data).toEqual({ google: true });
      expect(JSON.stringify(res.body)).not.toMatch(/client|secret/i);
    });

    it("sin Google configurado: providers dice false y inicio, callback e intercambio responden 404", async () => {
      const off = w.h.app; // la app del arnes no trae Google
      const providers = await request(off).get("/api/v1/auth/providers");
      expect(ProvidersEnvelope.parse(providers.body).data).toEqual({ google: false });
      expect((await request(off).get("/api/v1/auth/google/start")).status).toBe(404);
      expect((await request(off).get("/api/v1/auth/google/callback?code=a&state=b")).status).toBe(
        404,
      );
      const exchange = await request(off)
        .post("/api/v1/auth/google/exchange")
        .send({ ticket: "t".repeat(40), binding: "b".repeat(43) });
      expect(exchange.status).toBe(404);
    });
  });

  describe("GET /auth/google/start", () => {
    it("redirige a Google con state, nonce y PKCE S256, y deja la cookie httpOnly de vida corta", async () => {
      const { response, cookie } = await w.start();
      expect(response.status).toBe(302);
      const location = new URL(response.headers.location!);
      const request_ = w.provider.lastRequest!;
      expect(location.searchParams.get("state")).toBe(request_.state);
      expect(location.searchParams.get("nonce")).toBe(request_.nonce);
      expect(location.searchParams.get("code_challenge_method")).toBe("S256");
      expect(request_.state).not.toBe(request_.nonce);
      expect(response.headers["cache-control"]).toBe("no-store");

      const sp = parseSetCookies(response).sp_google!;
      expect(sp.attrs).toEqual(
        expect.arrayContaining([
          "HttpOnly",
          "Secure",
          "SameSite=Lax",
          "Max-Age=600",
          "Path=/api/v1/auth/google",
        ]),
      );
      const [state, nonce, verifier, bh] = cookie.split(".");
      // Cuarto segmento: el `bh` que mando el panel (hash del binding de SU navegador).
      expect(bh).toBe(bhOf(w.lastBinding));
      expect(state).toBe(request_.state);
      expect(nonce).toBe(request_.nonce);
      // El challenge de la URL es el SHA-256 del verifier de la cookie (PKCE).
      expect(request_.codeChallenge).toBe(
        (await import("node:crypto")).createHash("sha256").update(verifier!).digest("base64url"),
      );
    });

    it("exige bh (SHA-256 base64url de 43 caracteres): sin bh o mal formado redirige al fallo, sin cookie y sin llamar a Google", async () => {
      w.provider.lastRequest = null;
      for (const bh of [
        null,
        "",
        "corto",
        "b".repeat(42),
        "b".repeat(44),
        "b".repeat(42) + "=",
        "b".repeat(42) + ".",
      ]) {
        const { response } = await w.start({ bh });
        expect(response.status, String(bh)).toBe(302);
        expect(response.headers.location, String(bh)).toBe(FAILURE_URL);
        expect(response.headers["set-cookie"], String(bh)).toBeUndefined();
        expect(w.provider.lastRequest, String(bh)).toBeNull();
      }
      // Valores repetidos o en forma de arreglo tampoco sirven.
      const dup = await request(w.app).get(
        `/api/v1/auth/google/start?bh=${"b".repeat(43)}&bh=${"c".repeat(43)}`,
      );
      expect(dup.headers.location).toBe(FAILURE_URL);
    });

    it("cada inicio genera valores distintos", async () => {
      const first = await w.start();
      const second = await w.start();
      expect(first.cookie).not.toBe(second.cookie);
      expect(first.state).not.toBe(second.state);
    });
  });

  describe("callback exitoso", () => {
    it("primera vez: vincula el sub por email verificado y entrega un ticket en el origen del panel", async () => {
      const res = await w.signInWithGoogle(ownerA());
      expect(res.status).toBe(302);
      expect(res.headers.location!.startsWith(SUCCESS_PREFIX)).toBe(true);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.headers["referrer-policy"]).toBe("no-referrer");
      expect(await googleSubOf(w.h.seed.a.ownerId)).toBe(SUB_A);
      // Del tenant B no se toco nada.
      expect(await googleSubOf(w.h.seed.b.ownerId)).toBeNull();
      // La cookie del flujo se descarta.
      expect(parseSetCookies(res).sp_google!.attrs).toContain("Max-Age=0");
      // El callback NO abre sesion: no hay cookies de sesion ni refresh token.
      expect(Object.keys(parseSetCookies(res))).toEqual(["sp_google"]);
      expect(
        (
          await w.h.migrator.query(`SELECT 1 FROM "RefreshToken" WHERE "userId" = $1`, [
            w.h.seed.a.ownerId,
          ])
        ).rowCount,
      ).toBe(0);
    });

    it("el ticket se canjea por la MISMA sesion que el login con contrasena (cookies httpOnly, refresh, AuditLog)", async () => {
      const ticket = w.ticketOf(await w.signInWithGoogle(ownerA()));
      const res = await w.exchange(ticket);
      expect(res.status).toBe(200);
      expect(Envelope.parse(res.body).data).toMatchObject({
        requiresTwoFactor: false,
        redirectTo: "/panel",
        session: {
          role: "owner",
          user: { id: w.h.seed.a.ownerId, tenantId: w.h.seed.a.id },
          tenant: { id: w.h.seed.a.id },
        },
      });
      const cookies = parseSetCookies(res);
      expect(Object.keys(cookies).sort()).toEqual(["sp_access", "sp_refresh"]);
      for (const cookie of Object.values(cookies)) {
        expect(cookie.attrs).toEqual(
          expect.arrayContaining(["HttpOnly", "Secure", "SameSite=Lax"]),
        );
      }
      expect(cookies.sp_refresh!.attrs).toContain("Path=/api/v1/auth");
      expect(JSON.stringify(res.body)).not.toContain(cookies.sp_access!.value);

      // El access token sirve en el panel y el refresh rota como siempre.
      const ping = await request(w.app)
        .get("/api/v1/ping")
        .set("Authorization", `Bearer ${cookies.sp_access!.value}`);
      expect(ping.status).toBe(200);
      const refreshed = await request(w.app)
        .post("/api/v1/auth/refresh")
        .set("Cookie", `sp_refresh=${cookies.sp_refresh!.value}`);
      expect(refreshed.status).toBe(200);

      // AuditLog con el metodo `google`.
      const actions = await auditActions();
      expect(actions.map((a) => a.action)).toEqual(
        expect.arrayContaining(["auth.google_linked", "auth.login"]),
      );
      expect(actions.find((a) => a.action === "auth.login").after).toEqual({ method: "google" });
    });

    it("desde el segundo ingreso exige el mismo sub: sigue entrando y no vuelve a vincular", async () => {
      await w.signInWithGoogle(ownerA());
      const second = await w.signInWithGoogle(ownerA());
      expect(second.headers.location!.startsWith(SUCCESS_PREFIX)).toBe(true);
      const linked = (await auditActions()).filter((a) => a.action === "auth.google_linked");
      expect(linked).toHaveLength(1);
    });

    it("el email se compara normalizado (mayusculas y espacios de Google no cambian la cuenta)", async () => {
      const res = await w.signInWithGoogle({
        email: `  ${w.h.seed.a.ownerEmail.toUpperCase()} `,
        sub: SUB_A,
      });
      expect(res.headers.location!.startsWith(SUCCESS_PREFIX)).toBe(true);
    });

    it("un agente (no solo el dueno) tambien puede entrar con Google", async () => {
      const res = await w.signInWithGoogle({ email: w.h.seed.a.agentEmail, sub: "agent-sub-1" });
      const ticket = w.ticketOf(res);
      const session = await w.exchange(ticket);
      expect(Envelope.parse(session.body).data.session.role).toBe("agent");
    });

    it("una inmobiliaria en mora (past_due) puede entrar", async () => {
      await setTenantStatus("past_due");
      const res = await w.signInWithGoogle(ownerA());
      expect(res.headers.location!.startsWith(SUCCESS_PREFIX)).toBe(true);
    });
  });

  describe("rechazos: siempre el mismo resultado generico (SEC-14)", () => {
    it("email no verificado", async () => {
      expectGenericFailure(await w.signInWithGoogle({ ...ownerA(), emailVerified: false }));
      expect(await googleSubOf(w.h.seed.a.ownerId)).toBeNull();
    });

    it("usuario inexistente (no hay alta propia)", async () => {
      expectGenericFailure(await w.signInWithGoogle({ email: "nadie@example.com", sub: "x" }));
      expect(
        (await w.h.migrator.query(`SELECT 1 FROM "User" WHERE "emailNorm" = 'nadie@example.com'`))
          .rowCount,
      ).toBe(0);
    });

    it("un superadmin no entra por esta via y no se le vincula nada", async () => {
      expectGenericFailure(
        await w.signInWithGoogle({ email: w.h.seed.superadminEmail, sub: "root-sub" }),
      );
      expect(await googleSubOf(w.h.seed.superadminId)).toBeNull();
    });

    it("usuario desactivado", async () => {
      await w.h.migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        w.h.seed.a.ownerId,
      ]);
      expectGenericFailure(await w.signInWithGoogle(ownerA()));
      expect(await googleSubOf(w.h.seed.a.ownerId)).toBeNull();
    });

    it.each(["blocked", "purged"])("inmobiliaria en estado %s", async (status) => {
      await setTenantStatus(status);
      expectGenericFailure(await w.signInWithGoogle(ownerA()));
      expect(await googleSubOf(w.h.seed.a.ownerId)).toBeNull();
    });

    it("sub distinto en una cuenta ya vinculada: 401 generico, el vinculo no cambia y queda constancia sin datos", async () => {
      await w.signInWithGoogle(ownerA());
      const res = await w.signInWithGoogle({ ...ownerA(), sub: "otro-sub-de-un-atacante" });
      expectGenericFailure(res);
      expect(await googleSubOf(w.h.seed.a.ownerId)).toBe(SUB_A);
      const rejected = (await auditActions()).find((a) => a.action === "auth.google_rejected");
      expect(rejected.after).toEqual({ reason: "sub_mismatch" });
    });

    it("un sub que ya pertenece a otro usuario no se puede vincular a un segundo (indice unico)", async () => {
      await w.signInWithGoogle(ownerA());
      expectGenericFailure(await w.signInWithGoogle({ email: w.h.seed.b.ownerEmail, sub: SUB_A }));
      expect(await googleSubOf(w.h.seed.b.ownerId)).toBeNull();
      expect(await googleSubOf(w.h.seed.a.ownerId)).toBe(SUB_A);
    });

    it("todos los rechazos son indistinguibles entre si (misma redireccion, mismas cookies)", async () => {
      await w.signInWithGoogle(ownerA());
      const results = [
        await w.signInWithGoogle({ ...ownerA(), emailVerified: false }),
        await w.signInWithGoogle({ email: "nadie@example.com", sub: "x" }),
        await w.signInWithGoogle({ email: w.h.seed.superadminEmail, sub: "root" }),
        await w.signInWithGoogle({ ...ownerA(), sub: "otro" }),
      ];
      const shapes = results.map((r) => ({
        status: r.status,
        location: r.headers.location,
        cookies: Object.keys(parseSetCookies(r)),
      }));
      for (const shape of shapes) expect(shape).toEqual(shapes[0]);
    });
  });

  describe("rechazos del flujo (state, cookie, codigo)", () => {
    it("sin cookie, con la cookie alterada o con otro state: falla y Google ni se consulta", async () => {
      const calls = () => w.provider.exchangeCalls;
      const before = calls();
      expectGenericFailure(await w.signInWithGoogle(ownerA(), { cookie: null }));
      expectGenericFailure(await w.signInWithGoogle(ownerA(), { cookie: "x.y.z" }));
      expectGenericFailure(await w.signInWithGoogle(ownerA(), { state: "A".repeat(43) }));
      expect(calls()).toBe(before);
      expect(await googleSubOf(w.h.seed.a.ownerId)).toBeNull();
    });

    it("la cookie de otro flujo (nonce o verifier ajenos) no sirve", async () => {
      const other = await w.start();
      const mine = await w.start();
      // Cookie del flujo viejo con el state del nuevo: no coinciden.
      expectGenericFailure(
        await w.signInWithGoogle(ownerA(), { cookie: other.cookie, state: mine.state }),
      );
    });

    it("el codigo se usa una sola vez (repetir el callback falla)", async () => {
      const { state, cookie } = await w.start();
      w.provider.registerCode("repetido", {
        sub: SUB_A,
        email: w.h.seed.a.ownerEmail,
        emailVerified: true,
      });
      const first = await w.callback({ code: "repetido", state, cookie });
      expect(first.headers.location!.startsWith(SUCCESS_PREFIX)).toBe(true);
      expectGenericFailure(await w.callback({ code: "repetido", state, cookie }));
    });

    it("un id_token con otro nonce (el proveedor lo rechaza) falla", async () => {
      const { state, cookie } = await w.start();
      w.provider.registerCode(
        "nonce-malo",
        { sub: SUB_A, email: w.h.seed.a.ownerEmail, emailVerified: true },
        { nonce: "no-es-el-mio" },
      );
      expectGenericFailure(await w.callback({ code: "nonce-malo", state, cookie }));
    });

    it("Google devuelve error (la persona cancelo): vuelve al login sin canjear nada", async () => {
      const { state, cookie } = await w.start();
      const before = w.provider.exchangeCalls;
      const res = await w.callback({ state, cookie, extraQuery: { error: "access_denied" } });
      expectGenericFailure(res);
      expect(w.provider.exchangeCalls).toBe(before);
    });

    it("sin codigo o con parametros repetidos/arreglos: falla sin error 500", async () => {
      const { state, cookie } = await w.start();
      expectGenericFailure(await w.callback({ state, cookie }));
      const res = await request(w.app)
        .get(`/api/v1/auth/google/callback?code=a&code=b&state=${state}`)
        .set("Cookie", `sp_google=${cookie}`);
      expectGenericFailure(res);
    });
  });

  describe("redireccion final (sin redireccion abierta)", () => {
    it("siempre va al origen configurado, ignora cualquier parametro del request y del Host", async () => {
      const { state, cookie } = await w.start();
      w.provider.registerCode("c-open", {
        sub: SUB_A,
        email: w.h.seed.a.ownerEmail,
        emailVerified: true,
      });
      const ok = await request(w.app)
        .get(
          `/api/v1/auth/google/callback?code=c-open&state=${state}&redirect=https://evil.example&next=//evil.example&redirect_uri=https://evil.example`,
        )
        .set("Cookie", `sp_google=${cookie}`)
        .set("Host", "evil.example")
        .set("X-Forwarded-Host", "evil.example")
        .set("Origin", "https://evil.example")
        .set("Referer", "https://evil.example/");
      expect(new URL(ok.headers.location!).origin).toBe(APP_BASE_URL);
      expect(new URL(ok.headers.location!).pathname).toBe("/smartprop/sesion/google");

      const bad = await request(w.app)
        .get("/api/v1/auth/google/callback?code=zzz&state=zzz&redirect=https://evil.example")
        .set("Host", "evil.example");
      expect(bad.headers.location).toBe(FAILURE_URL);
    });
  });

  describe("POST /auth/google/exchange", () => {
    it("el ticket es de un solo uso", async () => {
      const ticket = w.ticketOf(await w.signInWithGoogle(ownerA()));
      expect((await w.exchange(ticket)).status).toBe(200);
      const again = await w.exchange(ticket);
      expect(again.status).toBe(401);
      expect(again.headers["set-cookie"]).toBeUndefined();
    });

    it("un ticket vencido, alterado o ajeno da el mismo 401 generico que un login invalido", async () => {
      const ticket = w.ticketOf(await w.signInWithGoogle(ownerA()));
      const login = await request(w.app)
        .post("/api/v1/auth/login")
        .send({ email: w.h.seed.a.ownerEmail, password: "incorrecta" });
      const forged = `${ticket.slice(0, -3)}AAA`;
      w.h.clock.advance(61_000);
      for (const value of [ticket, forged, "x".repeat(40)]) {
        const res = await w.exchange(value);
        expect(res.status).toBe(401);
        expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code: "UNAUTHORIZED" });
        expect(res.body).toEqual(login.body);
      }
    });

    it("el ticket no sirve si el usuario se desactivo despues del callback", async () => {
      const ticket = w.ticketOf(await w.signInWithGoogle(ownerA()));
      await w.h.migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        w.h.seed.a.ownerId,
      ]);
      expect((await w.exchange(ticket)).status).toBe(401);
      expect(
        (
          await w.h.migrator.query(`SELECT 1 FROM "RefreshToken" WHERE "userId" = $1`, [
            w.h.seed.a.ownerId,
          ])
        ).rowCount,
      ).toBe(0);
    });

    it("un ticket con el tenant de otro (aunque este bien firmado) no abre sesion: RLS lo oculta", async () => {
      const binding = randomBytes(32).toString("base64url");
      const forged = w.tickets.issue({
        userId: w.h.seed.a.ownerId,
        tenantId: w.h.seed.b.id,
        bh: bhOf(binding),
      });
      expect((await w.exchange(forged, undefined, binding)).status).toBe(401);
    });

    it("un ticket de un superadmin (aunque este bien firmado) no abre sesion", async () => {
      // El superadmin no tiene tenant: no hay ticket posible; con un tenant cualquiera tampoco encuentra la fila.
      const binding = randomBytes(32).toString("base64url");
      const forged = w.tickets.issue({
        userId: w.h.seed.superadminId,
        tenantId: w.h.seed.a.id,
        bh: bhOf(binding),
      });
      expect((await w.exchange(forged, undefined, binding)).status).toBe(401);
    });

    it("solo lo llama el servidor del panel: un Origin ajeno da 403 y el del panel o ninguno, no", async () => {
      const ticket = w.ticketOf(await w.signInWithGoogle(ownerA()));
      expect((await w.exchange(ticket, "https://evil.example")).status).toBe(403);
      expect((await w.exchange(ticket, "http://panel.test")).status).toBe(200);
    });

    describe("binding al navegador (anti login CSRF)", () => {
      const login401 = async () =>
        (
          await request(w.app)
            .post("/api/v1/auth/login")
            .send({ email: w.h.seed.a.ownerEmail, password: "incorrecta" })
        ).body;

      it("flujo normal: el ticket se canjea con el binding del navegador que inicio el flujo", async () => {
        const ticket = w.ticketOf(await w.signInWithGoogle(ownerA()));
        expect((await w.exchange(ticket)).status).toBe(200);
      });

      it("sin binding: 422 de validacion, no abre sesion y el ticket sigue sirviendo", async () => {
        const ticket = w.ticketOf(await w.signInWithGoogle(ownerA()));
        const res = await w.exchange(ticket, undefined, null);
        expect(res.status).toBe(422);
        expect(res.headers["set-cookie"]).toBeUndefined();
        expect((await w.exchange(ticket)).status).toBe(200);
      });

      it("binding mal formado: 422", async () => {
        const ticket = w.ticketOf(await w.signInWithGoogle(ownerA()));
        for (const binding of ["", "corto", "b".repeat(44), "b".repeat(42) + "!"]) {
          expect((await w.exchange(ticket, undefined, binding)).status, binding).toBe(422);
        }
      });

      it("binding ajeno (de otro navegador): el mismo 401 generico, sin cookies y SIN consumir el ticket de la victima", async () => {
        const victimTicket = w.ticketOf(await w.signInWithGoogle(ownerA()));
        const victimBinding = w.lastBinding;
        // El atacante inicio su propio flujo (otro binding) y quiere canjear el ticket de la victima.
        await w.start();
        const attackerBinding = w.lastBinding;
        expect(attackerBinding).not.toBe(victimBinding);
        const generic = await login401();
        const stolen = await w.exchange(victimTicket, undefined, attackerBinding);
        expect(stolen.status).toBe(401);
        expect(stolen.body).toEqual(generic);
        expect(stolen.headers["set-cookie"]).toBeUndefined();
        expect(
          (
            await w.h.migrator.query(`SELECT 1 FROM "RefreshToken" WHERE "userId" = $1`, [
              w.h.seed.a.ownerId,
            ])
          ).rowCount,
        ).toBe(0);
        // Un binding bien formado pero aleatorio tambien.
        expect(
          (await w.exchange(victimTicket, undefined, randomBytes(32).toString("base64url"))).status,
        ).toBe(401);
        // El ticket de la victima no se quemo: con SU binding entra.
        expect((await w.exchange(victimTicket, undefined, victimBinding)).status).toBe(200);
      });

      it("el hash del binding no es el binding: mandar el bh del ticket como binding no sirve", async () => {
        const ticket = w.ticketOf(await w.signInWithGoogle(ownerA()));
        const bh = ticket.split(".")[4]!;
        expect((await w.exchange(ticket, undefined, bh)).status).toBe(401);
      });
    });

    it("un cuerpo sin ticket valido es 422", async () => {
      const res = await request(w.app).post("/api/v1/auth/google/exchange").send({});
      expect(res.status).toBe(422);
    });
  });

  describe("datos personales (D28.7)", () => {
    it("ni el email de Google ni el sub ni el ticket aparecen en AuditLog, OutboxJob ni ErrorLog", async () => {
      const ticket = w.ticketOf(await w.signInWithGoogle(ownerA()));
      await w.exchange(ticket);
      await w.signInWithGoogle({ ...ownerA(), sub: "otro-sub" });
      for (const table of ["AuditLog", "OutboxJob", "ErrorLog"]) {
        const text = JSON.stringify((await w.h.migrator.query(`SELECT * FROM "${table}"`)).rows);
        expect(text, table).not.toContain(w.h.seed.a.ownerEmail);
        expect(text, table).not.toContain(SUB_A);
        expect(text, table).not.toContain("otro-sub");
        expect(text, table).not.toContain(ticket);
      }
    });

    it("la ultima columna es solo del sub: no hay otras de Google en User", async () => {
      const { rows } = await w.h.migrator.query(
        `SELECT column_name FROM information_schema.columns WHERE table_name = 'User' AND column_name ILIKE '%google%'`,
      );
      expect(rows.map((r) => r.column_name)).toEqual(["googleSub"]);
    });
  });

  describe("limites", () => {
    it("el inicio tiene rate limit por IP (429 al excederlo)", async () => {
      let last = 0;
      for (let i = 0; i < 61; i += 1) {
        last = (await request(w.app).get("/api/v1/auth/google/start")).status;
      }
      expect(last).toBe(429);
    });
  });

  it("SEC_B: el sub de B no se mezcla con A", async () => {
    await w.signInWithGoogle(ownerA());
    await w.signInWithGoogle({ email: w.h.seed.b.ownerEmail, sub: SUB_B });
    expect(await googleSubOf(w.h.seed.a.ownerId)).toBe(SUB_A);
    expect(await googleSubOf(w.h.seed.b.ownerId)).toBe(SUB_B);
  });
});
