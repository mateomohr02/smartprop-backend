import { ApiErrorResponseSchema } from "@smartprop/shared";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { totpCode, totpStep } from "../../src/shared/crypto/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { inContext } from "../../test-utils/db-context.js";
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

  const HOUR_S = 3600;
  const DAY_S = 86_400;
  /** Avisos de bloqueo de 2FA (el sembrado deja otro `admin_alert` global de relleno: se filtra por plantilla). */
  const alerts = () =>
    q(
      `SELECT * FROM "OutboxJob" WHERE "type" = 'admin_alert'
         AND "payload"->>'template' = 'superadmin_2fa_locked' ORDER BY "createdAt", "id"`,
    );
  const lockAudits = async (): Promise<string[]> =>
    (await audits("auth.2fa_locked")).map(
      (row) => (row as { after: { level: string } }).after.level,
    );

  describe("D21.1 · 10 fallos acumulados: 1 h; despues 24 h; sin reinicio salvo un 2FA exitoso", () => {
    /**
     * Diez fallos repartidos: el limite de 5 intentos por ventana de 5 min (deslizante) corre aparte, asi que
     * se deja pasar una ventana entera entre tandas. Devuelve la respuesta del 10.o.
     */
    async function tenFailures(): Promise<request.Response> {
      await failTimes(5, await challengeOf());
      h.clock.advance(10 * 60_000);
      return failTimes(5, await challengeOf());
    }
    /** Un fallo suelto (con su desafio) tras dejar pasar el limite de intentos. */
    async function oneFailure(): Promise<request.Response> {
      h.clock.advance(10 * 60_000);
      return failTimes(1, await challengeOf());
    }
    const retryAfterOf = async (): Promise<number> => {
      const blocked = await verify(await challengeOf(), h.totp());
      fail(blocked, 429, "RATE_LIMITED");
      return Number(blocked.headers["retry-after"]);
    };

    it("el 10.o fallo invalida el desafio (no entrega otro), bloquea 1 h exacta y deja auditoria", async () => {
      const tenth = await tenFailures();
      const cookies = parseSetCookies(tenth);
      // Sin desafio de reintento: la cookie se borra y hay que volver a escribir la contrasena.
      expect(cookies.sp_2fa!.attrs).toContain("Max-Age=0");
      expect(await audits("auth.2fa_failed")).toHaveLength(10);
      expect(await lockAudits()).toEqual(["first"]);

      // Con la contrasena de nuevo se obtiene un desafio, pero el 2FA sigue bloqueado: 429 con Retry-After
      // EXACTO (el reloj es falso: no pasa un milisegundo), aunque el codigo sea el correcto.
      const blocked = await verify(await challengeOf(), h.totp());
      fail(blocked, 429, "RATE_LIMITED");
      expect(Number(blocked.headers["retry-after"])).toBe(HOUR_S);
      expect(await q(`SELECT 1 FROM "RefreshToken"`)).toHaveLength(0);
      // Un bloqueo no consume el desafio ni quema mas contadores: la espera baja con el reloj.
      h.clock.advance(30 * 60_000);
      expect(await retryAfterOf()).toBe(HOUR_S / 2);
      h.clock.advance(30 * 60_000 - 1_500);
      expect(await retryAfterOf()).toBe(2); // 1,5 s restantes: se redondea hacia arriba
    });

    it("pasada la hora exacta, con la contrasena de nuevo y el codigo correcto entra", async () => {
      await tenFailures();
      h.clock.advance(HOUR_S * 1000 - 1);
      fail(await verify(await challengeOf(), h.totp()), 429, "RATE_LIMITED");
      h.clock.advance(1);
      expect((await verify(await challengeOf(), h.totp())).status).toBe(200);
    });

    it("9 fallos no bloquean; un 2FA exitoso reinicia el contador (hacen falta otros 10)", async () => {
      await failTimes(5, await challengeOf());
      h.clock.advance(10 * 60_000);
      await failTimes(4, await challengeOf());
      expect(await audits("auth.2fa_locked")).toHaveLength(0);
      h.clock.advance(10 * 60_000);
      expect((await verify(await challengeOf(), h.totp())).status).toBe(200);
      // El exito reinicia: 9 fallos mas (18 en total) tampoco bloquean...
      h.clock.advance(10 * 60_000);
      await failTimes(5, await challengeOf());
      h.clock.advance(10 * 60_000);
      await failTimes(4, await challengeOf());
      expect(await audits("auth.2fa_locked")).toHaveLength(0);
      expect(await alerts()).toHaveLength(0);
      // ...y el 10.o desde el exito si bloquea (otra vez de 1 h: es el primer bloqueo de esta racha).
      h.clock.advance(10 * 60_000);
      const last = await failTimes(1, await challengeOf());
      expect(parseSetCookies(last).sp_2fa!.attrs).toContain("Max-Age=0");
      expect(await lockAudits()).toEqual(["first"]);
      expect(await retryAfterOf()).toBe(HOUR_S);
    });

    it("sin reinicio al bloquear: el primer fallo tras la hora bloquea 24 h, y los siguientes tambien", async () => {
      await tenFailures();
      expect(await lockAudits()).toEqual(["first"]);
      h.clock.advance(HOUR_S * 1000 + 1_000);

      // Un solo fallo (el contador sigue en 10): bloqueo de 24 h, sin desafio de reintento.
      const eleventh = await oneFailure();
      expect(parseSetCookies(eleventh).sp_2fa!.attrs).toContain("Max-Age=0");
      expect(await lockAudits()).toEqual(["first", "repeat"]);
      expect(await retryAfterOf()).toBe(DAY_S);
      // 23 h despues sigue bloqueado; el bloqueo mide 24 h desde el fallo.
      h.clock.advance(23 * HOUR_S * 1000);
      expect(await retryAfterOf()).toBe(HOUR_S);
      h.clock.advance(HOUR_S * 1000);
      // Vencido: el siguiente fallo vuelve a bloquear 24 h (no 1 h), y asi indefinidamente.
      const twelfth = await oneFailure();
      expect(parseSetCookies(twelfth).sp_2fa!.attrs).toContain("Max-Age=0");
      expect(await lockAudits()).toEqual(["first", "repeat", "repeat"]);
      expect(await retryAfterOf()).toBe(DAY_S);
    });

    it("tras el escalado, un 2FA exitoso es lo unico que reinicia: la racha vuelve a empezar en 1 h", async () => {
      await tenFailures();
      h.clock.advance(HOUR_S * 1000 + 1_000);
      await oneFailure(); // bloqueo de 24 h
      h.clock.advance(DAY_S * 1000 + 1_000);
      expect((await verify(await challengeOf(), h.totp())).status).toBe(200);
      // Contador en cero: nueve fallos no bloquean y el decimo es otra vez un primer bloqueo de 1 h.
      h.clock.advance(10 * 60_000);
      await failTimes(5, await challengeOf());
      h.clock.advance(10 * 60_000);
      await failTimes(4, await challengeOf());
      expect(await lockAudits()).toEqual(["first", "repeat"]);
      h.clock.advance(10 * 60_000);
      await failTimes(1, await challengeOf());
      expect(await lockAudits()).toEqual(["first", "repeat", "first"]);
      expect(await retryAfterOf()).toBe(HOUR_S);
    });

    it("el contador acumulado no vence con los dias ni con la limpieza del worker", async () => {
      await failTimes(5, await challengeOf());
      h.clock.advance(10 * 60_000);
      await failTimes(4, await challengeOf());
      h.clock.advance(30 * DAY_S * 1000);
      // Lo que hace el worker: borrar ventanas vencidas. El contador acumulado no se va con ellas.
      await h.limiter.cleanupExpired();
      // El 10.o fallo, un mes despues, sigue contando: hay bloqueo.
      const tenth = await failTimes(1, await challengeOf());
      expect(parseSetCookies(tenth).sp_2fa!.attrs).toContain("Max-Age=0");
      expect(await lockAudits()).toEqual(["first"]);
    });

    it("cada bloqueo encola UN aviso admin_alert sin tenant, solo con IDs, y no se duplica", async () => {
      await tenFailures();
      h.clock.advance(HOUR_S * 1000 + 1_000);
      await oneFailure(); // segundo bloqueo (24 h)
      const jobs = (await alerts()) as Array<{
        tenantId: string | null;
        type: string;
        status: string;
        payload: Record<string, unknown>;
        idempotencyKey: string;
      }>;
      expect(jobs).toHaveLength(2);
      for (const job of jobs) {
        expect(job).toMatchObject({ tenantId: null, type: "admin_alert", status: "pending" });
        expect(Object.keys(job.payload).sort()).toEqual(["kind", "template", "userId"]);
        expect(job.payload).toMatchObject({
          template: "superadmin_2fa_locked",
          userId: h.seed.superadminId,
        });
        expect(job.idempotencyKey).toMatch(/^global:superadmin-2fa-locked:/);
        // Sin email, IP, codigo ni contrasena en ningun lado de la fila.
        const text = JSON.stringify(job);
        expect(text).not.toContain(h.passwords.root.email);
        expect(text).not.toContain(h.passwords.root.password);
        expect(text).not.toContain(h.totp());
      }
      expect(jobs.map((job) => job.payload.kind)).toEqual(["lock_first", "lock_repeat"]);
      expect(new Set(jobs.map((job) => job.idempotencyKey)).size).toBe(2);

      // Mientras dura el bloqueo no se cuentan fallos: no hay avisos de mas.
      await verify(await challengeOf(), wrongCode());
      expect(await alerts()).toHaveLength(2);
    });

    it("un tenant no ve el aviso; el contexto system lo procesa; sin handler el job sigue pendiente", async () => {
      await tenFailures();
      expect(await alerts()).toHaveLength(1);

      // Ni el rol del tenant A ni el de B ven filas con tenantId nulo.
      const appClient = await h.pg.connect("app");
      try {
        for (const tenantId of [h.seed.a.id, h.seed.b.id]) {
          const rows = await inContext(
            appClient,
            { tenantId },
            async (client) =>
              (await client.query(`SELECT 1 FROM "OutboxJob" WHERE "tenantId" IS NULL`)).rows,
          );
          expect(rows).toHaveLength(0);
        }
      } finally {
        await appClient.end();
      }

      // Se quitan los trabajos sembrados (relleno de otras pruebas): solo queda el aviso de bloqueo.
      await q(
        `DELETE FROM "OutboxJob" WHERE "payload"->>'template' IS DISTINCT FROM 'superadmin_2fa_locked'`,
      );
      // El runner tolera que el handler real no exista: reintenta con backoff y el job queda `pending`.
      const noHandler = createOutboxRunner({
        sequelize: h.sequelize,
        registry: new HandlerRegistry(),
        jitter: () => 0,
      });
      const first = await noHandler.runOnce(h.clock);
      expect(first).toMatchObject({ claimed: 1, retried: 1, done: 0, globalErrors: 0 });
      const [pending] = (await alerts()) as Array<{ status: string; lastError: string | null }>;
      expect(pending).toMatchObject({ status: "pending" });
      expect(pending!.lastError).toMatch(/NoHandler/);

      // Con un handler, el contexto `system` lo procesa y recibe solo IDs y etiquetas.
      const seen: Array<Record<string, unknown>> = [];
      const runner = createOutboxRunner({
        sequelize: h.sequelize,
        registry: new HandlerRegistry().register("admin_alert", async (job) => {
          seen.push({ ...job.payload });
        }),
        jitter: () => 0,
      });
      h.clock.advance(2 * 3_600_000); // pasa el backoff
      expect(await runner.runOnce(h.clock)).toMatchObject({ claimed: 1, done: 1 });
      expect(seen).toEqual([
        { template: "superadmin_2fa_locked", userId: h.seed.superadminId, kind: "lock_first" },
      ]);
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
