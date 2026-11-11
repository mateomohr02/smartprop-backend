import { z } from "zod";
import { InvitationModel } from "../../../src/db/models/index.js";
import { TenantModel } from "../../../src/db/models/tenant.model.js";
import { AppError } from "../../../src/shared/errors/AppError.js";
import { forbidden, notFound } from "../../../src/shared/http/errors.js";
import type { RouteRegistry } from "../../../src/shared/http/route-registry.js";
import { sendResponse } from "../../../src/shared/http/sendResponse.js";
import { requireTenantId } from "../../../src/shared/tenancy/index.js";
import { catchAsync } from "../../../src/shared/utils/catchAsync.js";
import type { IsolationWorld } from "../../../test-utils/isolation-world.js";
import type { RouteCase } from "../engine/cases.js";

/**
 * RUTAS CANARIO. Hoy la API casi no tiene rutas de panel; sin ellas el motor generado no ejecutaria
 * nada y no habria forma de saber si detecta una fuga. Estas rutas son un reflejo minimo de las reales
 * (listado, lectura por ID, escritura por ID, admin, publica) montadas SOLO en la suite, bajo
 * `/api/v1/canary/**`. Usan los mismos helpers de produccion (`notFound`, `requireTenantId`, modelos con
 * guard), de modo que un cambio que rompa la regla "otro tenant = 404" las rompe a ellas tambien.
 */

/** Las rutas publicas exigen rate limit; el de las canario es holgado para no interferir con la suite. */
const CANARY_RATE_LIMIT = { scope: "canary:ip", limit: 100_000, windowMs: 60_000 };

const RenameSchema = z.object({ name: z.string().min(1).max(120) });

export function defineCanaryRoutes(registry: RouteRegistry): void {
  registry.defineRoute({
    method: "get",
    path: "/api/v1/canary/invitations",
    surface: "panel",
    lists: "Invitation",
    handler: catchAsync(async (_req, res) => {
      const rows = await InvitationModel.findAll({
        where: { tenantId: requireTenantId() },
        attributes: ["id", "name"],
      });
      sendResponse(
        res,
        200,
        rows.map((row) => row.get({ plain: true })),
      );
    }),
  });
  registry.defineRoute({
    method: "get",
    path: "/api/v1/canary/invitations/:id",
    surface: "panel",
    resource: { param: "id", model: "Invitation" },
    handler: catchAsync(async (req, res) => {
      const row = await InvitationModel.findOne({
        where: { id: String(req.params.id), tenantId: requireTenantId() },
        attributes: ["id", "name"],
      });
      if (!row) throw notFound();
      sendResponse(res, 200, row.get({ plain: true }));
    }),
  });
  registry.defineRoute({
    method: "patch",
    path: "/api/v1/canary/invitations/:id",
    surface: "panel",
    roles: ["owner", "admin"],
    resource: { param: "id", model: "Invitation" },
    body: RenameSchema,
    handler: catchAsync(async (req, res) => {
      const [count] = await InvitationModel.update(
        { name: (req.body as z.infer<typeof RenameSchema>).name },
        { where: { id: String(req.params.id), tenantId: requireTenantId() } },
      );
      if (count === 0) throw notFound();
      sendResponse(res, 200, null);
    }),
  });
  registry.defineRoute({
    method: "get",
    path: "/api/v1/admin/canary/tenants",
    surface: "admin",
    handler: catchAsync(async (_req, res) => {
      const tenants = await TenantModel.findAll({ attributes: ["slug"] });
      sendResponse(res, 200, tenants.map((tenant) => tenant.slug).sort());
    }),
  });
  registry.defineRoute({
    method: "get",
    path: "/api/v1/public/canary/invitations/:id",
    surface: "public",
    rateLimit: CANARY_RATE_LIMIT,
    handler: catchAsync(async (req, res) => {
      const row = await InvitationModel.findOne({
        where: { id: String(req.params.id), tenantId: requireTenantId() },
        attributes: ["id", "name"],
      });
      if (!row) throw notFound();
      sendResponse(res, 200, row.get({ plain: true }));
    }),
  });
  registry.defineRoute({
    method: "get",
    path: "/api/v1/public/canary/ping",
    surface: "public",
    rateLimit: CANARY_RATE_LIMIT,
    handler: (_req, res) => {
      sendResponse(res, 200, { ok: true });
    },
  });
}

/** Casos de las rutas canario (el mismo formato que `route-cases.ts`). */
export const CANARY_CASES: Record<string, RouteCase> = {
  "GET /api/v1/canary/invitations": {
    kind: "panel",
    expectOwnMarkers: (world) => [world.seed.a.invitationId],
  },
  "GET /api/v1/canary/invitations/:id": {
    kind: "panel",
    params: (world) => ({
      id: { own: world.seed.a.invitationId, foreign: world.seed.b.invitationId },
    }),
  },
  "PATCH /api/v1/canary/invitations/:id": {
    kind: "panel",
    params: (world) => ({
      id: { own: world.seed.a.invitationId, foreign: world.seed.b.invitationId },
    }),
    body: { name: "Nombre nuevo de prueba" },
  },
  "GET /api/v1/admin/canary/tenants": { kind: "admin" },
  "GET /api/v1/public/canary/invitations/:id": {
    kind: "public",
    params: (world) => ({
      id: { own: world.seed.a.invitationId, foreign: world.seed.b.invitationId },
    }),
    ownStatus: [200],
  },
  "GET /api/v1/public/canary/ping": { kind: "public", ownStatus: [200] },
};

/* ------------------------------------------------------------------------------------------------
 * RUTAS VULNERABLES (solo para probar el motor): cada una rompe UNA regla de aislamiento. La suite
 * exige que el motor las detecte; si dejara de detectarlas, la suite generada no valdria nada.
 * ---------------------------------------------------------------------------------------------- */

export interface VulnerableRoute {
  key: string;
  /** Fragmento que debe aparecer en la violacion que reporta el motor. */
  expected: string;
  roles?: ("owner" | "admin" | "agent")[];
  case: RouteCase;
}

export function defineVulnerableRoutes(registry: RouteRegistry, world: IsolationWorld): void {
  const foreignId = world.seed.b.invitationId;
  const find = async (id: string) =>
    InvitationModel.findOne({ where: { id, tenantId: requireTenantId() }, attributes: ["id"] });

  // 1. Responde 403 ante un recurso ajeno (revela que existe).
  registry.defineRoute({
    method: "get",
    path: "/api/v1/vuln/forbidden/:id",
    surface: "panel",
    resource: { param: "id", model: "Invitation" },
    handler: catchAsync(async (req, res) => {
      const row = await find(String(req.params.id));
      if (!row) throw forbidden();
      sendResponse(res, 200, { id: row.id });
    }),
  });
  // 2. Filtra el dato: devuelve 200 con el ID de B (simula una consulta sin filtro de tenant).
  registry.defineRoute({
    method: "get",
    path: "/api/v1/vuln/leak/:id",
    surface: "panel",
    resource: { param: "id", model: "Invitation" },
    handler: (req, res) => {
      sendResponse(res, 200, { id: String(req.params.id) });
    },
  });
  // 3. 404 distinguible: el mensaje delata que el recurso es de otro tenant.
  registry.defineRoute({
    method: "get",
    path: "/api/v1/vuln/distinct/:id",
    surface: "panel",
    resource: { param: "id", model: "Invitation" },
    handler: catchAsync(async (req, res) => {
      const row = await find(String(req.params.id));
      if (!row) {
        if (String(req.params.id) === foreignId) throw new AppError("Pertenece a otro tenant", 404);
        throw notFound();
      }
      sendResponse(res, 200, { id: row.id });
    }),
  });
  // 4. Escribe en B (simula una escritura con otro rol/conexion) y responde 404 como si nada.
  registry.defineRoute({
    method: "patch",
    path: "/api/v1/vuln/writeb/:id",
    surface: "panel",
    resource: { param: "id", model: "Invitation" },
    body: RenameSchema,
    handler: catchAsync(async (req, res) => {
      await world.migrator.query(`UPDATE "Invitation" SET "name" = $1 WHERE "id" = $2`, [
        `modificado ${Date.now()}`,
        foreignId,
      ]);
      const row = await find(String(req.params.id));
      if (!row) throw notFound();
      sendResponse(res, 200, null);
    }),
  });
  // 5. Admin que devuelve emails de usuarios de los tenants.
  registry.defineRoute({
    method: "get",
    path: "/api/v1/admin/vuln/users",
    surface: "admin",
    handler: (_req, res) => {
      sendResponse(res, 200, [world.seed.a.ownerEmail, world.seed.b.ownerEmail]);
    },
  });
  // 6. Publica que devuelve un dato de B (ignora la firma del tenant).
  registry.defineRoute({
    method: "get",
    path: "/api/v1/public/vuln/echo/:id",
    surface: "public",
    rateLimit: CANARY_RATE_LIMIT,
    handler: (req, res) => {
      sendResponse(res, 200, { id: String(req.params.id) });
    },
  });
}

const invitationParams = (world: IsolationWorld) => ({
  id: { own: world.seed.a.invitationId, foreign: world.seed.b.invitationId },
});

export const VULNERABLE_ROUTES: VulnerableRoute[] = [
  {
    key: "GET /api/v1/vuln/forbidden/:id",
    expected: "se esperaba 404 (nunca 403",
    case: { kind: "panel", params: invitationParams },
  },
  {
    key: "GET /api/v1/vuln/leak/:id",
    expected: "se esperaba 404",
    case: { kind: "panel", params: invitationParams },
  },
  {
    key: "GET /api/v1/vuln/distinct/:id",
    expected: "se distingue de uno inexistente",
    case: { kind: "panel", params: invitationParams },
  },
  {
    key: "PATCH /api/v1/vuln/writeb/:id",
    expected: "el tenant B CAMBIO",
    case: { kind: "panel", params: invitationParams, body: { name: "x" } },
  },
  {
    key: "GET /api/v1/admin/vuln/users",
    expected: "la respuesta contiene datos que no le corresponden",
    case: { kind: "admin" },
  },
  {
    key: "GET /api/v1/public/vuln/echo/:id",
    expected: "se esperaba 404",
    case: { kind: "public", params: invitationParams },
  },
];
