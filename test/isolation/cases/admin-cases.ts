import { createHash, randomUUID } from "node:crypto";
import { PublicSitePreviewDtoSchema, toPublicSiteDto } from "@smartprop/shared";
import type { IsolationWorld } from "../../../test-utils/isolation-world.js";
import { defaultSiteConfig } from "../../../src/db/seeds/data/default-site-config.js";
import type { AdminCase, PublicCase } from "../engine/cases.js";

/**
 * Casos de aislamiento del backoffice de inmobiliarias y del editor del sitio (M9-02; SEC-01, SEC-02, SEC-11, SEC-15, D20).
 * Toda ruta `/admin/**` la usa solo el superadmin (los tokens de un tenant dan 403: lo comprueba el motor). El motor
 * tambien exige que ninguna respuesta del superadmin contenga datos de usuarios (emails, nombres, hashes, tokens) y que
 * el estado de los tenants A y B solo cambie en las tablas que la ruta declara en `mayChange`. Lo que cada tenant ve del
 * otro (que B no cambia cuando se opera sobre A) se prueba ademas en `admin-tenants.int.test.ts` y `site-editor.int.test.ts`.
 */

/** Cambia columnas protegidas de `Tenant` como el backoffice (rol superadmin, solo para sembrar). */
async function setTenantAsSuperadmin(
  world: IsolationWorld,
  tenantId: string,
  sql: string,
  params: unknown[] = [],
): Promise<void> {
  await world.migrator.query("BEGIN");
  try {
    await world.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
    await world.migrator.query(sql, [tenantId, ...params]);
    await world.migrator.query("COMMIT");
  } catch (error) {
    await world.migrator.query("ROLLBACK");
    throw error;
  }
}

const idOfA = (world: IsolationWorld) => ({ id: world.seed.a.id });

/** A tiene un borrador distinto de lo publicado (publicar tiene algo que publicar). */
async function dirtyDraft(world: IsolationWorld): Promise<void> {
  await world.migrator.query(
    `UPDATE "TenantSite" SET "draftConfig" = jsonb_set("draftConfig", '{brand,name}', '"Borrador de aislamiento"'),
       "draftUpdatedAt" = now() WHERE "tenantId" = $1`,
    [world.seed.a.id],
  );
}

/** A con la version 2 vigente (hay una version anterior a la que volver) y sin cambios sin publicar. */
async function twoVersions(world: IsolationWorld): Promise<void> {
  const tenantId = world.seed.a.id;
  await world.migrator.query(
    `INSERT INTO "TenantSiteVersion" ("tenantId","version","status","config","publishedAt")
     SELECT "tenantId", 2, 'published', "publishedConfig", now() FROM "TenantSite" WHERE "tenantId" = $1
     ON CONFLICT DO NOTHING`,
    [tenantId],
  );
  await world.migrator.query(
    `UPDATE "TenantSite" SET "publishedVersion" = 2, "draftConfig" = "publishedConfig" WHERE "tenantId" = $1`,
    [tenantId],
  );
}

/** Un error de A con el estado dado (como `migrator`; el trigger de B3 solo restringe al rol superadmin). */
async function errorOfA(world: IsolationWorld, status: "open" | "resolved"): Promise<string> {
  const { rows } = await world.migrator.query<{ id: string }>(
    `INSERT INTO "ErrorLog" ("fingerprint","source","errorType","message","tenantId","status")
     VALUES ($1,'api','IsoError','Fallo de aislamiento',$2,$3) RETURNING "id"`,
    [`iso-fp-${randomUUID()}`, world.seed.a.id, status],
  );
  return rows[0]!.id;
}

/** Un envio fallido de A (sin payload sensible: la lista no lo devuelve). */
async function failedJobOfA(world: IsolationWorld): Promise<string> {
  const { rows } = await world.migrator.query<{ id: string }>(
    `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey","status","attempts","lastError")
     VALUES ($1,'email',$2,'failed',3,'SMTP caido') RETURNING "id"`,
    [world.seed.a.id, `iso-failed:${randomUUID()}`],
  );
  return rows[0]!.id;
}

const SITE_TABLES = ["TenantSite", "TenantSiteVersion", "OutboxJob"] as const;

export const ADMIN_CASES: Record<string, AdminCase> = {
  "GET /api/v1/admin/tenants": {
    kind: "admin",
    query: { pageSize: "100" },
    expectMarkers: (world) => [world.seed.a.slug, world.seed.b.slug],
  },
  "POST /api/v1/admin/tenants": {
    kind: "admin",
    body: {
      slug: "iso-nueva-inmo",
      timezone: "America/Argentina/Cordoba",
      domain: "iso-nueva.example.com",
    },
    ownStatus: [201],
    expectMarkers: () => ["pnpm onboard iso-nueva-inmo"],
  },
  "GET /api/v1/admin/tenants/:id": {
    kind: "admin",
    params: idOfA,
    expectMarkers: (world) => [world.seed.a.slug],
  },
  "PUT /api/v1/admin/tenants/:id": {
    kind: "admin",
    params: idOfA,
    body: { wave: 0 },
    mayChange: ["Tenant"],
    expectMarkers: (world) => [world.seed.a.slug],
  },
  "POST /api/v1/admin/tenants/:id/status": {
    kind: "admin",
    params: idOfA,
    body: { to: "blocked", note: "Prueba de aislamiento del cambio de estado" },
    mayChange: ["Tenant"],
    expectMarkers: () => ["admin_action"],
  },
  "PUT /api/v1/admin/tenants/:id/complimentary": {
    kind: "admin",
    // A ya paga (id del proveedor): para poder marcarlo se le saca (D45: no se bonifica una suscripcion confirmada).
    params: async (world) => {
      await world.migrator.query(
        `UPDATE "Subscription" SET "providerSubscriptionId" = NULL WHERE "tenantId" = $1`,
        [world.seed.a.id],
      );
      return { id: world.seed.a.id };
    },
    body: { reason: "Prueba de aislamiento de la bonificacion" },
    mayChange: ["Tenant"],
    expectMarkers: () => ["complimentary"],
  },
  "DELETE /api/v1/admin/tenants/:id/complimentary": {
    kind: "admin",
    params: idOfA,
    expectMarkers: () => ["complimentary"],
  },
  "GET /api/v1/admin/tenants/:id/health": {
    kind: "admin",
    params: idOfA,
    expectMarkers: () => ["level"],
  },
  "GET /api/v1/admin/tenants/:id/features": {
    kind: "admin",
    params: idOfA,
    expectMarkers: () => ["effective"],
  },
  "PUT /api/v1/admin/tenants/:id/features": {
    kind: "admin",
    params: idOfA,
    body: { features: [] },
    ownStatus: [200],
    mayChange: ["OutboxJob", "TenantFeature"],
  },
  "PUT /api/v1/admin/tenants/:id/email-sender": {
    kind: "admin",
    params: idOfA,
    body: { fromAddress: "contacto@inmo-a.example.com", fromName: "Inmobiliaria A" },
    mayChange: ["Tenant"],
    expectMarkers: () => ["domainStatus"],
  },
  "PUT /api/v1/admin/tenants/:id/email-domain-status": {
    kind: "admin",
    params: idOfA,
    body: { status: "unverified" },
    mayChange: ["Tenant"],
    expectMarkers: () => ["domainStatus"],
  },
  "GET /api/v1/admin/tenants/:id/onboarding": {
    kind: "admin",
    params: idOfA,
    expectMarkers: () => ["steps"],
  },
  "POST /api/v1/admin/tenants/:id/onboarding/retry": {
    kind: "admin",
    params: idOfA,
    body: {},
    mayChange: ["OnboardingRun"],
    expectMarkers: () => ["steps"],
  },
  "GET /api/v1/admin/tenants/:id/checklist": {
    kind: "admin",
    params: idOfA,
    expectMarkers: () => ["dns_access"],
  },
  "PUT /api/v1/admin/tenants/:id/checklist/:item": {
    kind: "admin",
    params: (world) => ({ id: world.seed.a.id, item: "email_dkim" }),
    body: { status: "done" },
    mayChange: ["OnboardingChecklistItem"],
    expectMarkers: () => ["email_dkim"],
  },
  "GET /api/v1/admin/errors": {
    kind: "admin",
    params: async (world) => {
      await errorOfA(world, "open");
      return {};
    },
    query: { pageSize: "100" },
    expectMarkers: () => ["IsoError"],
  },
  "GET /api/v1/admin/errors/:id": {
    kind: "admin",
    params: async (world) => ({ id: await errorOfA(world, "open") }),
    expectMarkers: () => ["IsoError", "lastStatusChange"],
  },
  "POST /api/v1/admin/errors/:id/resolve": {
    kind: "admin",
    target: "a",
    params: async (world) => ({ id: await errorOfA(world, "open") }),
    body: { note: "Resuelto en la prueba de aislamiento" },
    mayChange: ["ErrorLog"],
    expectMarkers: () => ["resolved"],
  },
  "POST /api/v1/admin/errors/:id/reopen": {
    kind: "admin",
    target: "a",
    params: async (world) => ({ id: await errorOfA(world, "resolved") }),
    body: { note: "Reabierto en la prueba de aislamiento" },
    mayChange: ["ErrorLog"],
    expectMarkers: () => ["open"],
  },
  "GET /api/v1/admin/outbox": {
    kind: "admin",
    params: async (world) => {
      await failedJobOfA(world);
      return {};
    },
    query: { pageSize: "100" },
    expectMarkers: () => ["SMTP caido"],
  },
  "POST /api/v1/admin/outbox/:id/retry": {
    kind: "admin",
    target: "a",
    params: async (world) => ({ id: await failedJobOfA(world) }),
    body: { note: "Reintento de la prueba de aislamiento" },
    mayChange: ["OutboxJob"],
    expectMarkers: () => ["pending"],
  },
  "GET /api/v1/admin/deployments": {
    kind: "admin",
    expectMarkers: (world) => [world.seed.a.slug, world.seed.b.slug, "abc1234"],
  },
  "GET /api/v1/admin/tenants/:id/deployment": {
    kind: "admin",
    params: idOfA,
    expectMarkers: () => ["abc1234"],
  },
  "GET /api/v1/admin/tenants/:id/site/draft": {
    kind: "admin",
    params: idOfA,
    expectMarkers: () => ["Inmobiliaria A de prueba"],
  },
  "PATCH /api/v1/admin/tenants/:id/site/draft": {
    kind: "admin",
    params: async (world) => {
      await world.migrator.query(
        `UPDATE "TenantSite" SET "draftUpdatedAt" = '2026-11-10T12:00:00Z' WHERE "tenantId" = $1`,
        [world.seed.a.id],
      );
      return idOfA(world);
    },
    // La semilla publica en 2026-11-10T12:00:00Z y `params` fija `draftUpdatedAt` a esa fecha: es la que lleva `expectedUpdatedAt`.
    body: {
      config: defaultSiteConfig({ brandName: "Borrador del caso de aislamiento" }),
      expectedUpdatedAt: "2026-11-10T12:00:00.000Z",
    },
    mayChange: ["TenantSite"],
    expectMarkers: () => ["Borrador del caso de aislamiento"],
  },
  "POST /api/v1/admin/tenants/:id/site/publish": {
    kind: "admin",
    params: async (world) => {
      await dirtyDraft(world);
      return idOfA(world);
    },
    body: {},
    mayChange: SITE_TABLES,
    expectMarkers: () => ["site:"],
  },
  "POST /api/v1/admin/tenants/:id/site/rollback/:version": {
    kind: "admin",
    params: async (world) => {
      await twoVersions(world);
      return { id: world.seed.a.id, version: "1" };
    },
    body: {},
    mayChange: SITE_TABLES,
    expectMarkers: () => ["rolled_back"],
  },
  "GET /api/v1/admin/tenants/:id/site/versions": {
    kind: "admin",
    params: idOfA,
    expectMarkers: () => ["isCurrent"],
  },
  "GET /api/v1/admin/tenants/:id/site/versions/:version": {
    kind: "admin",
    params: (world) => ({ id: world.seed.a.id, version: "1" }),
    expectMarkers: () => ["Inmobiliaria A de prueba"],
  },
  "POST /api/v1/admin/tenants/:id/site/preview": {
    kind: "admin",
    params: async (world) => {
      await setTenantAsSuperadmin(
        world,
        world.seed.a.id,
        `UPDATE "Tenant" SET "siteUrl" = 'https://inmo-a-site.example.com' WHERE "id" = $1`,
      );
      return idOfA(world);
    },
    body: {},
    expectMarkers: () => ["expiresAt"],
  },
};

/**
 * `POST /public/site/preview`: el sitio canjea el token de la vista previa. SEC-02 lo prueba el motor (sin firma, firma de A
 * declarando B, clave inventada, firma vencida: 401). La llamada de control va firmada pero con un cuerpo que no es un token
 * (422, o sea PASO la firma); que un token de A no sirve en el sitio de B, que no se canjea dos veces y que vence se prueba
 * en `site-editor.int.test.ts`.
 */
export const ADMIN_PUBLIC_CASES: Record<string, PublicCase> = {
  "POST /api/v1/public/site/preview": {
    kind: "public",
    body: { token: "no-es-un-token" },
    ownStatus: [422],
  },
};

/** Ids de sesion fijos de A y de B (43 caracteres base64url: el formato del contrato). */
const SESSION_A = "A".repeat(43);
const SESSION_B = "B".repeat(43);

/** Siembra (como `migrator`, idempotente) una sesion de vista previa por tenant con un borrador reconocible. */
async function seedPreviewSessions(world: IsolationWorld): Promise<void> {
  for (const [key, id] of [
    ["a", SESSION_A],
    ["b", SESSION_B],
  ] as const) {
    const draft = PublicSitePreviewDtoSchema.parse({
      ...toPublicSiteDto(defaultSiteConfig({ brandName: `Marca de sesion ${key.toUpperCase()}` }), {
        version: 2,
        canonicalHost: `inmo-${key}.example.com`,
        features: [],
      }),
      preview: true,
    });
    await world.migrator.query(
      `INSERT INTO "SitePreviewSession" ("tenantId","sessionHash","draft","expiresAt")
       VALUES ($1,$2,$3::jsonb, now() + interval '30 days') ON CONFLICT DO NOTHING`,
      [world.seed[key].id, createHash("sha256").update(id).digest("hex"), JSON.stringify(draft)],
    );
  }
}

/**
 * `GET /public/site/preview/:sessionId`: el motor pide la sesion de B con la firma de A y exige el MISMO 404 que un id
 * inexistente, sin nada de B en la respuesta; y SEC-02 (sin firma, firma de A declarando B, clave inventada, firma vencida).
 */
ADMIN_PUBLIC_CASES["GET /api/v1/public/site/preview/:sessionId"] = {
  kind: "public",
  prepare: seedPreviewSessions,
  params: () => ({ sessionId: { own: SESSION_A, foreign: SESSION_B } }),
  ownStatus: [200],
  expectOwnMarkers: () => ["Marca de sesion A"],
  forbidMarkers: () => ["Marca de sesion B", SESSION_B],
};

/**
 * `DELETE /public/site/preview/:sessionId` ("Salir" de la vista previa): con la firma de A, la sesion de B responde el MISMO
 * 404 que un id inexistente y NO se borra (el motor compara la foto de B); la sesion propia se revoca (204). SEC-02 como el GET.
 */
ADMIN_PUBLIC_CASES["DELETE /api/v1/public/site/preview/:sessionId"] = {
  kind: "public",
  prepare: seedPreviewSessions,
  params: () => ({ sessionId: { own: SESSION_A, foreign: SESSION_B } }),
  ownStatus: [204],
  forbidMarkers: () => ["Marca de sesion B", SESSION_B],
};
