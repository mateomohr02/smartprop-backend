import { ApiErrorResponseSchema } from "@smartprop/shared";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createAuthService } from "../../src/modules/auth/auth.service.js";
import { resolveAuthConfig } from "../../src/modules/auth/auth.config.js";
import { createCredentialsService } from "../../src/modules/auth/credentials.service.js";
import { createDurationPadding } from "../../src/modules/auth/duration-padding.js";
import { createAuthObservability } from "../../src/modules/auth/observability.js";
import {
  configurePasswordHashing,
  DEFAULT_PASSWORD_HASH_CONCURRENCY,
  DEFAULT_PASSWORD_HASH_MAX_QUEUE,
  hashPassword,
} from "../../src/shared/crypto/index.js";
import {
  markSessionMfa,
  readSessionMfa,
  withTenantContext,
} from "../../src/shared/tenancy/index.js";
import {
  loginBody,
  parseSetCookies,
  startAuthHarness,
  TEST_BCRYPT_COST,
  type AuthHarness,
} from "../../test-utils/auth-harness.js";

const DAY_MS = 86_400_000;
/** Costo alto SOLO para ocupar el cupo de bcrypt un rato (mas de un segundo) mientras llegan los pedidos. */
const BLOCKER_COST = 14;

/**
 * M1-04c · residuales de la revision de seguridad de M1-04b (puntos 1, 3, 5 y 8 con Postgres real).
 */
describe("M1-04c · residuales de auth", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness();
    // Calentamiento: el primer pedido paga la puesta en marcha de Express y del pool; asi los demas llegan
    // al cupo de bcrypt mientras el pedido "ocupante" sigue calculando.
    await request(h.app).post("/api/v1/auth/login").send(loginBody(h.passwords.root));
  });
  afterEach(async () => {
    configurePasswordHashing({
      maxConcurrency: DEFAULT_PASSWORD_HASH_CONCURRENCY,
      maxQueue: DEFAULT_PASSWORD_HASH_MAX_QUEUE,
    });
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });

  const q = async (sql: string, params: unknown[] = []) =>
    (await h.migrator.query(sql, params)).rows;
  const expectBusy = (res: request.Response) => {
    expect(res.status).toBe(429);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code: "RATE_LIMITED" });
    expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    // El rechazo no depende de la cuenta ni de la contrasena: no hay cookies ni datos de sesion.
    expect(parseSetCookies(res).sp_access).toBeUndefined();
  };

  describe("1 · semaforo de bcrypt con tope de cola (429 + Retry-After)", () => {
    /** Ocupa el unico cupo de bcrypt un rato; hay que esperarlo antes de seguir. */
    const occupy = (maxQueue: number) => {
      configurePasswordHashing({ maxConcurrency: 1, maxQueue });
      return hashPassword("clave-de-prueba-ocupa", BLOCKER_COST);
    };

    it("login: con cola llena responde 429 y no es 'credenciales invalidas'; con lugar, completa", async () => {
      // Cola de 1: de dos logins simultaneos uno espera su turno y completa, el otro sobra.
      const blocker = occupy(1);
      const responses = await Promise.all([
        request(h.app).post("/api/v1/auth/login").send(loginBody(h.passwords.ownerA)),
        request(h.app).post("/api/v1/auth/login").send(loginBody(h.passwords.agentA)),
      ]);
      await blocker;
      const statuses = responses.map((res) => res.status).sort();
      expect(statuses).toEqual([200, 429]);
      expectBusy(responses.find((res) => res.status === 429)!);
      expect(parseSetCookies(responses.find((res) => res.status === 200)!).sp_access).toBeDefined();
    });

    it("login con cuenta inexistente tambien da 429 (la saturacion no delata la cuenta)", async () => {
      const blocker = occupy(0);
      const [missing, real] = await Promise.all([
        request(h.app)
          .post("/api/v1/auth/login")
          .send({ email: "nadie@example.com", password: "Cualquiera-1" }),
        request(h.app).post("/api/v1/auth/login").send(loginBody(h.passwords.ownerA)),
      ]);
      await blocker;
      expectBusy(missing);
      expectBusy(real);
    });

    it("aceptar invitacion y restablecer: 429 sin consumir el enlace, que sigue sirviendo despues", async () => {
      const invitation = await q(
        `INSERT INTO "Invitation" ("tenantId","emailNorm","name","role","tokenHash","expiresAt")
         VALUES ($1,'sat@example.com','Nuevo','agent','provisional-' || gen_random_uuid(), $2) RETURNING "id"`,
        [h.seed.a.id, new Date(h.clock.now().getTime() + 7 * DAY_MS)],
      );
      const invite = (await h.credentials.issueInvitationToken({
        tenantId: h.seed.a.id,
        invitationId: invitation[0].id as string,
      }))!;
      const reset = (await h.credentials.issuePasswordResetToken({
        tenantId: h.seed.a.id,
        userId: h.seed.a.agentId,
      }))!;
      const newPassword = `${"Nueva-1-"}${"x".repeat(10)}`;

      const blocker = occupy(0);
      expectBusy(
        await request(h.app)
          .post("/api/v1/auth/invitations/accept")
          .send({ token: invite.token, password: newPassword }),
      );
      expectBusy(
        await request(h.app)
          .post("/api/v1/auth/password/reset")
          .send({ token: reset.token, password: newPassword }),
      );
      await blocker;
      expect(await q(`SELECT 1 FROM "User" WHERE "emailNorm" = 'sat@example.com'`)).toHaveLength(0);

      // Libre el cupo, los mismos enlaces siguen siendo validos.
      expect(
        (
          await request(h.app)
            .post("/api/v1/auth/invitations/accept")
            .send({ token: invite.token, password: newPassword })
        ).status,
      ).toBe(201);
      expect(
        (
          await request(h.app)
            .post("/api/v1/auth/password/reset")
            .send({ token: reset.token, password: newPassword })
        ).status,
      ).toBe(200);
    });

    it("transferir titularidad: 429 con cola llena y no cambia roles", async () => {
      const signIn = await request(h.app)
        .post("/api/v1/auth/login")
        .send(loginBody(h.passwords.ownerA));
      const access = parseSetCookies(signIn).sp_access!.value;
      const blocker = occupy(0);
      const res = await request(h.app)
        .post("/api/v1/tenant/transfer-ownership")
        .set({ Authorization: `Bearer ${access}` })
        .send({ userId: h.seed.a.agentId, password: h.passwords.ownerA.password });
      await blocker;
      expectBusy(res);
      const roles = await q(`SELECT "id","role" FROM "User" WHERE "id" IN ($1,$2)`, [
        h.seed.a.ownerId,
        h.seed.a.agentId,
      ]);
      expect(Object.fromEntries(roles.map((r) => [r.id as string, r.role as string]))).toEqual({
        [h.seed.a.ownerId]: "owner",
        [h.seed.a.agentId]: "agent",
      });
    });
  });

  describe("3 · relleno de forgot: solo el camino real alimenta el p99", () => {
    it("solo una cuenta existente registra muestra; las inexistentes y el superadmin no", async () => {
      const recorded: number[] = [];
      const credentials = createCredentialsService({
        sequelize: h.sequelize,
        clock: h.clock,
        config: resolveAuthConfig({ bcryptCost: TEST_BCRYPT_COST, forgotMinDurationMs: 0 }),
        forgotPadding: { record: (ms) => recorded.push(ms), target: () => 0 },
      });
      for (let i = 0; i < 5; i += 1) {
        await credentials.requestPasswordReset({ email: `inexistente${i}@example.com` });
      }
      await credentials.requestPasswordReset({ email: h.seed.superadminEmail });
      expect(recorded).toHaveLength(0);
      await credentials.requestPasswordReset({ email: h.seed.a.ownerEmail });
      expect(recorded).toHaveLength(1);
      expect(recorded[0]).toBeGreaterThan(0);
    });

    it("una inundacion de emails inexistentes no baja el objetivo", async () => {
      const padding = createDurationPadding({ floorMs: 0, ceilingMs: 5_000 });
      // Muestras del camino real (mas lento que el ficticio): objetivo 25 ms.
      for (let i = 0; i < 30; i += 1) padding.record(25);
      expect(padding.target()).toBe(25);
      const credentials = createCredentialsService({
        sequelize: h.sequelize,
        clock: h.clock,
        config: resolveAuthConfig({ bcryptCost: TEST_BCRYPT_COST, forgotMinDurationMs: 0 }),
        forgotPadding: padding,
      });
      // Mas de 200 pedidos (el tamano de la ventana): si entraran a la muestra, desplazarian a las reales.
      for (let batch = 0; batch < 16; batch += 1) {
        await Promise.all(
          Array.from({ length: 14 }, (_, i) =>
            credentials.requestPasswordReset({ email: `flood${batch}-${i}@example.com` }),
          ),
        );
      }
      expect(padding.target()).toBe(25);
    });
  });

  describe("5 · session-columns: segunda barrera por userId (ademas de RLS)", () => {
    async function insertToken(userId: string): Promise<string> {
      const rows = await q(
        `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt")
         VALUES ($1,$2, 'rt-' || gen_random_uuid(), gen_random_uuid(), now() + interval '1 day') RETURNING "id"`,
        [userId, h.seed.a.id],
      );
      return rows[0].id as string;
    }
    const markOf = async (tokenId: string): Promise<Date | null> =>
      (await q(`SELECT "mfaVerifiedAt" FROM "RefreshToken" WHERE "id" = $1`, [tokenId]))[0]
        .mfaVerifiedAt as Date | null;

    it("un token ajeno (mismo tenant, otro usuario) no se marca ni se lee; el propio si", async () => {
      const ownerToken = await insertToken(h.seed.a.ownerId);
      const at = new Date("2026-11-11T12:00:00Z");
      await withTenantContext(h.sequelize, h.seed.a.id, async () => {
        // RLS deja pasar ambas filas (mismo tenant): lo que frena es el filtro por usuario.
        await markSessionMfa(h.sequelize, ownerToken, h.seed.a.agentId, at);
        expect(await readSessionMfa(h.sequelize, ownerToken, h.seed.a.agentId)).toBeNull();
      });
      expect(await markOf(ownerToken)).toBeNull();

      await withTenantContext(h.sequelize, h.seed.a.id, async () => {
        await markSessionMfa(h.sequelize, ownerToken, h.seed.a.ownerId, at);
        expect(
          (await readSessionMfa(h.sequelize, ownerToken, h.seed.a.ownerId))?.toISOString(),
        ).toBe(at.toISOString());
        // Y el otro usuario sigue sin poder leerla.
        expect(await readSessionMfa(h.sequelize, ownerToken, h.seed.a.agentId)).toBeNull();
      });
      expect((await markOf(ownerToken))?.toISOString()).toBe(at.toISOString());
    });
  });

  describe("8 · contador de carreras de refresh por usuario", () => {
    it("una carrera dentro de la gracia suma 1 al usuario; la reutilizacion fuera de la gracia no", async () => {
      const observability = createAuthObservability();
      const auth = createAuthService({
        sequelize: h.sequelize,
        jwt: h.jwt,
        challenge: h.challenge,
        cipher: h.cipher,
        clock: h.clock,
        limiter: h.limiter,
        rateLimitSalt: "sal-de-prueba-para-el-nonce",
        config: resolveAuthConfig({ bcryptCost: TEST_BCRYPT_COST, refreshReuseGraceSeconds: 10 }),
        observability,
      });
      const outcome = await auth.login({
        email: h.passwords.ownerA.email,
        password: h.passwords.ownerA.password,
      });
      if (outcome.kind !== "session") throw new Error("se esperaba una sesion");
      const original = outcome.issued.refreshToken;

      await auth.refresh(original); // rota: el original queda revocado
      await expect(auth.refresh(original)).rejects.toMatchObject({ name: "RefreshRaceError" });
      await expect(auth.refresh(original)).rejects.toMatchObject({ name: "RefreshRaceError" });
      expect(observability.snapshot()).toMatchObject({
        refreshRaceTotal: 2,
        refreshRaceByUser: [{ userId: h.seed.a.ownerId, count: 2 }],
      });

      // Fuera de la gracia es reutilizacion (posible robo): no es una carrera y no se cuenta.
      h.clock.advance(11_000);
      await expect(auth.refresh(original)).rejects.toMatchObject({ statusCode: 401 });
      expect(observability.snapshot().refreshRaceTotal).toBe(2);
    });
  });
});
