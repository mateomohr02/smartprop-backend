import type { IsolationWorld } from "../../../test-utils/isolation-world.js";
import type { RouteCase } from "../engine/cases.js";
import { ADMIN_CASES, ADMIN_PUBLIC_CASES } from "./admin-cases.js";
import { AUTH_CASES } from "./auth-cases.js";
import { BILLING_ADMIN_CASES, BILLING_CASES } from "./billing-cases.js";
import { EXPORT_CASES } from "./export-cases.js";
import { BLOG_CASES } from "./blog-cases.js";
import { COMMERCIAL_CASES } from "./commercial-cases.js";
import { CATALOG_ADMIN_CASES, CATALOG_CASES } from "./catalog-cases.js";
import { MEDIA_CASES } from "./media-cases.js";
import { INVENTORY_CASES } from "./inventory-cases.js";
import { LEADS_CASES } from "./leads-cases.js";
import { METRICS_CASES, METRICS_PANEL_CASES } from "./metrics-cases.js";
import { PANEL_CLOSURE_CASES } from "./panel-closure-cases.js";
import { PUBLIC_CASES } from "./public-cases.js";

/**
 * REGISTRO DE COBERTURA DE RUTAS (SEC-01, SEC-02, SEC-11, SEC-14, SEC-15).
 *
 * La suite recorre `listRoutes()` y exige, para cada ruta registrada, una entrada aca o en
 * `route-exemptions.ts`. Una ruta nueva sin entrada hace FALLAR `pnpm test:isolation` y el mensaje dice
 * que agregar. La clave es `METODO /ruta/:param` tal cual esta en `defineRoute`.
 *
 * Que caso usar segun la superficie de la ruta:
 *  - `panel` con `resource`: `{ kind: "panel", params: (w) => ({ id: { own, foreign } }), body? }` donde
 *    `own` es un recurso de A y `foreign` uno de B (`world.createUser(...)` crea usuarios nuevos cuando
 *    la ruta modifica o desactiva el recurso). Hay que agregar su tabla a `MODEL_REGISTRY`.
 *  - `panel` con `lists`: `expectOwnMarkers` con un valor de A que el listado debe devolver.
 *  - `panel` con un id de recurso en el BODY (no en la ruta): caso `custom`.
 *  - `admin`: `{ kind: "admin", mayChange? }` (el backoffice nunca devuelve ni modifica datos de usuarios).
 *  - `public`: `{ kind: "public", params?, body? }` (SEC-02 se prueba solo).
 *  - `webhook`: `{ kind: "webhook" }`.
 *  - `auth` (previas a la sesion): `{ kind: "custom", covers, run }`; ver `auth-cases.ts`.
 *
 * Los casos `custom` usan `world.reset()`: ids y contrasenas nuevos en cada uno; lealos del mundo en cada uso.
 */
const newUser = (world: IsolationWorld, tenant: "a" | "b") => world.createUser(tenant, "agent");

/** Ids de un usuario propio (de A) y uno ajeno (de B), recien creados: la ruta puede modificarlos. */
const userParams = async (world: IsolationWorld) => ({
  id: { own: await newUser(world, "a"), foreign: await newUser(world, "b") },
});

export const ROUTE_CASES: Record<string, RouteCase> = {
  ...AUTH_CASES,
  ...BILLING_CASES,
  ...BILLING_ADMIN_CASES,
  ...EXPORT_CASES,
  ...ADMIN_CASES,
  ...ADMIN_PUBLIC_CASES,
  ...CATALOG_CASES,
  ...CATALOG_ADMIN_CASES,
  ...MEDIA_CASES,
  ...INVENTORY_CASES,
  ...LEADS_CASES,
  ...PUBLIC_CASES,
  ...METRICS_CASES,
  ...METRICS_PANEL_CASES,
  ...PANEL_CLOSURE_CASES,
  ...BLOG_CASES,
  ...COMMERCIAL_CASES,
  "GET /api/v1/users": {
    kind: "panel",
    expectOwnMarkers: (world) => [world.seed.a.ownerEmail],
  },
  "GET /api/v1/users/invitations": {
    kind: "panel",
    expectOwnMarkers: () => ["invitado-a@example.com"],
  },
  "POST /api/v1/users": {
    kind: "panel",
    body: { email: "nuevo-usuario-a@example.com", name: "Nuevo Usuario", role: "agent" },
    ownStatus: [201],
  },
  // D29 · reenviar invitacion: la de B responde 404 igual que una inexistente y su fila no cambia (snapshot de B).
  "POST /api/v1/users/invitations/:id/resend": {
    kind: "panel",
    params: (world) => ({
      id: { own: world.seed.a.invitationId, foreign: world.seed.b.invitationId },
    }),
    ownStatus: [200],
  },
  "PUT /api/v1/users/:id": {
    kind: "panel",
    params: userParams,
    body: { name: "Nombre editado" },
    ownStatus: [200],
  },
  "POST /api/v1/users/:id/deactivate": {
    kind: "panel",
    params: userParams,
    ownStatus: [200],
  },
};
