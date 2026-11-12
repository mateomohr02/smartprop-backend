import {
  ApiErrorResponseSchema,
  LoginResponseSchema,
  TotpVerifyResponseSchema,
  apiSuccessSchema,
} from "@smartprop/shared";
import bcrypt from "bcryptjs";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { hashToken } from "../../src/shared/crypto/index.js";
import {
  cookieHeader,
  loginBody,
  PANEL_ORIGIN,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
} from "../../test-utils/auth-harness.js";

const LoginEnvelope = apiSuccessSchema(LoginResponseSchema);
const TotpEnvelope = apiSuccessSchema(TotpVerifyResponseSchema);

describe("POST /auth/login y /auth/login/2fa (L12, T7, SEC-07, SEC-14)", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });

  const login = (body: object) => request(h.app).post("/api/v1/auth/login").send(body);
  const fail = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code });
  };
  const refreshRows = async (where = "true") =>
    (await h.migrator.query(`SELECT * FROM "RefreshToken" WHERE ${where}`)).rows;

  describe("usuario de un tenant", () => {
    it("200: sesion + redirectTo /panel, cookies httpOnly y ningun token en el cuerpo", async () => {
      const res = await login(loginBody(h.passwords.ownerA));
      expect(res.status).toBe(200);
      const body = LoginEnvelope.parse(res.body).data;
      expect(body).toMatchObject({
        requiresTwoFactor: false,
        redirectTo: "/panel",
        session: {
          role: "owner",
          user: { id: h.seed.a.ownerId, tenantId: h.seed.a.id, email: h.seed.a.ownerEmail },
          tenant: { id: h.seed.a.id, slug: "inmo-a", status: "active" },
        },
      });
      expect(res.headers["cache-control"]).toBe("private, no-store");

      const cookies = parseSetCookies(res);
      expect(Object.keys(cookies).sort()).toEqual(["sp_access", "sp_refresh"]);
      for (const cookie of Object.values(cookies)) {
        expect(cookie.attrs).toEqual(
          expect.arrayContaining(["HttpOnly", "Secure", "SameSite=Lax"]),
        );
      }
      expect(cookies.sp_access!.attrs).toContain("Max-Age=900");
      expect(cookies.sp_access!.attrs).toContain("Path=/");
      expect(cookies.sp_refresh!.attrs).toContain("Path=/api/v1/auth");
      // 30 dias de refresh.
      expect(cookies.sp_refresh!.attrs).toContain(`Max-Age=${30 * 86_400}`);
      // Los tokens nunca viajan en el cuerpo (nada que guardar en localStorage).
      const text = JSON.stringify(res.body);
      expect(text).not.toContain(cookies.sp_access!.value);
      expect(text).not.toContain(cookies.sp_refresh!.value);
      expect(text).not.toMatch(/password|hash|totp/i);
    });

    it("el access token lleva la sesion (sid = familia del refresh) y solo se guarda el hash del refresh", async () => {
      const res = await login(loginBody(h.passwords.ownerA));
      const { sp_access: access, sp_refresh: refresh } = parseSetCookies(res);
      const claims = h.jwt.verify(access!.value)!;
      expect(claims).toMatchObject({ sub: h.seed.a.ownerId, tid: h.seed.a.id, role: "owner" });
      expect(claims.aud).toBe("panel");
      const rows = await refreshRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        userId: h.seed.a.ownerId,
        tenantId: h.seed.a.id,
        familyId: claims.sid,
        revokedAt: null,
        tokenHash: hashToken(refresh!.value),
      });
      expect(rows[0].tokenHash).not.toBe(refresh!.value);
      // Y sirve en el panel.
      const ping = await request(h.app)
        .get("/api/v1/ping")
        .set("Authorization", `Bearer ${access!.value}`);
      expect(ping.status).toBe(200);
      expect(ping.body.data).toMatchObject({ userId: h.seed.a.ownerId, sid: claims.sid });
    });

    it("el email se normaliza (mayusculas y espacios) y el rol sale de la base", async () => {
      const res = await login({
        email: `  ${h.seed.a.agentEmail.toUpperCase()} `,
        password: h.passwords.agentA.password,
      });
      expect(res.status).toBe(200);
      expect(LoginEnvelope.parse(res.body).data).toMatchObject({
        redirectTo: "/panel",
        session: { role: "agent" },
      });
    });

    it("422: email invalido, contrasena ausente o enorme; sin cookies", async () => {
      for (const body of [
        { email: "no-es-email", password: "x" },
        { email: h.seed.a.ownerEmail },
        { email: h.seed.a.ownerEmail, password: "" },
        { email: h.seed.a.ownerEmail, password: "x".repeat(129) },
        {},
      ]) {
        const res = await login(body);
        fail(res, 422, "VALIDATION_ERROR");
        expect(res.headers["set-cookie"]).toBeUndefined();
      }
    });

    it("401 generico: contrasena incorrecta, email inexistente y usuario inactivo son indistinguibles", async () => {
      await h.migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        h.seed.a.agentId,
      ]);
      const wrongPassword = await login({
        ...loginBody(h.passwords.ownerA),
        password: "otra-clave",
      });
      const unknown = await login({ email: "nadie@example.com", password: "otra-clave" });
      // Inactivo: con la contrasena CORRECTA tambien falla (SEC-05) y no dice que esta desactivado.
      const inactive = await login(loginBody(h.passwords.agentA));
      for (const res of [wrongPassword, unknown, inactive]) {
        fail(res, 401, "UNAUTHORIZED");
        expect(res.body).toEqual(wrongPassword.body);
        expect(res.headers["set-cookie"]).toBeUndefined();
      }
      expect(await refreshRows()).toHaveLength(0);
    });

    it("SEC-14: con email inexistente igual se compara contra un hash ficticio del mismo costo", async () => {
      const compare = vi.spyOn(bcrypt, "compare");
      await login({ email: "nadie@example.com", password: "otra-clave" });
      await login({ ...loginBody(h.passwords.ownerA), password: "otra-clave" });
      expect(compare).toHaveBeenCalledTimes(2);
      const hashes = compare.mock.calls.map((call) => String(call[1]));
      // Ambos hashes son bcrypt validos y del mismo costo (el del ficticio sale de la config).
      const costOf = (hash: string): string => /^\$2[aby]\$(\d\d)\$/.exec(hash)![1]!;
      expect(costOf(hashes[0]!)).toBe(costOf(hashes[1]!));
    });

    it("tenant en purged: no hay sesion; blocked/site_suspended/canceled entran y el estado viaja en la sesion (L12)", async () => {
      const setStatus = async (status: string) => {
        await h.migrator.query("BEGIN");
        await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
        await h.migrator.query(`UPDATE "Tenant" SET "status" = $1 WHERE "id" = $2`, [
          status,
          h.seed.a.id,
        ]);
        await h.migrator.query("COMMIT");
      };
      for (const status of ["blocked", "site_suspended", "canceled", "past_due"]) {
        await setStatus(status);
        const res = await login(loginBody(h.passwords.ownerA));
        expect(res.status, status).toBe(200);
        expect(LoginEnvelope.parse(res.body).data).toMatchObject({
          redirectTo: "/panel",
          session: { tenant: { status } },
        });
      }
      await setStatus("purged");
      fail(await login(loginBody(h.passwords.ownerA)), 401, "UNAUTHORIZED");
    });

    it("SEC-14: la sesion de A es de A; el login de B no toca a A", async () => {
      const a = await login(loginBody(h.passwords.ownerA));
      const b = await login(loginBody(h.passwords.ownerB));
      const claimsA = h.jwt.verify(parseSetCookies(a).sp_access!.value)!;
      const claimsB = h.jwt.verify(parseSetCookies(b).sp_access!.value)!;
      expect(claimsA.tid).toBe(h.seed.a.id);
      expect(claimsB.tid).toBe(h.seed.b.id);
      expect(claimsA.sid).not.toBe(claimsB.sid);
      const rows = await refreshRows();
      expect(rows.find((row) => row.userId === h.seed.a.ownerId)!.tenantId).toBe(h.seed.a.id);
      expect(rows.find((row) => row.userId === h.seed.b.ownerId)!.tenantId).toBe(h.seed.b.id);
    });
  });

  describe("bloqueo temporal (SEC-07, T7)", () => {
    it("10 intentos fallidos en 15 minutos bloquean el email: el 11 da 429 aunque la clave sea correcta", async () => {
      for (let i = 0; i < 10; i += 1) {
        fail(
          await login({ ...loginBody(h.passwords.ownerA), password: `incorrecta-${i}` }),
          401,
          "UNAUTHORIZED",
        );
      }
      const blocked = await login(loginBody(h.passwords.ownerA));
      fail(blocked, 429, "RATE_LIMITED");
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
      expect(blocked.headers["set-cookie"]).toBeUndefined();
      // Otro email no se ve afectado.
      expect((await login(loginBody(h.passwords.ownerB))).status).toBe(200);
      // D21.2 · ventana deslizante: pasada la ventana fija todavia pesan los 11 intentos acumulados. La
      // espera la dice `Retry-After` (exacto): un segundo antes sigue el 429 y a tiempo entra.
      h.clock.advance(15 * 60 * 1000);
      const still = await login(loginBody(h.passwords.ownerA));
      fail(still, 429, "RATE_LIMITED");
      const wait = Number(still.headers["retry-after"]);
      expect(wait).toBe(246);
      h.clock.advance(wait * 1000);
      expect((await login(loginBody(h.passwords.ownerA))).status).toBe(200);
    });

    it("mensaje identico para email existente e inexistente, tambien al bloquear", async () => {
      const outcomes = [];
      for (const email of [h.seed.a.ownerEmail, "fantasma@example.com"]) {
        for (let i = 0; i < 10; i += 1) await login({ email, password: "incorrecta" });
        outcomes.push(await login({ email, password: "incorrecta" }));
      }
      for (const res of outcomes) fail(res, 429, "RATE_LIMITED");
      expect(outcomes[0]!.body).toEqual(outcomes[1]!.body);
      expect(outcomes[0]!.headers["retry-after"]).toBe(outcomes[1]!.headers["retry-after"]);
    });

    it("con el limite superado no se consulta al usuario ni se compara la contrasena", async () => {
      for (let i = 0; i < 10; i += 1) {
        await login({ email: h.seed.a.ownerEmail, password: "incorrecta" });
      }
      const query = vi.spyOn(h.sequelize, "query");
      const compare = vi.spyOn(bcrypt, "compare");
      fail(
        await login({ email: h.seed.a.ownerEmail, password: "incorrecta" }),
        429,
        "RATE_LIMITED",
      );
      const lookedUp = query.mock.calls.some((call) =>
        String(call[0]).includes("auth_lookup_user_by_email"),
      );
      expect(lookedUp).toBe(false);
      expect(compare).not.toHaveBeenCalled();
    });

    it("un login correcto reinicia el contador del email", async () => {
      for (let i = 0; i < 9; i += 1)
        await login({ ...loginBody(h.passwords.ownerA), password: "x" });
      expect((await login(loginBody(h.passwords.ownerA))).status).toBe(200);
      for (let i = 0; i < 9; i += 1)
        await login({ ...loginBody(h.passwords.ownerA), password: "x" });
      expect((await login(loginBody(h.passwords.ownerA))).status).toBe(200);
    });

    it("LoginRateLimit guarda solo hashes: ni email ni IP en claro", async () => {
      await login({ email: h.seed.a.ownerEmail, password: "x" });
      const { rows } = await h.migrator.query<{ keyHash: string }>(
        `SELECT "keyHash" FROM "LoginRateLimit"`,
      );
      expect(rows.length).toBeGreaterThanOrEqual(2); // ip + email
      for (const { keyHash } of rows) {
        expect(keyHash).toMatch(/^[0-9a-f]{64}$/);
        expect(keyHash).not.toContain("example.com");
        expect(keyHash).not.toContain("127.0.0.1");
      }
    });
  });

  describe("superadmin: 2FA obligatorio (L12)", () => {
    const first = () => login(loginBody(h.passwords.root));
    const verify = (challenge: string, code: string, headers: Record<string, string> = {}) =>
      request(h.app)
        .post("/api/v1/auth/login/2fa")
        .set("Cookie", cookieHeader({ challenge }))
        .set(headers)
        .send({ code });

    it("contrasena correcta: solo requiresTwoFactor y un desafio; ninguna sesion ni token", async () => {
      const res = await first();
      expect(res.status).toBe(200);
      expect(LoginEnvelope.parse(res.body).data).toEqual({ requiresTwoFactor: true });
      const cookies = parseSetCookies(res);
      expect(Object.keys(cookies)).toEqual(["sp_2fa"]);
      expect(cookies.sp_2fa!.attrs).toEqual(
        expect.arrayContaining([
          "HttpOnly",
          "Secure",
          "SameSite=Lax",
          "Max-Age=300",
          "Path=/api/v1/auth/login/2fa",
        ]),
      );
      expect(await refreshRows()).toHaveLength(0);
    });

    it("contrasena incorrecta del superadmin: 401 generico, sin desafio", async () => {
      const res = await login({ ...loginBody(h.passwords.root), password: "incorrecta" });
      fail(res, 401, "UNAUTHORIZED");
      expect(res.headers["set-cookie"]).toBeUndefined();
    });

    it("codigo correcto: sesion con mfa, redirectTo /admin y refresh de superadmin sin tenant", async () => {
      const challenge = parseSetCookies(await first()).sp_2fa!.value;
      const res = await verify(challenge, h.totp());
      expect(res.status).toBe(200);
      const body = TotpEnvelope.parse(res.body).data;
      expect(body).toMatchObject({
        requiresTwoFactor: false,
        redirectTo: "/admin",
        session: { role: "superadmin", tenant: null, user: { tenantId: null } },
      });
      const cookies = parseSetCookies(res);
      expect(Object.keys(cookies).sort()).toEqual(["sp_2fa", "sp_access", "sp_refresh"]);
      expect(cookies.sp_2fa!.attrs).toContain("Max-Age=0"); // el desafio se descarta
      const claims = h.jwt.verify(cookies.sp_access!.value)!;
      expect(claims).toMatchObject({ role: "superadmin", tid: null, mfa: true, aud: "admin" });
      const rows = await refreshRows();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        userId: h.seed.superadminId,
        tenantId: null,
        familyId: claims.sid,
      });
      const ping = await request(h.app)
        .get("/api/v1/admin/ping")
        .set("Authorization", `Bearer ${cookies.sp_access!.value}`);
      expect(ping.status).toBe(200);
    });

    it("acepta el paso anterior y el siguiente (desfase del telefono) pero no dos pasos", async () => {
      for (const [offset, status] of [
        [-1, 200],
        [1, 200],
        [-2, 401],
        [2, 401],
      ] as const) {
        const challenge = parseSetCookies(await first()).sp_2fa!.value;
        const res = await verify(challenge, h.totp(offset));
        expect(res.status, `offset ${offset}`).toBe(status);
        await h.reset();
      }
    });

    it("codigo incorrecto o con formato invalido: 401 / 422, sin sesion", async () => {
      const challenge = parseSetCookies(await first()).sp_2fa!.value;
      const wrong = h.totp() === "000000" ? "000001" : "000000";
      const bad = await verify(challenge, wrong);
      fail(bad, 401, "UNAUTHORIZED");
      // M2: el desafio usado ya no sirve; la respuesta trae UNO NUEVO para reintentar (mismo cuerpo 401).
      const retry = parseSetCookies(bad).sp_2fa!;
      expect(Object.keys(parseSetCookies(bad))).toEqual(["sp_2fa"]);
      expect(retry.value).not.toBe(challenge);
      expect(retry.attrs).toEqual(expect.arrayContaining(["HttpOnly", "Max-Age=300"]));
      fail(await verify(retry.value, "12345"), 422, "VALIDATION_ERROR");
      fail(await verify(retry.value, "abcdef"), 422, "VALIDATION_ERROR");
      expect(await refreshRows()).toHaveLength(0);
      // La validacion de formato no consume el desafio: el nuevo sigue sirviendo.
      expect((await verify(retry.value, h.totp())).status).toBe(200);
    });

    it("el mismo codigo no sirve dos veces, ni con un desafio nuevo", async () => {
      const code = h.totp();
      const challenge = parseSetCookies(await first()).sp_2fa!.value;
      expect((await verify(challenge, code)).status).toBe(200);
      const again = parseSetCookies(await first()).sp_2fa!.value;
      const reused = await verify(again, code);
      fail(reused, 401, "UNAUTHORIZED");
      // El de otro paso valido (mayor) si sirve, con el desafio de reintento.
      const retry = parseSetCookies(reused).sp_2fa!.value;
      expect((await verify(retry, h.totp(1))).status).toBe(200);
    });

    it("el mismo codigo en dos pedidos simultaneos: solo uno entra", async () => {
      const code = h.totp();
      const challenge = parseSetCookies(await first()).sp_2fa!.value;
      const results = await Promise.all([verify(challenge, code), verify(challenge, code)]);
      expect(results.map((res) => res.status).sort()).toEqual([200, 401]);
      expect(await refreshRows()).toHaveLength(1);
    });

    it("desafio ausente, vencido, manipulado o ajeno: 401", async () => {
      const challenge = parseSetCookies(await first()).sp_2fa!.value;
      fail(
        await request(h.app).post("/api/v1/auth/login/2fa").send({ code: h.totp() }),
        401,
        "UNAUTHORIZED",
      );
      fail(await verify(`${challenge}x`, h.totp()), 401, "UNAUTHORIZED");
      // Desafio emitido para un usuario que NO es superadmin: nunca da sesion.
      const forged = h.challenge.issue(h.seed.a.ownerId).value;
      fail(await verify(forged, h.totp()), 401, "UNAUTHORIZED");
      h.clock.advance(301_000);
      fail(await verify(challenge, h.totp()), 401, "UNAUTHORIZED");
      expect(await refreshRows()).toHaveLength(0);
    });

    it("intentos de codigo limitados por usuario: 5 fallos y luego 429 aunque el codigo sea correcto", async () => {
      let challenge = parseSetCookies(await first()).sp_2fa!.value;
      const wrong = h.totp() === "000000" ? "000001" : "000000";
      for (let i = 0; i < 5; i += 1) {
        const res = await verify(challenge, wrong);
        fail(res, 401, "UNAUTHORIZED");
        challenge = parseSetCookies(res).sp_2fa!.value; // cada fallo entrega un desafio nuevo
      }
      const blocked = await verify(challenge, h.totp());
      fail(blocked, 429, "RATE_LIMITED");
      expect(blocked.headers["retry-after"]).toBeDefined();
      expect(await refreshRows()).toHaveLength(0);
    });

    it("usuario desactivado entre la contrasena y el codigo: no hay sesion", async () => {
      const challenge = parseSetCookies(await first()).sp_2fa!.value;
      await h.migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        h.seed.superadminId,
      ]);
      fail(await verify(challenge, h.totp()), 401, "UNAUTHORIZED");
    });

    it("origen del navegador no permitido: 403; el permitido y la llamada servidor a servidor, no", async () => {
      const challenge = parseSetCookies(await first()).sp_2fa!.value;
      fail(await verify(challenge, h.totp(), { Origin: "http://evil.test" }), 403, "FORBIDDEN");
      expect((await verify(challenge, h.totp(), { Origin: PANEL_ORIGIN })).status).toBe(200);
    });

    it("el secreto TOTP no se descifra con el AAD del tenant: se ata al userId", async () => {
      // Copiar el secreto cifrado de otro usuario a la fila del superadmin hace fallar el 2FA (5xx de
      // configuracion), nunca lo deja pasar.
      const other = h.cipher.encrypt("GEZDGNBVGY3TQOJQ", h.seed.a.id);
      await h.migrator.query(`UPDATE "User" SET "totpSecretEnc" = $1 WHERE "id" = $2`, [
        other,
        h.seed.superadminId,
      ]);
      const challenge = parseSetCookies(await first()).sp_2fa!.value;
      const res = await verify(challenge, h.totp());
      expect(res.status).toBe(500);
      expect(res.headers["set-cookie"]).toBeUndefined();
    });
  });
});
