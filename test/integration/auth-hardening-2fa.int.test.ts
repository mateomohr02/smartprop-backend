import { ApiErrorResponseSchema } from "@smartprop/shared";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { totpCode, totpStep } from "../../src/shared/crypto/index.js";
import {
  cookieHeader,
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
} from "../../test-utils/auth-harness.js";

/**
 * M1-04b · C (M2, B4, B5) y B3: desafio de un solo uso, contador acumulado de fallos con bloqueo, auditoria
 * del 2FA y del login del superadmin sin datos personales, paso TOTP creciente y marca de 2FA por sesion.
 */
describe("2FA del superadmin endurecido (M2, B3, B4, B5)", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness({ challengeTtlSeconds: 90 });
  });
  afterEach(async () => {
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });

  const first = () => request(h.app).post("/api/v1/auth/login").send(loginBody(h.passwords.root));
  const challengeOf = async (): Promise<string> => parseSetCookies(await first()).sp_2fa!.value;
  const verify = (challenge: string, code: string) =>
    request(h.app)
      .post("/api/v1/auth/login/2fa")
      .set("Cookie", cookieHeader({ challenge }))
      .send({ code });
  const fail = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code });
  };
  const wrongCode = (): string => (h.totp() === "000000" ? "000001" : "000000");
  const q = async (sql: string, params: unknown[] = []) =>
    (await h.migrator.query(sql, params)).rows;
  const audits = (action: string) =>
    q(`SELECT * FROM "AuditLog" WHERE "action" = $1 ORDER BY "createdAt"`, [action]);
  /** Falla `count` veces encadenando el desafio de reintento; devuelve la ultima respuesta. */
  async function failTimes(count: number, start: string): Promise<request.Response> {
    let challenge = start;
    let last: request.Response | undefined;
    for (let i = 0; i < count; i += 1) {
      last = await verify(challenge, wrongCode());
      fail(last, 401, "UNAUTHORIZED");
      challenge = parseSetCookies(last).sp_2fa?.value ?? "";
    }
    return last!;
  }

  describe("desafio sp_2fa de un solo uso por intento", () => {
    it("un desafio usado ya no sirve, ni siquiera con el codigo correcto; el de reintento si", async () => {
      const challenge = await challengeOf();
      const bad = await verify(challenge, wrongCode());
      fail(bad, 401, "UNAUTHORIZED");
      const retry = parseSetCookies(bad).sp_2fa!.value;
      expect(retry).not.toBe(challenge);

      // Repetir el desafio viejo (cookie copiada) con el codigo bueno: 401 y la cookie se descarta.
      const replay = await verify(challenge, h.totp());
      fail(replay, 401, "UNAUTHORIZED");
      expect(parseSetCookies(replay).sp_2fa!.attrs).toContain("Max-Age=0");
      expect(await q(`SELECT 1 FROM "RefreshToken"`)).toHaveLength(0);

      // El de reintento si abre la sesion.
      expect((await verify(retry, h.totp())).status).toBe(200);
    });

    it("el mismo desafio en dos pedidos simultaneos con el codigo correcto: solo uno entra", async () => {
      const challenge = await challengeOf();
      const code = h.totp();
      const results = await Promise.all([verify(challenge, code), verify(challenge, code)]);
      expect(results.map((res) => res.status).sort()).toEqual([200, 401]);
      expect(await q(`SELECT 1 FROM "RefreshToken"`)).toHaveLength(1);
    });

    it("un desafio repetido no gasta los intentos del superadmin (el limite de 5 en 5 min)", async () => {
      const challenge = await challengeOf();
      const bad = await verify(challenge, wrongCode());
      const retry = parseSetCookies(bad).sp_2fa!.value;
      // Un atacante con la cookie vieja la repite muchas veces...
      for (let i = 0; i < 10; i += 1)
        fail(await verify(challenge, wrongCode()), 401, "UNAUTHORIZED");
      // ...y el superadmin legitimo sigue pudiendo entrar.
      expect((await verify(retry, h.totp())).status).toBe(200);
    });

    it("el nonce se guarda solo como hash (LoginRateLimit), nunca en claro", async () => {
      const challenge = await challengeOf();
      await verify(challenge, wrongCode());
      const nonce = challenge.split(".")[2]!;
      const rows = await q(`SELECT "keyHash" FROM "LoginRateLimit"`);
      expect(rows.length).toBeGreaterThan(0);
      expect(JSON.stringify(rows)).not.toContain(nonce);
    });

    it("la vida del desafio es configurable: la cookie y el vencimiento siguen al valor de entorno", async () => {
      const res = await first();
      const cookie = parseSetCookies(res).sp_2fa!;
      expect(cookie.attrs).toContain("Max-Age=90");
      h.clock.advance(89_000);
      expect((await verify(cookie.value, wrongCode())).status).toBe(401); // vigente: llega al codigo
      const fresh = await challengeOf();
      h.clock.advance(91_000);
      fail(await verify(fresh, h.totp()), 401, "UNAUTHORIZED"); // vencido: ni se mira el codigo
      expect(await q(`SELECT 1 FROM "RefreshToken"`)).toHaveLength(0);
    });
  });

  describe("10 fallos acumulados en 24 h: bloqueo de 1 h y contrasena de nuevo", () => {
    /** Diez fallos repartidos (el limite de 5 por 5 min corre aparte). Devuelve la respuesta del 10.o. */
    async function tenFailures(): Promise<request.Response> {
      await failTimes(5, await challengeOf());
      h.clock.advance(6 * 60_000);
      return failTimes(5, await challengeOf());
    }

    it("el 10.o fallo invalida el desafio (no entrega otro), bloquea 1 h y deja auditoria", async () => {
      const tenth = await tenFailures();
      const cookies = parseSetCookies(tenth);
      // Sin desafio de reintento: la cookie se borra y hay que volver a escribir la contrasena.
      expect(cookies.sp_2fa!.attrs).toContain("Max-Age=0");
      expect(await audits("auth.2fa_failed")).toHaveLength(10);
      expect(await audits("auth.2fa_locked")).toHaveLength(1);

      // Con la contrasena de nuevo se obtiene un desafio, pero el 2FA sigue bloqueado: 429 con Retry-After,
      // aunque el codigo sea el correcto.
      const blocked = await verify(await challengeOf(), h.totp());
      fail(blocked, 429, "RATE_LIMITED");
      const retryAfter = Number(blocked.headers["retry-after"]);
      expect(retryAfter).toBeGreaterThan(3500);
      expect(retryAfter).toBeLessThanOrEqual(3600);
      expect(await q(`SELECT 1 FROM "RefreshToken"`)).toHaveLength(0);
      // Un bloqueo no consume el desafio ni quema mas contadores: sigue en 429 hasta que pase la hora.
      h.clock.advance(30 * 60_000);
      fail(await verify(await challengeOf(), h.totp()), 429, "RATE_LIMITED");
    });

    it("pasada la hora, con la contrasena de nuevo y el codigo correcto entra", async () => {
      await tenFailures();
      h.clock.advance(61 * 60_000);
      expect((await verify(await challengeOf(), h.totp())).status).toBe(200);
    });

    it("9 fallos no bloquean; un 2FA exitoso reinicia el contador (hacen falta otros 10 seguidos)", async () => {
      await failTimes(5, await challengeOf());
      h.clock.advance(6 * 60_000);
      await failTimes(4, await challengeOf());
      expect(await audits("auth.2fa_locked")).toHaveLength(0);
      const ok = await verify(await challengeOf(), h.totp());
      expect(ok.status).toBe(200);
      // El exito reinicia el contador: 9 fallos mas (total 18 en el dia) tampoco bloquean...
      h.clock.advance(6 * 60_000);
      await failTimes(5, await challengeOf());
      h.clock.advance(6 * 60_000);
      await failTimes(4, await challengeOf());
      expect(await audits("auth.2fa_locked")).toHaveLength(0);
      // ...y el 10.o fallo desde el exito si bloquea.
      h.clock.advance(6 * 60_000);
      const last = await failTimes(1, await challengeOf());
      expect(parseSetCookies(last).sp_2fa!.attrs).toContain("Max-Age=0");
      expect(await audits("auth.2fa_locked")).toHaveLength(1);
    });

    it("al vencer el bloqueo de 1 h el contador arranca de cero: otro fallo no vuelve a bloquear", async () => {
      await tenFailures();
      expect(await audits("auth.2fa_locked")).toHaveLength(1);
      h.clock.advance(61 * 60_000);
      // Primer fallo tras el bloqueo: es un 401 con desafio de reintento (no un nuevo bloqueo).
      const after = await failTimes(1, await challengeOf());
      expect(parseSetCookies(after).sp_2fa!.value).not.toBe("");
      expect(await audits("auth.2fa_locked")).toHaveLength(1);
      // Hacen falta 9 fallos mas (10 en total desde el desbloqueo) para el segundo bloqueo.
      h.clock.advance(6 * 60_000);
      await failTimes(5, await challengeOf());
      h.clock.advance(6 * 60_000);
      await failTimes(3, await challengeOf());
      expect(await audits("auth.2fa_locked")).toHaveLength(1);
      h.clock.advance(6 * 60_000);
      await failTimes(1, await challengeOf());
      expect(await audits("auth.2fa_locked")).toHaveLength(2);
    });
  });

  describe("auditoria sin datos personales (B5)", () => {
    it("login correcto: 2fa_succeeded y superadmin_login, solo IDs y sin tenant", async () => {
      const code = h.totp();
      const challenge = await challengeOf();
      expect((await verify(challenge, code)).status).toBe(200);
      const succeeded = await audits("auth.2fa_succeeded");
      const login = await audits("auth.superadmin_login");
      expect(succeeded).toHaveLength(1);
      expect(login).toHaveLength(1);
      for (const row of [...succeeded, ...login]) {
        expect(row).toMatchObject({
          tenantId: null,
          userId: h.seed.superadminId,
          entity: "User",
          entityId: h.seed.superadminId,
        });
        const text = JSON.stringify(row);
        expect(text).not.toContain(code);
        expect(text).not.toContain(h.passwords.root.password);
        expect(text).not.toContain(h.passwords.root.email);
        expect(text).not.toContain(challenge);
      }
    });

    it("codigo incorrecto: 2fa_failed con una razon tecnica, nunca el codigo", async () => {
      const wrong = wrongCode();
      const challenge = await challengeOf();
      fail(await verify(challenge, wrong), 401, "UNAUTHORIZED");
      const rows = await audits("auth.2fa_failed");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tenantId: null,
        userId: h.seed.superadminId,
        after: { reason: "invalid_code" },
      });
      expect(JSON.stringify(rows[0])).not.toContain(wrong);
    });

    it("contrasena incorrecta del superadmin: superadmin_login_failed; la de otro usuario no deja fila", async () => {
      fail(
        await request(h.app)
          .post("/api/v1/auth/login")
          .send({ ...loginBody(h.passwords.root), password: "contrasena-ajena-1" }),
        401,
        "UNAUTHORIZED",
      );
      fail(
        await request(h.app)
          .post("/api/v1/auth/login")
          .send({ ...loginBody(h.passwords.ownerA), password: "contrasena-ajena-1" }),
        401,
        "UNAUTHORIZED",
      );
      fail(
        await request(h.app)
          .post("/api/v1/auth/login")
          .send({ email: "no-existe@example.com", password: "contrasena-ajena-1" }),
        401,
        "UNAUTHORIZED",
      );
      const rows = await audits("auth.superadmin_login_failed");
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ tenantId: null, userId: h.seed.superadminId });
      expect(JSON.stringify(rows[0])).not.toContain("contrasena-ajena-1");
      expect(JSON.stringify(rows[0])).not.toContain(h.passwords.root.email);
    });
  });

  describe("paso TOTP creciente (B4)", () => {
    const stepOf = async (): Promise<number> =>
      Number(
        (await q(`SELECT "totpLastStep" FROM "User" WHERE "id" = $1`, [h.seed.superadminId]))[0]
          .totpLastStep,
      );

    it("guarda el ultimo paso usado y rechaza uno igual o anterior aunque este dentro de la ventana", async () => {
      const now = totpStep(h.clock.now().getTime());
      // Entra con el codigo del paso siguiente (el telefono va adelantado)...
      expect((await verify(await challengeOf(), h.totp(1))).status).toBe(200);
      expect(await stepOf()).toBe(now + 1);
      // ...y ahora ni el del paso actual ni el anterior sirven (son menores al ultimo usado).
      for (const offset of [0, -1, 1]) {
        const res = await verify(await challengeOf(), h.totp(offset));
        fail(res, 401, "UNAUTHORIZED");
      }
      expect(await stepOf()).toBe(now + 1);
      const reasons = (await audits("auth.2fa_failed")).map((row) => row.after.reason);
      expect(reasons).toEqual(["code_reused", "code_reused", "code_reused"]);
      // Un paso MAYOR si avanza.
      h.clock.advance(30_000);
      expect((await verify(await challengeOf(), h.totp(1))).status).toBe(200);
      expect(await stepOf()).toBe(now + 2);
    });

    it("dos pedidos con desafios distintos y el mismo codigo: solo uno avanza el paso", async () => {
      const [a, b] = [await challengeOf(), await challengeOf()];
      const code = h.totp();
      const results = await Promise.all([verify(a, code), verify(b, code)]);
      expect(results.map((res) => res.status).sort()).toEqual([200, 401]);
    });

    it("totpCode del paso actual y h.totp() coinciden (sanidad del arnes)", () => {
      expect(totpCode(h.totpSecret, totpStep(h.clock.now().getTime()))).toBe(h.totp());
    });
  });

  describe("marca de 2FA por sesion (B3)", () => {
    const signInRoot = async () => {
      const res = await verify(await challengeOf(), h.totp());
      expect(res.status).toBe(200);
      const cookies = parseSetCookies(res);
      return { access: cookies.sp_access!.value, refresh: cookies.sp_refresh!.value };
    };
    const refresh = (token: string) =>
      request(h.app)
        .post("/api/v1/auth/refresh")
        .set("Cookie", cookieHeader({ refresh: token }));
    const admin = (access: string) =>
      request(h.app).get("/api/v1/admin/ping").set("Authorization", `Bearer ${access}`);

    it("login/2fa marca la sesion y cada rotacion hereda la marca", async () => {
      const session = await signInRoot();
      const rows = await q(`SELECT "mfaVerifiedAt" FROM "RefreshToken"`);
      expect(rows).toHaveLength(1);
      expect(rows[0].mfaVerifiedAt).not.toBeNull();
      const rotated = await refresh(session.refresh);
      expect(rotated.status).toBe(200);
      const after = await q(
        `SELECT "mfaVerifiedAt", "revokedAt" FROM "RefreshToken" ORDER BY "createdAt"`,
      );
      expect(after).toHaveLength(2);
      expect(after.every((row) => row.mfaVerifiedAt !== null)).toBe(true);
      expect((await admin(parseSetCookies(rotated).sp_access!.value)).status).toBe(200);
    });

    it("una sesion de superadmin SIN la marca no sirve: ni authenticate ni refresh", async () => {
      const session = await signInRoot();
      expect((await admin(session.access)).status).toBe(200);
      await h.migrator.query(`UPDATE "RefreshToken" SET "mfaVerifiedAt" = NULL`);
      fail(await admin(session.access), 401, "UNAUTHORIZED");
      fail(await refresh(session.refresh), 401, "UNAUTHORIZED");
    });

    it("los usuarios de un tenant no necesitan la marca", async () => {
      const res = await request(h.app)
        .post("/api/v1/auth/login")
        .send(loginBody(h.passwords.ownerA));
      const cookies = parseSetCookies(res);
      const rows = await q(`SELECT "mfaVerifiedAt" FROM "RefreshToken" WHERE "userId" = $1`, [
        h.seed.a.ownerId,
      ]);
      expect(rows[0].mfaVerifiedAt).toBeNull();
      expect(
        (
          await request(h.app)
            .get("/api/v1/ping")
            .set("Authorization", `Bearer ${cookies.sp_access!.value}`)
        ).status,
      ).toBe(200);
    });
  });
});
