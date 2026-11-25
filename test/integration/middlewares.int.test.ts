import { randomBytes, randomUUID } from "node:crypto";
import {
  ApiErrorResponseSchema,
  InviteUserSchema,
  apiSuccessSchema,
  type UserRole,
} from "@smartprop/shared";
import type { Client } from "pg";
import { pino } from "pino";
import type { Sequelize } from "sequelize";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createApp } from "../../src/app.js";
import { TenantModel } from "../../src/db/models/tenant.model.js";
import { UserModel } from "../../src/db/models/user.model.js";
import { initModels } from "../../src/db/models/index.js";
import { FakeClock } from "../../src/shared/clock/index.js";
import { createAesGcmCipher } from "../../src/shared/crypto/index.js";
import { notFound } from "../../src/shared/http/errors.js";
import { requireSession } from "../../src/shared/http/locals.js";
import {
  createRouteRegistry,
  listRoutes,
  type RouteRegistry,
} from "../../src/shared/http/route-registry.js";
import { sendResponse } from "../../src/shared/http/sendResponse.js";
import { createChallengeService, createJwtService } from "../../src/shared/jwt/index.js";
import { SITE_HEADERS, signSiteRequest } from "../../src/shared/middlewares/index.js";
import { createRateLimiter } from "../../src/shared/ratelimit/index.js";
import { requireTenantId } from "../../src/shared/tenancy/index.js";
import { catchAsync } from "../../src/shared/utils/catchAsync.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";
import { ensureSessions } from "../../test-utils/sessions.js";

const JWT_SECRET = "j".repeat(40);
const SITE_KEY_A = "site-key-a-0123456789abcdef";
const SITE_KEY_B = "site-key-b-0123456789abcdef";
const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const SuccessSchema = apiSuccessSchema(z.unknown());

describe("middlewares de L01 con Postgres real, rol app y RLS", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let sequelize: Sequelize;
  let seed: SeedResult;
  let registry: RouteRegistry;
  let app: ReturnType<typeof createApp>;
  const clock = new FakeClock("2026-11-11T12:00:00Z");
  const cipher = createAesGcmCipher([randomBytes(32).toString("base64")]);
  const jwt = createJwtService({
    secrets: [JWT_SECRET],
    issuer: "smartprop-api",
    ttlSeconds: 900,
    clock,
  });

  /** Sesion viva de cada usuario sembrado (el `sid` de sus tokens). Los usuarios inexistentes llevan un sid al azar. */
  let sessions = new Map<string, string>();
  const token = (userId: string, tenantId: string | null, role: UserRole) =>
    jwt.sign({
      sub: userId,
      tid: tenantId,
      role,
      sid: sessions.get(userId) ?? randomUUID(),
      ...(role === "superadmin" ? { mfa: true } : {}),
    });
  const bearer = (value: string) => ({ Authorization: `Bearer ${value}` });
  const ownerA = () => bearer(token(seed.a.ownerId, seed.a.id, "owner"));
  const agentA = () => bearer(token(seed.a.agentId, seed.a.id, "agent"));
  const ownerB = () => bearer(token(seed.b.ownerId, seed.b.id, "owner"));
  const root = () => bearer(token(seed.superadminId, null, "superadmin"));

  /** El trigger tenant_protect_columns solo deja tocar status/claves con app.role = 'superadmin'. */
  const updateTenant = async (sql: string, params: unknown[]) => {
    await migrator.query("BEGIN");
    try {
      await migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await migrator.query(sql, params);
      await migrator.query("COMMIT");
    } catch (error) {
      await migrator.query("ROLLBACK");
      throw error;
    }
  };
  const setTenantStatus = (tenantId: string, status: string) =>
    updateTenant(`UPDATE "Tenant" SET "status" = $1 WHERE "id" = $2`, [status, tenantId]);

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    seed = await seedTwoTenants(migrator);
    sessions = await ensureSessions(migrator);
    for (const [tenantId, key] of [
      [seed.a.id, SITE_KEY_A],
      [seed.b.id, SITE_KEY_B],
    ] as const) {
      await updateTenant(`UPDATE "Tenant" SET "siteApiKeyEnc" = $1 WHERE "id" = $2`, [
        cipher.encrypt(key, tenantId),
        tenantId,
      ]);
    }
    sequelize = connectSequelize(pg.appUri);
    initModels(sequelize);

    registry = createRouteRegistry();
    app = createApp({
      env: { NODE_ENV: "test", CORS_ORIGINS: [] },
      logger: pino({ level: "silent" }),
      clock,
      registry,
      rateLimiter: createRateLimiter({ sequelize, salt: "sal-de-prueba-0123456789", clock }),
      security: {
        sequelize,
        jwt,
        challenge: createChallengeService({ secrets: [JWT_SECRET], ttlSeconds: 300, clock }),
        cipher,
        rateLimitSalt: "sal-de-prueba-0123456789",
        siteSignatureToleranceSeconds: 60,
      },
      extraRoutes: (r) => {
        // Panel: listado y recurso por ID del tenant (el servicio filtra por el tenantId del contexto).
        r.defineRoute({
          method: "get",
          path: "/api/v1/people",
          surface: "panel",
          lists: "User",
          handler: catchAsync(async (_req, res) => {
            const users = await UserModel.findAll({
              where: { tenantId: requireTenantId() },
              attributes: ["id", "email", "role"],
            });
            sendResponse(
              res,
              200,
              users.map((user) => user.get({ plain: true })),
            );
          }),
        });
        r.defineRoute({
          method: "get",
          path: "/api/v1/people/:id",
          surface: "panel",
          resource: { param: "id", model: "User" },
          handler: catchAsync(async (req, res) => {
            const user = await UserModel.findOne({
              where: { id: String(req.params.id), tenantId: requireTenantId() },
              attributes: ["id", "email", "role"],
            });
            if (!user) throw notFound();
            sendResponse(res, 200, user.get({ plain: true }));
          }),
        });
        r.defineRoute({
          method: "post",
          path: "/api/v1/people/:id/deactivate",
          surface: "panel",
          roles: ["owner", "admin"],
          resource: { param: "id", model: "User" },
          handler: catchAsync(async (req, res) => {
            const [count] = await UserModel.update(
              { isActive: false },
              { where: { id: String(req.params.id), tenantId: requireTenantId() } },
            );
            if (count === 0) throw notFound();
            sendResponse(res, 200, null);
          }),
        });
        r.defineRoute({
          method: "post",
          path: "/api/v1/people",
          surface: "panel",
          roles: ["owner", "admin"],
          body: InviteUserSchema,
          handler: (req, res) => {
            sendResponse(res, 201, { email: (req.body as { email: string }).email });
          },
        });
        r.defineRoute({
          method: "get",
          path: "/api/v1/billing/subscription",
          surface: "panel",
          roles: ["owner", "admin"],
          subscription: "exempt",
          handler: (_req, res) => {
            sendResponse(res, 200, { status: requireSession(res).tenantStatus });
          },
        });
        r.defineRoute({
          method: "get",
          path: "/api/v1/metrics/overview",
          surface: "panel",
          feature: "metrics",
          handler: (_req, res) => {
            sendResponse(res, 200, null);
          },
        });
        r.defineRoute({
          method: "get",
          path: "/api/v1/admin/probe-tenants",
          surface: "admin",
          handler: catchAsync(async (_req, res) => {
            const tenants = await TenantModel.findAll({ attributes: ["slug"] });
            sendResponse(res, 200, tenants.map((tenant) => tenant.slug).sort());
          }),
        });
        r.defineRoute({
          method: "get",
          path: "/api/v1/public/whoami",
          surface: "public",
          rateLimit: { scope: "test:whoami", limit: 1000, windowMs: 60_000 },
          handler: catchAsync(async (_req, res) => {
            const tenantId = requireTenantId();
            const users = await UserModel.count({ where: { tenantId } });
            sendResponse(res, 200, { tenantId, users });
          }),
        });
        r.defineRoute({
          method: "post",
          path: "/api/v1/public/echo",
          surface: "public",
          rateLimit: { scope: "test:echo", limit: 1000, windowMs: 60_000 },
          body: z.object({ text: z.string().min(1) }),
          handler: (req, res) => {
            sendResponse(res, 200, {
              tenantId: requireTenantId(),
              text: (req.body as { text: string }).text,
            });
          },
        });
        r.defineRoute({
          method: "get",
          path: "/limited",
          surface: "internal",
          rateLimit: { scope: "test:limited", limit: 2, windowMs: 60_000 },
          handler: (_req, res) => {
            sendResponse(res, 200, null);
          },
        });
      },
    });
  });

  afterEach(async () => {
    await updateTenant(`UPDATE "Tenant" SET "status" = 'active' WHERE true`, []);
    await migrator.query(`UPDATE "User" SET "isActive" = true`);
    clock.set("2026-11-11T12:00:00Z");
  });

  afterAll(async () => {
    await sequelize?.close();
    await migrator?.end();
    await pg?.stop();
  });

  const expectFail = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code });
  };

  describe("authenticate (panel)", () => {
    it("token valido: 200, sobre estandar y datos solo del tenant del token", async () => {
      const res = await request(app).get("/api/v1/people").set(ownerA());
      expect(res.status).toBe(200);
      SuccessSchema.parse(res.body);
      const emails = (res.body.data as Array<{ email: string }>).map((user) => user.email).sort();
      expect(emails).toEqual([seed.a.agentEmail, seed.a.ownerEmail].sort());
      expect(JSON.stringify(res.body)).not.toContain("hash-de-prueba");
    });

    it("sin token, con esquema distinto, basura o firmado con otro secreto: 401 identico", async () => {
      const forged = createJwtService({
        secrets: ["x".repeat(40)],
        issuer: "smartprop-api",
        ttlSeconds: 900,
        clock,
      }).sign({
        sub: seed.a.ownerId,
        tid: seed.a.id,
        role: "owner",
        sid: sessions.get(seed.a.ownerId)!,
      });
      const responses = [
        await request(app).get("/api/v1/people"),
        await request(app).get("/api/v1/people").set("Authorization", "Basic abc"),
        await request(app).get("/api/v1/people").set("Authorization", "Bearer basura"),
        await request(app).get("/api/v1/people").set(bearer(forged)),
      ];
      for (const res of responses) {
        expectFail(res, 401, "UNAUTHORIZED");
        expect(res.body).toEqual(responses[0]!.body);
      }
    });

    it("token vencido: 401 (la renovacion es del modulo auth)", async () => {
      const headers = ownerA();
      clock.advance(900_000);
      expectFail(await request(app).get("/api/v1/people").set(headers), 401, "UNAUTHORIZED");
    });

    it("usuario desactivado: sus tokens vigentes dejan de servir al instante", async () => {
      const headers = ownerA();
      expect((await request(app).get("/api/v1/people").set(headers)).status).toBe(200);
      await migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        seed.a.ownerId,
      ]);
      expectFail(await request(app).get("/api/v1/people").set(headers), 401, "UNAUTHORIZED");
    });

    it("usuario inexistente o tenant del token que no es el del usuario: 401", async () => {
      const ghost = bearer(token("99999999-9999-4999-8999-999999999999", seed.a.id, "owner"));
      expectFail(await request(app).get("/api/v1/people").set(ghost), 401, "UNAUTHORIZED");
      // Usuario de A con tid de B (token firmado con el secreto correcto): no coincide con la DB.
      const crossed = bearer(token(seed.a.ownerId, seed.b.id, "owner"));
      expectFail(await request(app).get("/api/v1/people").set(crossed), 401, "UNAUTHORIZED");
      // Y a la inversa: nunca devuelve datos de B.
      const res = await request(app).get("/api/v1/people").set(crossed);
      expect(JSON.stringify(res.body)).not.toContain(seed.b.ownerEmail);
    });

    it("el rol que manda es el de la DB, no el del token (token 'owner' de un agente: 403)", async () => {
      const inflated = bearer(token(seed.a.agentId, seed.a.id, "owner"));
      expectFail(
        await request(app).post(`/api/v1/people/${seed.a.ownerId}/deactivate`).set(inflated),
        403,
        "FORBIDDEN",
      );
      const owner = await migrator.query(`SELECT "isActive" FROM "User" WHERE "id" = $1`, [
        seed.a.ownerId,
      ]);
      expect(owner.rows[0].isActive).toBe(true);
    });

    it("token de superadmin en el panel y de tenant en admin: 403", async () => {
      expectFail(await request(app).get("/api/v1/people").set(root()), 403, "FORBIDDEN");
      expectFail(
        await request(app).get("/api/v1/admin/probe-tenants").set(ownerA()),
        403,
        "FORBIDDEN",
      );
    });

    it("cabecera X-Tenant-Id y query tenantId no cambian el tenant", async () => {
      const res = await request(app)
        .get(`/api/v1/people?tenantId=${seed.b.id}`)
        .set(ownerA())
        .set("X-Tenant-Id", seed.b.id);
      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain(seed.b.ownerEmail);
    });
  });

  describe("restrictTo · matriz de roles D10 (SEC-04)", () => {
    it("un agente no puede invitar ni desactivar usuarios: 403", async () => {
      const invite = { email: "nuevo@example.com", name: "Nuevo Usuario", role: "agent" };
      expectFail(
        await request(app).post("/api/v1/people").set(agentA()).send(invite),
        403,
        "FORBIDDEN",
      );
      expectFail(
        await request(app).post(`/api/v1/people/${seed.a.ownerId}/deactivate`).set(agentA()),
        403,
        "FORBIDDEN",
      );
      // El usuario sigue activo.
      const owner = await migrator.query(`SELECT "isActive" FROM "User" WHERE "id" = $1`, [
        seed.a.ownerId,
      ]);
      expect(owner.rows[0].isActive).toBe(true);
    });

    it("owner si puede invitar (201) y el agente no ve la ruta de facturacion", async () => {
      const invite = { email: "nuevo@example.com", name: "Nuevo Usuario", role: "agent" };
      const created = await request(app).post("/api/v1/people").set(ownerA()).send(invite);
      expect(created.status).toBe(201);
      SuccessSchema.parse(created.body);
      expectFail(
        await request(app).get("/api/v1/billing/subscription").set(agentA()),
        403,
        "FORBIDDEN",
      );
    });
  });

  describe("recurso de otro tenant -> 404, nunca 403 (SEC-01)", () => {
    it("el usuario de A pide un usuario de B por ID: 404 sin datos de B", async () => {
      const own = await request(app).get(`/api/v1/people/${seed.a.agentId}`).set(ownerA());
      expect(own.status).toBe(200);
      const res = await request(app).get(`/api/v1/people/${seed.b.agentId}`).set(ownerA());
      expectFail(res, 404, "NOT_FOUND");
      expect(JSON.stringify(res.body)).not.toContain(seed.b.agentEmail);
      // Mismo cuerpo que un ID inexistente y que un ID mal formado: no se distingue.
      const missing = await request(app)
        .get("/api/v1/people/99999999-9999-4999-8999-999999999999")
        .set(ownerA());
      const malformed = await request(app).get("/api/v1/people/no-es-uuid").set(ownerA());
      expect(res.body).toEqual(missing.body);
      expect(res.body).toEqual(malformed.body);
    });

    it("escribir sobre un recurso de B: 404 y B no cambia", async () => {
      const res = await request(app)
        .post(`/api/v1/people/${seed.b.agentId}/deactivate`)
        .set(ownerA());
      expectFail(res, 404, "NOT_FOUND");
      const rows = await migrator.query(`SELECT "isActive" FROM "User" WHERE "id" = $1`, [
        seed.b.agentId,
      ]);
      expect(rows.rows[0].isActive).toBe(true);
    });

    it("el listado de A nunca incluye filas de B, y viceversa", async () => {
      const a = await request(app).get("/api/v1/people").set(ownerA());
      const b = await request(app).get("/api/v1/people").set(ownerB());
      expect(JSON.stringify(a.body)).not.toContain(seed.b.ownerEmail);
      expect(JSON.stringify(b.body)).not.toContain(seed.a.ownerEmail);
      expect((b.body.data as unknown[]).length).toBe(2);
    });
  });

  describe("validateSubscription y requireFeature (D15, L11)", () => {
    it("tenant blocked: 403 SUBSCRIPTION_BLOCKED en el panel, pero facturacion sigue accesible", async () => {
      await setTenantStatus(seed.a.id, "blocked");
      expectFail(
        await request(app).get("/api/v1/people").set(ownerA()),
        403,
        "SUBSCRIPTION_BLOCKED",
      );
      const billing = await request(app).get("/api/v1/billing/subscription").set(ownerA());
      expect(billing.status).toBe(200);
      expect(billing.body.data).toEqual({ status: "blocked" });
      // El otro tenant no se ve afectado.
      expect((await request(app).get("/api/v1/people").set(ownerB())).status).toBe(200);
    });

    it.each(["site_suspended", "canceled"])("tenant %s: panel bloqueado", async (status) => {
      await setTenantStatus(seed.a.id, status);
      expectFail(
        await request(app).get("/api/v1/people").set(ownerA()),
        403,
        "SUBSCRIPTION_BLOCKED",
      );
    });

    it("past_due sigue operando; el superadmin no pasa por la suscripcion", async () => {
      await setTenantStatus(seed.a.id, "past_due");
      expect((await request(app).get("/api/v1/people").set(ownerA())).status).toBe(200);
      await setTenantStatus(seed.a.id, "blocked");
      expect((await request(app).get("/api/v1/admin/probe-tenants").set(root())).status).toBe(200);
    });

    it("feature sin plan conectado: falla cerrado con 403 FEATURE_NOT_AVAILABLE", async () => {
      expectFail(
        await request(app).get("/api/v1/metrics/overview").set(ownerA()),
        403,
        "FEATURE_NOT_AVAILABLE",
      );
    });
  });

  describe("validateBody", () => {
    it("422 con el detalle por campo y sin escribir nada", async () => {
      const res = await request(app)
        .post("/api/v1/people")
        .set(ownerA())
        .send({ email: "no-es-un-email", name: "", role: "owner" });
      expectFail(res, 422, "VALIDATION_ERROR");
      const fields = (res.body.errors as Array<{ field: string }>)
        .map((error) => error.field)
        .sort();
      expect(fields).toEqual(["email", "name", "role"]);
    });
  });

  describe("superadmin (admin)", () => {
    it("lee Tenant (D20) y su sesion se revalida con su propia fila", async () => {
      const res = await request(app).get("/api/v1/admin/probe-tenants").set(root());
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([seed.a.slug, seed.b.slug].sort());
    });

    it("superadmin desactivado: sus tokens vigentes dejan de servir (401)", async () => {
      const headers = root();
      await migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        seed.superadminId,
      ]);
      expectFail(
        await request(app).get("/api/v1/admin/probe-tenants").set(headers),
        401,
        "UNAUTHORIZED",
      );
    });
  });

  describe("ruta publica firmada (validateSiteSignature + validateTenant)", () => {
    interface Options {
      key?: string;
      tenantId?: string;
      method?: "get" | "post";
      path?: string;
      body?: object;
      timestamp?: number;
    }
    const signed = (options: Options = {}) => {
      const {
        key = SITE_KEY_A,
        tenantId = seed.a.id,
        method = "get",
        path = "/api/v1/public/whoami",
        body,
      } = options;
      const timestamp = options.timestamp ?? Math.floor(clock.now().getTime() / 1000);
      const nonce = randomBytes(16).toString("hex");
      const raw = body === undefined ? "" : JSON.stringify(body);
      const agent = request(app);
      const req = agent[method](path)
        .set(SITE_HEADERS.tenantId, tenantId)
        .set(SITE_HEADERS.timestamp, String(timestamp))
        .set(SITE_HEADERS.nonce, nonce)
        .set(
          SITE_HEADERS.signature,
          signSiteRequest(key, { method, url: path, timestamp, nonce, tenantId, body: raw }),
        );
      return body === undefined ? req : req.set("Content-Type", "application/json").send(raw);
    };

    it("firma valida: el contexto de tenant es el de la firma y RLS limita los datos", async () => {
      const a = await signed();
      expect(a.status).toBe(200);
      SuccessSchema.parse(a.body);
      expect(a.body.data).toEqual({ tenantId: seed.a.id, users: 2 });
      const b = await signed({ key: SITE_KEY_B, tenantId: seed.b.id });
      expect(b.body.data).toEqual({ tenantId: seed.b.id, users: 2 });
    });

    it("SEC-02: firma con la clave de A declarando el TENANT_ID de B -> 401", async () => {
      expectFail(await signed({ key: SITE_KEY_A, tenantId: seed.b.id }), 401, "UNAUTHORIZED");
      expectFail(await signed({ key: SITE_KEY_B, tenantId: seed.a.id }), 401, "UNAUTHORIZED");
    });

    it("X-Tenant-Id y tenantId en el body no mueven el contexto", async () => {
      const res = await signed({
        method: "post",
        path: "/api/v1/public/echo",
        body: { text: "hola" },
      }).set("X-Tenant-Id", seed.b.id);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ tenantId: seed.a.id, text: "hola" });
    });

    it("firma vencida: 401", async () => {
      expectFail(await signed({ timestamp: 1_000 }), 401, "UNAUTHORIZED");
    });

    it("tenant inexistente: 401 igual que una firma incorrecta", async () => {
      const ghost = "99999999-9999-4999-8999-999999999999";
      const missing = await signed({ tenantId: ghost });
      const wrong = await signed({ key: ["otra", "clave", "0123456789abcdef"].join("-") });
      expectFail(missing, 401, "UNAUTHORIZED");
      expect(missing.body).toEqual(wrong.body);
    });

    it("clave del tenant A copiada a la fila de B (AAD distinto): no se acepta", async () => {
      const original = (
        await migrator.query(`SELECT "siteApiKeyEnc" AS enc FROM "Tenant" WHERE "id" = $1`, [
          seed.b.id,
        ])
      ).rows[0].enc as string;
      await updateTenant(`UPDATE "Tenant" SET "siteApiKeyEnc" = $1 WHERE "id" = $2`, [
        cipher.encrypt(SITE_KEY_A, seed.a.id),
        seed.b.id,
      ]);
      try {
        const res = await signed({ key: SITE_KEY_A, tenantId: seed.b.id });
        expect(res.status).toBe(500);
        expect(res.body).toEqual({ status: "error", message: "Error interno del servidor" });
      } finally {
        await updateTenant(`UPDATE "Tenant" SET "siteApiKeyEnc" = $1 WHERE "id" = $2`, [
          original,
          seed.b.id,
        ]);
      }
    });

    it.each(["site_suspended", "canceled"])("tenant %s: 503 con Retry-After", async (status) => {
      await setTenantStatus(seed.a.id, status);
      const res = await signed();
      expect(res.status).toBe(503);
      expect(res.headers["retry-after"]).toBeDefined();
      expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ status: "error" });
      // B sigue sirviendo.
      expect((await signed({ key: SITE_KEY_B, tenantId: seed.b.id })).status).toBe(200);
    });

    it("blocked y past_due: el sitio sigue online (D11)", async () => {
      for (const status of ["blocked", "past_due"]) {
        await setTenantStatus(seed.a.id, status);
        expect((await signed()).status).toBe(200);
      }
    });

    it("body invalido en ruta publica: 422", async () => {
      const res = await signed({ method: "post", path: "/api/v1/public/echo", body: { text: "" } });
      expectFail(res, 422, "VALIDATION_ERROR");
    });
  });

  describe("rate limit por ruta (T7) y registro", () => {
    it("tercer pedido de la misma IP dentro de la ventana: 429 con Retry-After", async () => {
      expect((await request(app).get("/limited")).status).toBe(200);
      expect((await request(app).get("/limited")).status).toBe(200);
      const blocked = await request(app).get("/limited");
      expectFail(blocked, 429, "RATE_LIMITED");
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
    });

    it("listRoutes incluye /health y todo lo registrado, con sus metadatos", () => {
      const routes = listRoutes(registry);
      const find = (method: string, path: string) =>
        routes.find((route) => route.method === method && route.path === path);
      expect(find("get", "/health")).toMatchObject({ surface: "internal" });
      expect(find("get", "/api/v1/people/:id")).toMatchObject({
        surface: "panel",
        resources: [{ param: "id", model: "User" }],
      });
      expect(find("get", "/api/v1/people")).toMatchObject({ lists: "User" });
      expect(find("post", "/api/v1/people")).toMatchObject({
        roles: ["owner", "admin"],
        hasBody: true,
      });
      expect(find("get", "/api/v1/admin/probe-tenants")).toMatchObject({ surface: "admin" });
      expect(find("get", "/api/v1/public/whoami")).toMatchObject({ surface: "public" });
      expect(find("get", "/limited")).toMatchObject({ rateLimited: true });
      // 11 de prueba (incluye /health) + 7 de auth + 5 de usuarios + 5 de catalogo + 4 del
      // backoffice de catalogo + 6 de inmuebles + 6 de publicaciones (M3-03) + 2 de usuarios
      // (`GET /session` y `GET /users/lookup`, M5-05) + 31 del backoffice y del editor del sitio (M9-02: 16 de
      // inmobiliarias, 6 de errores y envios fallidos, 8 del editor y del canje de la vista previa, 1 de lectura de su
      // sesion) + 4 de auth de Google (D28: `providers`, `google/start`, `google/callback` y `google/exchange`)
      // + 1 de usuarios (D29: `POST /users/invitations/:id/resend`) + 2 del backoffice de la marca de bonificada (D45:
      // `PUT` y `DELETE /admin/tenants/:id/complimentary`).
      expect(routes).toHaveLength(86);
      // Cada ruta de panel con :param tiene su recurso declarado.
      for (const route of routes.filter((r) => r.surface === "panel" && r.path.includes(":"))) {
        expect(route.resources.length).toBeGreaterThan(0);
      }
    });

    it("el uuid de los recursos de prueba es valido (sanidad de la siembra)", () => {
      for (const id of [seed.a.ownerId, seed.b.agentId, seed.a.id]) expect(id).toMatch(UUID_REGEX);
    });
  });
});
