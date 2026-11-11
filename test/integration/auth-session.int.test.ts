import { ApiErrorResponseSchema, RefreshResponseSchema, apiSuccessSchema } from "@smartprop/shared";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { hashToken } from "../../src/shared/crypto/index.js";
import {
  cookieHeader,
  loginBody,
  PANEL_ORIGIN,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
  type Credentials,
} from "../../test-utils/auth-harness.js";

const RefreshEnvelope = apiSuccessSchema(RefreshResponseSchema);
const DAY_MS = 86_400_000;
/** Un poco mas que la ventana de gracia de refresh (10 s por defecto): desde ahi es reutilizacion. */
const GRACE_PASSED_MS = 11_000;

describe("refresh rotativo, logout y sesion viva (SEC-05, SEC-14, L12)", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness();
  });
  afterEach(async () => {
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });

  interface Session {
    access: string;
    refresh: string;
  }
  const signIn = async (credential: Credentials): Promise<Session> => {
    const res = await request(h.app).post("/api/v1/auth/login").send(loginBody(credential));
    expect(res.status).toBe(200);
    const cookies = parseSetCookies(res);
    return { access: cookies.sp_access!.value, refresh: cookies.sp_refresh!.value };
  };
  const signInRoot = async (): Promise<Session> => {
    const first = await request(h.app).post("/api/v1/auth/login").send(loginBody(h.passwords.root));
    const challenge = parseSetCookies(first).sp_2fa!.value;
    const res = await request(h.app)
      .post("/api/v1/auth/login/2fa")
      .set("Cookie", cookieHeader({ challenge }))
      .send({ code: h.totp() });
    expect(res.status).toBe(200);
    const cookies = parseSetCookies(res);
    return { access: cookies.sp_access!.value, refresh: cookies.sp_refresh!.value };
  };
  const refresh = (token: string | undefined, headers: Record<string, string> = {}) =>
    request(h.app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", token ? cookieHeader({ refresh: token }) : "")
      .set(headers);
  const ping = (access: string, path = "/api/v1/ping") =>
    request(h.app).get(path).set("Authorization", `Bearer ${access}`);
  const fail = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code });
  };
  const tokens = async (where = "true") =>
    (
      await h.migrator.query(
        `SELECT * FROM "RefreshToken" WHERE ${where} ORDER BY "createdAt", "id"`,
      )
    ).rows;

  describe("POST /auth/refresh", () => {
    it("rota: devuelve la sesion, emite cookies nuevas y revoca el token anterior (misma familia)", async () => {
      const session = await signIn(h.passwords.ownerA);
      h.clock.advance(60_000);
      const res = await refresh(session.refresh);
      expect(res.status).toBe(200);
      const body = RefreshEnvelope.parse(res.body).data;
      expect(body.session).toMatchObject({ role: "owner", tenant: { id: h.seed.a.id } });
      const cookies = parseSetCookies(res);
      expect(Object.keys(cookies).sort()).toEqual(["sp_access", "sp_refresh"]);
      for (const cookie of Object.values(cookies)) {
        expect(cookie.attrs).toEqual(
          expect.arrayContaining(["HttpOnly", "Secure", "SameSite=Lax"]),
        );
      }
      expect(cookies.sp_refresh!.value).not.toBe(session.refresh);
      expect(cookies.sp_access!.value).not.toBe(session.access);
      expect(JSON.stringify(res.body)).not.toContain(cookies.sp_refresh!.value);

      const rows = await tokens();
      expect(rows).toHaveLength(2);
      const [oldRow, newRow] = rows;
      expect(oldRow.tokenHash).toBe(hashToken(session.refresh));
      expect(oldRow.revokedAt).not.toBeNull();
      expect(oldRow.replacedBy).toBe(newRow.id);
      expect(newRow).toMatchObject({
        tokenHash: hashToken(cookies.sp_refresh!.value),
        familyId: oldRow.familyId,
        revokedAt: null,
      });
      // El vencimiento absoluto de la sesion no se alarga con cada rotacion.
      expect(new Date(newRow.expiresAt).getTime()).toBe(new Date(oldRow.expiresAt).getTime());
      // El nuevo access token funciona y conserva la sesion.
      const claims = h.jwt.verify(cookies.sp_access!.value)!;
      expect(claims.sid).toBe(oldRow.familyId);
      expect((await ping(cookies.sp_access!.value)).status).toBe(200);
    });

    it("sigue rotando: cada uso emite uno nuevo", async () => {
      let current = (await signIn(h.passwords.agentA)).refresh;
      for (let i = 0; i < 3; i += 1) {
        const res = await refresh(current);
        expect(res.status).toBe(200);
        current = parseSetCookies(res).sp_refresh!.value;
      }
      const rows = await tokens();
      expect(rows).toHaveLength(4);
      expect(rows.filter((row) => row.revokedAt === null)).toHaveLength(1);
      expect(new Set(rows.map((row) => row.familyId)).size).toBe(1);
    });

    it("reutilizar un refresh ya rotado revoca TODA la familia (tambien el token nuevo y el access vivo)", async () => {
      const session = await signIn(h.passwords.ownerA);
      const rotated = await refresh(session.refresh);
      const fresh = parseSetCookies(rotated);
      expect((await ping(fresh.sp_access!.value)).status).toBe(200);

      // Pasada la ventana de gracia (M1), alguien presenta el token viejo: 401, las cookies se descartan
      // y la sesion entera muere.
      h.clock.advance(GRACE_PASSED_MS);
      const reuse = await refresh(session.refresh);
      fail(reuse, 401, "UNAUTHORIZED");
      const cleared = parseSetCookies(reuse);
      expect(cleared.sp_refresh!.attrs).toContain("Max-Age=0");
      expect(cleared.sp_access!.attrs).toContain("Max-Age=0");
      fail(await refresh(fresh.sp_refresh!.value), 401, "UNAUTHORIZED");
      fail(await ping(fresh.sp_access!.value), 401, "UNAUTHORIZED");
      expect((await tokens()).every((row) => row.revokedAt !== null)).toBe(true);

      // Queda auditado, sin datos personales.
      const audit = await h.migrator.query(
        `SELECT * FROM "AuditLog" WHERE "action" = 'auth.refresh_reuse_detected'`,
      );
      expect(audit.rows).toHaveLength(1);
      expect(audit.rows[0]).toMatchObject({
        tenantId: h.seed.a.id,
        userId: h.seed.a.ownerId,
        entity: "User",
      });
      expect(JSON.stringify(audit.rows[0])).not.toContain(h.seed.a.ownerEmail);
    });

    it("la reutilizacion solo mata la familia afectada: otra sesion del mismo usuario sigue", async () => {
      const phone = await signIn(h.passwords.ownerA);
      const laptop = await signIn(h.passwords.ownerA);
      await refresh(phone.refresh);
      h.clock.advance(GRACE_PASSED_MS);
      fail(await refresh(phone.refresh), 401, "UNAUTHORIZED"); // reuso en el telefono
      expect((await refresh(laptop.refresh)).status).toBe(200);
      expect((await ping(laptop.access)).status).toBe(200);
    });

    it("dos refresh simultaneos con el mismo token: solo uno rota; el otro da 401 SIN revocar la sesion (M1)", async () => {
      const session = await signIn(h.passwords.ownerA);
      const results = await Promise.all([refresh(session.refresh), refresh(session.refresh)]);
      expect(results.map((res) => res.status).sort()).toEqual([200, 401]);
      const winner = results.find((res) => res.status === 200)!;
      const loser = results.find((res) => res.status === 401)!;
      fail(loser, 401, "UNAUTHORIZED");
      // El perdedor no borra las cookies que acaba de dejar el ganador.
      expect(loser.headers["set-cookie"]).toBeUndefined();
      // La familia sigue viva: el token nuevo y el access nuevo funcionan.
      const live = (await tokens()).filter((row) => row.revokedAt === null);
      expect(live).toHaveLength(1);
      expect(live[0].tokenHash).toBe(hashToken(parseSetCookies(winner).sp_refresh!.value));
      expect((await ping(parseSetCookies(winner).sp_access!.value)).status).toBe(200);
      expect((await refresh(parseSetCookies(winner).sp_refresh!.value)).status).toBe(200);
      const audit = await h.migrator.query(
        `SELECT 1 FROM "AuditLog" WHERE "action" = 'auth.refresh_reuse_detected'`,
      );
      expect(audit.rows).toHaveLength(0);
    });

    it("sin cookie, desconocido, vencido o con formato raro: 401 identico", async () => {
      const session = await signIn(h.passwords.ownerA);
      h.clock.advance(31 * DAY_MS);
      const responses = [
        await refresh(undefined),
        await refresh("token-que-no-existe"),
        await refresh("x".repeat(400)),
        await refresh(session.refresh), // vencido
      ];
      for (const res of responses) {
        fail(res, 401, "UNAUTHORIZED");
        expect(res.body).toEqual(responses[0]!.body);
      }
    });

    it("SEC-05: usuario desactivado no refresca ni vuelve a entrar", async () => {
      const session = await signIn(h.passwords.agentA);
      const other = await signIn(h.passwords.agentA); // segunda sesion
      await h.migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        h.seed.a.agentId,
      ]);
      fail(await refresh(session.refresh), 401, "UNAUTHORIZED");
      fail(await ping(session.access), 401, "UNAUTHORIZED");
      fail(
        await request(h.app).post("/api/v1/auth/login").send(loginBody(h.passwords.agentA)),
        401,
        "UNAUTHORIZED",
      );
      // El rechazo cerro tambien las demas sesiones del usuario.
      fail(await refresh(other.refresh), 401, "UNAUTHORIZED");
      expect((await tokens(`"userId" = '${h.seed.a.agentId}'`)).every((r) => r.revokedAt)).toBe(
        true,
      );
    });

    it("SEC-14: el refresh de A solo mueve filas de A; las sesiones de B no cambian", async () => {
      const a = await signIn(h.passwords.ownerA);
      const b = await signIn(h.passwords.ownerB);
      const before = await tokens(`"tenantId" = '${h.seed.b.id}'`);
      await refresh(a.refresh);
      await refresh(a.refresh); // reuso: revoca la familia de A
      expect(await tokens(`"tenantId" = '${h.seed.b.id}'`)).toEqual(before);
      expect((await refresh(b.refresh)).status).toBe(200);
      expect((await ping(b.access)).status).toBe(200);
    });

    it("tenant en purged: no se refresca", async () => {
      const session = await signIn(h.passwords.ownerA);
      await h.migrator.query("BEGIN");
      await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await h.migrator.query(`UPDATE "Tenant" SET "status" = 'purged' WHERE "id" = $1`, [
        h.seed.a.id,
      ]);
      await h.migrator.query("COMMIT");
      fail(await refresh(session.refresh), 401, "UNAUTHORIZED");
    });

    it("origen de navegador no permitido: 403 y el token no se consume", async () => {
      const session = await signIn(h.passwords.ownerA);
      fail(await refresh(session.refresh, { Origin: "http://evil.test" }), 403, "FORBIDDEN");
      expect((await tokens()).every((row) => row.revokedAt === null)).toBe(true);
      expect((await refresh(session.refresh, { Origin: PANEL_ORIGIN })).status).toBe(200);
    });

    it("el refresh de un superadmin conserva el 2FA de la sesion original y no se regenera", async () => {
      const session = await signInRoot();
      const original = h.jwt.verify(session.access)!;
      h.clock.advance(120_000);
      const res = await refresh(session.refresh);
      expect(res.status).toBe(200);
      expect(RefreshEnvelope.parse(res.body).data.session).toMatchObject({
        role: "superadmin",
        tenant: null,
      });
      const renewed = parseSetCookies(res);
      const claims = h.jwt.verify(renewed.sp_access!.value)!;
      expect(claims).toMatchObject({ role: "superadmin", tid: null, mfa: true, aud: "admin" });
      expect(claims.sid).toBe(original.sid);
      const rows = await tokens();
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.tenantId === null && row.userId === h.seed.superadminId)).toBe(
        true,
      );
      expect((await ping(renewed.sp_access!.value, "/api/v1/admin/ping")).status).toBe(200);
    });

    it("la reutilizacion tambien protege la sesion del superadmin", async () => {
      const session = await signInRoot();
      const rotated = await refresh(session.refresh);
      h.clock.advance(GRACE_PASSED_MS);
      fail(await refresh(session.refresh), 401, "UNAUTHORIZED");
      fail(await refresh(parseSetCookies(rotated).sp_refresh!.value), 401, "UNAUTHORIZED");
      fail(await ping(session.access, "/api/v1/admin/ping"), 401, "UNAUTHORIZED");
    });
  });

  describe("POST /auth/logout", () => {
    it("revoca la sesion: ni el refresh ni el access token vivo sirven mas", async () => {
      const session = await signIn(h.passwords.ownerA);
      const other = await signIn(h.passwords.ownerA);
      const res = await request(h.app)
        .post("/api/v1/auth/logout")
        .set("Cookie", cookieHeader({ refresh: session.refresh }));
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: "success", data: null });
      const cleared = parseSetCookies(res);
      for (const name of ["sp_access", "sp_refresh", "sp_2fa"]) {
        expect(cleared[name]!.attrs).toContain("Max-Age=0");
      }
      fail(await refresh(session.refresh), 401, "UNAUTHORIZED");
      fail(await ping(session.access), 401, "UNAUTHORIZED");
      // Solo esa sesion: la otra del mismo usuario sigue.
      expect((await ping(other.access)).status).toBe(200);
    });

    it("sin cookie o con un token desconocido responde igual (200), sin revelar nada", async () => {
      const none = await request(h.app).post("/api/v1/auth/logout");
      const garbage = await request(h.app)
        .post("/api/v1/auth/logout")
        .set("Cookie", cookieHeader({ refresh: "no-existe" }));
      expect(none.status).toBe(200);
      expect(garbage.status).toBe(200);
      expect(garbage.body).toEqual(none.body);
    });

    it("origen no permitido: 403", async () => {
      fail(
        await request(h.app).post("/api/v1/auth/logout").set("Origin", "http://evil.test"),
        403,
        "FORBIDDEN",
      );
    });

    it("logout del superadmin cierra su sesion", async () => {
      const session = await signInRoot();
      await request(h.app)
        .post("/api/v1/auth/logout")
        .set("Cookie", cookieHeader({ refresh: session.refresh }));
      fail(await ping(session.access, "/api/v1/admin/ping"), 401, "UNAUTHORIZED");
      fail(await refresh(session.refresh), 401, "UNAUTHORIZED");
    });
  });

  describe("authenticate: la sesion del access token tiene que seguir viva", () => {
    it("revocar la sesion invalida el access token al instante", async () => {
      const session = await signIn(h.passwords.ownerA);
      expect((await ping(session.access)).status).toBe(200);
      await h.migrator.query(`UPDATE "RefreshToken" SET "revokedAt" = now()`);
      fail(await ping(session.access), 401, "UNAUTHORIZED");
    });

    it("sesion vencida (refresh expirado) con access vigente: 401", async () => {
      const session = await signIn(h.passwords.ownerA);
      await h.migrator.query(`UPDATE "RefreshToken" SET "expiresAt" = $1`, [
        new Date(h.clock.now().getTime() - 1000),
      ]);
      fail(await ping(session.access), 401, "UNAUTHORIZED");
    });

    it("un sid inventado, o el de otro usuario o tenant, no sirve", async () => {
      const a = await signIn(h.passwords.ownerA);
      const b = await signIn(h.passwords.ownerB);
      const sidA = h.jwt.verify(a.access)!.sid;
      const forge = (claims: { sub: string; tid: string; sid: string }) =>
        h.jwt.sign({ ...claims, role: "owner" });
      // Usuario de A con la sesion de B, y usuario de B con la de A.
      const sidB = h.jwt.verify(b.access)!.sid;
      fail(
        await ping(forge({ sub: h.seed.a.ownerId, tid: h.seed.a.id, sid: sidB })),
        401,
        "UNAUTHORIZED",
      );
      fail(
        await ping(forge({ sub: h.seed.b.ownerId, tid: h.seed.b.id, sid: sidA })),
        401,
        "UNAUTHORIZED",
      );
      fail(
        await ping(
          forge({
            sub: h.seed.a.ownerId,
            tid: h.seed.a.id,
            sid: "99999999-9999-4999-8999-999999999999",
          }),
        ),
        401,
        "UNAUTHORIZED",
      );
    });

    it("superadmin: sin sesion viva, desactivado o con la sesion de otro usuario no entra", async () => {
      const session = await signInRoot();
      const claims = h.jwt.verify(session.access)!;
      expect((await ping(session.access, "/api/v1/admin/ping")).status).toBe(200);
      const owner = await signIn(h.passwords.ownerA);
      const ownerSid = h.jwt.verify(owner.access)!.sid;
      const crossed = h.jwt.sign({
        sub: claims.sub,
        tid: null,
        role: "superadmin",
        sid: ownerSid,
        mfa: true,
      });
      fail(await ping(crossed, "/api/v1/admin/ping"), 401, "UNAUTHORIZED");
      await h.migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [claims.sub]);
      fail(await ping(session.access, "/api/v1/admin/ping"), 401, "UNAUTHORIZED");
    });

    it("la audiencia separa las superficies: token del panel en admin y al reves dan 403", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const root = await signInRoot();
      fail(await ping(owner.access, "/api/v1/admin/ping"), 403, "FORBIDDEN");
      fail(await ping(root.access, "/api/v1/ping"), 403, "FORBIDDEN");
    });

    it("el access token vence a los 15 minutos aunque la sesion siga viva", async () => {
      const session = await signIn(h.passwords.ownerA);
      h.clock.advance(15 * 60 * 1000);
      fail(await ping(session.access), 401, "UNAUTHORIZED");
      // Se renueva con el refresh.
      const res = await refresh(session.refresh);
      expect((await ping(parseSetCookies(res).sp_access!.value)).status).toBe(200);
    });
  });
});
