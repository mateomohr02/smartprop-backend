import { randomBytes, randomUUID } from "node:crypto";
import {
  ApiErrorResponseSchema,
  CatalogReviewListDtoSchema,
  CatalogReviewResultDtoSchema,
  LocationSearchResultDtoSchema,
  MergeCatalogItemsResponseSchema,
  apiSuccessSchema,
} from "@smartprop/shared";
import type { Client } from "pg";
import { pino } from "pino";
import request from "supertest";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../../src/app.js";
import { createCatalogAdminRepository } from "../../src/db/repositories/catalog-admin.repository.js";
import {
  CatalogReferenceError,
  createCatalogReferenceRegistry,
} from "../../src/modules/catalog/catalog-references.js";
import { withSuperadminContext, withTenantContext } from "../../src/shared/tenancy/index.js";
import { createRouteRegistry, listRoutes } from "../../src/shared/http/route-registry.js";
import {
  cookieHeader,
  loginBody,
  PANEL_ORIGIN,
  parseSetCookies,
  startAuthHarness,
  TEST_BCRYPT_COST,
  type AuthHarness,
  type Credentials,
} from "../../test-utils/auth-harness.js";
import { inContext } from "../../test-utils/db-context.js";
import { seedGeo } from "../../test-utils/seed-geo.js";

const ListEnvelope = apiSuccessSchema(CatalogReviewListDtoSchema);
const ResultEnvelope = apiSuccessSchema(CatalogReviewResultDtoSchema);
const MergeEnvelope = apiSuccessSchema(MergeCatalogItemsResponseSchema);
const SearchEnvelope = apiSuccessSchema(z.array(LocationSearchResultDtoSchema));

const REVIEWS = "/api/v1/admin/catalog/reviews";
const action = (id: string, name: "approve" | "correct" | "merge") =>
  `/api/v1/admin/catalog/${id}/${name}`;

/**
 * Backoffice de catalogo (M2-05): bandeja, aprobar, corregir y fusionar barrios pendientes (D9 ampliada,
 * D20, L13, FUN-08). Postgres real con RLS (rol `app`), dos tenants + superadmin con sesion 2FA real y un
 * tercer tenant (C) para comprobar lo que ve un tenant ajeno. Las referencias a barrios (todavia no hay
 * ninguna tabla real: llegan con M3) se prueban con tablas creadas aca y registradas en el registro.
 */
describe("modulo catalog · backoffice: reviews, approve, correct y merge (D9, D20, L13, FUN-08)", () => {
  let h: AuthHarness;
  let app: ReturnType<typeof createApp>;
  let appClient: Client;
  const registry = createRouteRegistry();
  let root: string;
  let localityA: string;
  let localityB: string;

  beforeAll(async () => {
    const salt = randomBytes(24).toString("hex");
    h = await startAuthHarness({ rateLimitSalt: salt });
    await seedGeo(h.pg);
    appClient = await h.pg.connect("app");

    // Tablas de PRUEBA que referencian barrios (simulan Property.neighborhoodId de M3): el registro de
    // produccion arranca vacio. Sin RLS: aca se prueba el registro, no las politicas de M3.
    for (const table of ["TestPropertyRef", "TestSearchRef", "TestFailRef"]) {
      await h.migrator.query(`
        CREATE TABLE "${table}" (
          "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          "tenantId" uuid,
          "neighborhoodId" uuid REFERENCES "Neighborhood" ("id")
        );
        GRANT SELECT, INSERT, UPDATE, DELETE ON "${table}" TO app;
      `);
    }
    // Una referencia cuya reasignacion falla (simula un error de M3): prueba el rollback de la fusion.
    await h.migrator.query(`
      CREATE FUNCTION test_fail_ref() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN RAISE EXCEPTION 'falla simulada de la reasignacion'; END $$;
      CREATE TRIGGER test_fail_ref BEFORE UPDATE ON "TestFailRef"
        FOR EACH ROW EXECUTE FUNCTION test_fail_ref();
    `);
    const references = createCatalogReferenceRegistry();
    references.register({ table: "TestPropertyRef", column: "neighborhoodId" });
    references.register({ table: "TestSearchRef", column: "neighborhoodId" });
    references.register({ table: "TestFailRef", column: "neighborhoodId" });

    app = createApp({
      env: { NODE_ENV: "test", CORS_ORIGINS: [PANEL_ORIGIN] },
      logger: pino({ level: "silent" }),
      clock: h.clock,
      registry,
      rateLimiter: h.limiter,
      security: {
        sequelize: h.sequelize,
        jwt: h.jwt,
        challenge: h.challenge,
        cipher: h.cipher,
        rateLimitSalt: salt,
        auth: {
          bcryptCost: TEST_BCRYPT_COST,
          forgotMinDurationMs: 0,
          allowedOrigins: [PANEL_ORIGIN],
        },
        catalogReferences: references,
      },
    });
  }, 180_000);

  beforeEach(async () => {
    root = await signInRoot();
    localityA = await localityId("Concepción del Uruguay");
    localityB = await localityId("Paraná", "Entre Ríos");
  });
  afterEach(async () => {
    await h.reset();
  });
  afterAll(async () => {
    await appClient?.end();
    await h?.close();
  });

  /* ---- helpers ------------------------------------------------------------------------------ */

  const q = async (sql: string, params: unknown[] = []) =>
    (await h.migrator.query(sql, params)).rows as Record<string, unknown>[];

  async function signInRoot(): Promise<string> {
    const first = await request(app).post("/api/v1/auth/login").send(loginBody(h.passwords.root));
    const challenge = parseSetCookies(first).sp_2fa!.value;
    const res = await request(app)
      .post("/api/v1/auth/login/2fa")
      .set("Cookie", cookieHeader({ challenge }))
      .send({ code: h.totp() });
    expect(res.status).toBe(200);
    return parseSetCookies(res).sp_access!.value;
  }
  async function signIn(credential: Credentials): Promise<string> {
    const res = await request(app).post("/api/v1/auth/login").send(loginBody(credential));
    expect(res.status).toBe(200);
    return parseSetCookies(res).sp_access!.value;
  }
  const as = (token: string) => ({ Authorization: `Bearer ${token}` });
  const admin = {
    list: (query: Record<string, string> = {}, token = root) =>
      request(app).get(REVIEWS).query(query).set(as(token)),
    approve: (id: string, body: object | undefined = {}, token = root) => {
      const req = request(app).post(action(id, "approve")).set(as(token));
      return body === undefined ? req : req.send(body);
    },
    correct: (id: string, body: object, token = root) =>
      request(app).post(action(id, "correct")).set(as(token)).send(body),
    merge: (id: string, body: object, token = root) =>
      request(app).post(action(id, "merge")).set(as(token)).send(body),
  };

  async function localityId(name: string, province?: string): Promise<string> {
    const rows = await q(
      `SELECT l."id" FROM "Locality" l JOIN "Department" d ON d."id" = l."departmentId"
       JOIN "Province" p ON p."id" = d."provinceId"
       WHERE l."name" = $1 AND ($2::text IS NULL OR p."name" = $2) ORDER BY l."externalId" LIMIT 1`,
      [name, province ?? null],
    );
    expect(rows, `localidad ${name} en el snapshot`).toHaveLength(1);
    return rows[0]!.id as string;
  }

  /** Inserta un barrio como `migrator` (ignora RLS): solo para sembrar. */
  async function seedNeighborhood(input: {
    localityId: string;
    name: string;
    slug: string;
    status?: "approved" | "pending_review";
    tenant?: "a" | "b" | "c";
    aliasOfId?: string;
    createdAt?: string;
  }): Promise<string> {
    const status = input.status ?? "pending_review";
    const tenantId =
      status === "approved" ? null : input.tenant === "b" ? h.seed.b.id : h.seed.a.id;
    return (
      await q(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId","aliasOfId","createdAt")
         VALUES ($1,$2,$3,$4,$5,$6,COALESCE($7::timestamptz, now())) RETURNING "id"`,
        [
          input.localityId,
          input.slug,
          input.name,
          status,
          tenantId,
          input.aliasOfId ?? null,
          input.createdAt ?? null,
        ],
      )
    )[0]!.id as string;
  }
  const row = async (id: string) =>
    (await q(`SELECT * FROM "Neighborhood" WHERE "id" = $1`, [id]))[0]!;
  const auditOf = (id: string) =>
    q(
      `SELECT * FROM "AuditLog" WHERE "entityId" = $1 AND "action" LIKE 'catalog.%' ORDER BY "createdAt"`,
      [id],
    );
  const errorCode = (res: request.Response): unknown => ApiErrorResponseSchema.parse(res.body).code;

  /** Tercer tenant (C): sin sesion, solo para leer con el rol `app` bajo su contexto. */
  async function createTenantC(): Promise<string> {
    return (
      await q(
        `INSERT INTO "Tenant" ("slug","timezone","status","siteApiKeyEnc")
         VALUES ('inmo-c','America/Argentina/Cordoba','active','enc:site-key-c') RETURNING "id"`,
      )
    )[0]!.id as string;
  }
  /** Lo que lee el tenant dado (rol `app`, `app.tenant_id` fijado) de un barrio. */
  const readAs = (tenantId: string, id: string) =>
    inContext(
      appClient,
      { tenantId },
      async (c) =>
        (
          await c.query(
            `SELECT "id","reviewStatus","createdByTenantId","aliasOfId" FROM "Neighborhood" WHERE "id" = $1`,
            [id],
          )
        ).rows as {
          id: string;
          reviewStatus: string;
          createdByTenantId: string | null;
          aliasOfId: string | null;
        }[],
    );

  it("las cuatro rutas estan en listRoutes(): superficie admin, solo superadmin, sin suscripcion", () => {
    const routes = listRoutes(registry).filter((route) =>
      route.path.startsWith("/api/v1/admin/catalog/"),
    );
    expect(routes.map((route) => `${route.method.toUpperCase()} ${route.path}`).sort()).toEqual(
      [
        "GET /api/v1/admin/catalog/reviews",
        "POST /api/v1/admin/catalog/:id/approve",
        "POST /api/v1/admin/catalog/:id/correct",
        "POST /api/v1/admin/catalog/:id/merge",
      ].sort(),
    );
    for (const route of routes) {
      expect(route).toMatchObject({
        surface: "admin",
        roles: ["superadmin"],
        subscription: "none",
      });
    }
  });

  /* ---- GET /admin/catalog/reviews ----------------------------------------------------------- */

  describe("GET /admin/catalog/reviews (bandeja)", () => {
    it("lista los pendientes de TODOS los tenants, del mas viejo al mas nuevo, con solo el slug del creador y la localidad con su path", async () => {
      const second = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Beta Uno",
        slug: "barrio-beta-uno",
        tenant: "b",
        createdAt: "2026-11-02T10:00:00Z",
      });
      const first = await seedNeighborhood({
        localityId: localityB,
        name: "Barrio Alfa Uno",
        slug: "barrio-alfa-uno",
        tenant: "a",
        createdAt: "2026-11-01T10:00:00Z",
      });
      await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Aprobado",
        slug: "barrio-aprobado",
        status: "approved",
      });

      const res = await admin.list();
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("private, no-store");
      const data = ListEnvelope.parse(res.body).data!;
      expect(data.items.map((item) => item.neighborhood.id)).toEqual([first, second]);
      expect(data.total).toBe(2);
      expect(data.page).toBe(1);

      const [alfa, beta] = data.items;
      expect(alfa!.createdByTenant).toEqual({ slug: h.seed.a.slug });
      expect(beta!.createdByTenant).toEqual({ slug: h.seed.b.slug });
      expect(alfa!.neighborhood).toMatchObject({
        name: "Barrio Alfa Uno",
        slug: "barrio-alfa-uno",
        reviewStatus: "pending_review",
        aliasOfId: null,
        locality: { id: localityB, name: "Paraná" },
      });
      expect(alfa!.path[0]).toBe("Paraná");
      expect(alfa!.path.at(-1)).toBe("Argentina");
      expect(alfa!.path).toHaveLength(4);
      expect(alfa!.createdAt).toBe("2026-11-01T10:00:00.000Z");
    });

    it("no devuelve ningun dato del tenant mas alla del slug: ni ids, ni emails, ni nombres de usuarios, ni createdByTenantId", async () => {
      await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Alfa Dos",
        slug: "barrio-alfa-dos",
        tenant: "a",
      });
      await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Beta Dos",
        slug: "barrio-beta-dos",
        tenant: "b",
      });
      const text = (await admin.list()).text;
      for (const key of ["a", "b"] as const) {
        const t = h.seed[key];
        for (const secret of [
          t.id,
          t.ownerId,
          t.ownerEmail,
          t.agentEmail,
          `Usuario owner ${key}`,
          "createdByTenantId",
          "tenantId",
        ]) {
          expect(text, `la bandeja no debe contener ${secret}`).not.toContain(secret);
        }
      }
      expect(text).toContain(h.seed.a.slug);
    });

    it("muestra los parecidos de la misma localidad: aprobados y pendientes de OTROS tenants (solo id y nombre, sin su creador); excluye a si mismo y otras localidades", async () => {
      const pendingA = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Jardín del Sol",
        slug: "barrio-jardin-del-sol",
        tenant: "a",
        createdAt: "2026-11-01T10:00:00Z",
      });
      const pendingB = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Jardin del Sol",
        slug: "barrio-jardin-del-sol",
        tenant: "b",
        createdAt: "2026-11-02T10:00:00Z",
      });
      const approved = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Jardin del Sol Norte",
        slug: "barrio-jardin-del-sol-norte",
        status: "approved",
      });
      await seedNeighborhood({
        localityId: localityB,
        name: "Barrio Jardin del Sol",
        slug: "barrio-jardin-del-sol",
        status: "approved",
      });
      await seedNeighborhood({
        localityId: localityA,
        name: "Villa Totalmente Distinta",
        slug: "villa-totalmente-distinta",
        status: "approved",
      });

      const res = await admin.list();
      const data = ListEnvelope.parse(res.body).data!;
      const forA = data.items.find((item) => item.neighborhood.id === pendingA)!;
      const similarIds = forA.similar.map((s) => s.id);
      expect(similarIds).toContain(pendingB);
      expect(similarIds).toContain(approved);
      expect(similarIds).not.toContain(pendingA);
      expect(forA.similar).toHaveLength(2);
      expect(forA.similar.find((s) => s.id === pendingB)).toMatchObject({
        kind: "neighborhood",
        reviewStatus: "pending_review",
        name: "Barrio Jardin del Sol",
        similarity: 1,
      });
      // Del pendiente ajeno: solo los campos del DTO de busqueda; el creador no aparece en ninguna parte.
      const rawSimilar = (
        res.body as { data: { items: { neighborhood: { id: string }; similar: object[] }[] } }
      ).data.items.find((item) => item.neighborhood.id === pendingA)!.similar;
      for (const s of rawSimilar) {
        expect(Object.keys(s).sort()).toEqual(
          ["id", "kind", "name", "path", "reviewStatus", "similarity"].sort(),
        );
      }
      expect(JSON.stringify(rawSimilar)).not.toContain(h.seed.b.slug);
      expect(JSON.stringify(rawSimilar)).not.toContain(h.seed.b.id);
    });

    it("un parecido que coincide por un alias se informa con matchedAlias apuntando a su destino", async () => {
      const target = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Cañada Honda",
        slug: "barrio-canada-honda",
        status: "approved",
      });
      await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Canadita Vieja",
        slug: "barrio-canadita-vieja",
        status: "approved",
        aliasOfId: target,
      });
      const pending = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Canadita Vieja Sur",
        slug: "barrio-canadita-vieja-sur",
        tenant: "a",
      });
      const data = ListEnvelope.parse((await admin.list()).body).data!;
      const item = data.items.find((i) => i.neighborhood.id === pending)!;
      expect(item.similar.find((s) => s.id === target)?.matchedAlias).toBe("Barrio Canadita Vieja");
    });

    it("pagina: pageSize/page, total global y el mismo orden; una pagina mas alla de la ultima viene vacia", async () => {
      const ids: string[] = [];
      for (let i = 1; i <= 5; i += 1) {
        ids.push(
          await seedNeighborhood({
            localityId: localityA,
            name: `Barrio Paginado ${"ABCDE"[i - 1]}`,
            slug: `barrio-paginado-${i}`,
            tenant: i % 2 ? "a" : "b",
            createdAt: `2026-11-0${i}T10:00:00Z`,
          }),
        );
      }
      const page1 = ListEnvelope.parse((await admin.list({ pageSize: "2", page: "1" })).body).data!;
      const page2 = ListEnvelope.parse((await admin.list({ pageSize: "2", page: "2" })).body).data!;
      const page3 = ListEnvelope.parse((await admin.list({ pageSize: "2", page: "3" })).body).data!;
      const page4 = ListEnvelope.parse((await admin.list({ pageSize: "2", page: "4" })).body).data!;
      expect(page1.items.map((i) => i.neighborhood.id)).toEqual(ids.slice(0, 2));
      expect(page2.items.map((i) => i.neighborhood.id)).toEqual(ids.slice(2, 4));
      expect(page3.items.map((i) => i.neighborhood.id)).toEqual(ids.slice(4));
      expect([page1.total, page2.total, page3.total, page4.total]).toEqual([5, 5, 5, 5]);
      expect(page4.items).toEqual([]);
      expect(page2).toMatchObject({ page: 2, pageSize: 2 });
    });

    it("el total del filtro por defecto es el conteo global de pendientes; `status=approved` no lista nada (los aprobados no guardan creador)", async () => {
      await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Contado Uno",
        slug: "barrio-contado-uno",
        tenant: "a",
      });
      await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Contado Dos",
        slug: "barrio-contado-dos",
        tenant: "b",
      });
      await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Contado Tres",
        slug: "barrio-contado-tres",
        status: "approved",
      });
      expect(ListEnvelope.parse((await admin.list()).body).data!.total).toBe(2);
      const approved = ListEnvelope.parse((await admin.list({ status: "approved" })).body).data!;
      expect(approved).toMatchObject({ items: [], total: 0 });
    });

    it("rechaza parametros invalidos con 422 (status desconocido, pageSize fuera de rango, page 0)", async () => {
      const invalid: Record<string, string>[] = [
        { status: "otro" },
        { pageSize: "1000" },
        { page: "0" },
      ];
      for (const query of invalid) {
        const res = await admin.list(query);
        expect(res.status, JSON.stringify(query)).toBe(422);
        expect(errorCode(res)).toBe("VALIDATION_ERROR");
      }
    });

    it("sin token 401; token invalido 401; owner y agent de un tenant 403 (nunca ven la bandeja)", async () => {
      expect((await request(app).get(REVIEWS)).status).toBe(401);
      expect((await request(app).get(REVIEWS).set(as("aaaa.bbbb.cccc"))).status).toBe(401);
      for (const credential of [h.passwords.ownerA, h.passwords.agentA, h.passwords.ownerB]) {
        const token = await signIn(credential);
        const res = await admin.list({}, token);
        expect(res.status).toBe(403);
        expect(errorCode(res)).toBe("FORBIDDEN");
      }
    });

    it("el token del superadmin sirve en /admin pero no en el panel (audiencia): aud equivocada responde 403", async () => {
      const res = await request(app)
        .get("/api/v1/catalog/locations")
        .query({ q: "cordoba" })
        .set(as(root));
      expect(res.status).toBe(403);
    });
  });

  /* ---- POST /admin/catalog/:id/approve ------------------------------------------------------ */

  describe("POST /admin/catalog/:id/approve", () => {
    it("aprueba: pasa a approved, createdByTenantId = NULL, conserva el slug libre y deja auditoria sin datos personales", async () => {
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Aprobable",
        slug: "barrio-aprobable",
        tenant: "a",
      });
      const res = await admin.approve(id);
      expect(res.status).toBe(200);
      const { neighborhood } = ResultEnvelope.parse(res.body).data!;
      expect(neighborhood).toMatchObject({
        id,
        slug: "barrio-aprobable",
        reviewStatus: "approved",
        aliasOfId: null,
      });
      expect(res.text).not.toContain(h.seed.a.id);

      const db = await row(id);
      expect(db.reviewStatus).toBe("approved");
      expect(db.createdByTenantId).toBeNull();
      expect(db.slug).toBe("barrio-aprobable");

      const audit = await auditOf(id);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        action: "catalog.neighborhood.approve",
        entity: "Neighborhood",
        tenantId: null,
        userId: h.seed.superadminId,
      });
      expect(audit[0]!.before).toMatchObject({
        reviewStatus: "pending_review",
        createdByTenantId: h.seed.a.id,
      });
      expect(audit[0]!.after).toMatchObject({ reviewStatus: "approved" });
      expect(JSON.stringify(audit[0])).not.toMatch(/@/);
    });

    it("acepta un POST sin cuerpo y con una nota; una nota demasiado larga es 422", async () => {
      const a = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Sin Cuerpo",
        slug: "barrio-sin-cuerpo",
        tenant: "a",
      });
      const b = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Con Nota",
        slug: "barrio-con-nota",
        tenant: "a",
      });
      const c = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Nota Larga",
        slug: "barrio-nota-larga",
        tenant: "a",
      });
      expect((await admin.approve(a, undefined)).status).toBe(200);
      expect((await admin.approve(b, { note: "Revisado en el mapa" })).status).toBe(200);
      const long = await admin.approve(c, { note: "x".repeat(501) });
      expect(long.status).toBe(422);
      expect((await row(c)).reviewStatus).toBe("pending_review");
    });

    it("un tercer tenant (C) no ve el pendiente; despues de aprobar lo ve como aprobado y NO ve quien lo creo; el creador lo sigue viendo", async () => {
      const tenantC = await createTenantC();
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Visible",
        slug: "barrio-visible",
        tenant: "a",
      });
      expect(await readAs(tenantC, id)).toEqual([]);
      expect(await readAs(h.seed.b.id, id)).toEqual([]);
      expect(await readAs(h.seed.a.id, id)).toHaveLength(1);

      expect((await admin.approve(id)).status).toBe(200);
      const seenByC = await readAs(tenantC, id);
      expect(seenByC).toEqual([
        { id, reviewStatus: "approved", createdByTenantId: null, aliasOfId: null },
      ]);
      expect((await readAs(h.seed.b.id, id))[0]).toMatchObject({
        reviewStatus: "approved",
        createdByTenantId: null,
      });
      expect((await readAs(h.seed.a.id, id))[0]).toMatchObject({
        reviewStatus: "approved",
        createdByTenantId: null,
      });

      // El creador ahora lo encuentra como aprobado por la API de busqueda del panel.
      const search = await request(app)
        .get("/api/v1/catalog/locations")
        .query({ q: "Barrio Visible", kind: "neighborhood" })
        .set(as(await signIn(h.passwords.ownerA)));
      const found = SearchEnvelope.parse(search.body).data!.find((r) => r.id === id);
      expect(found?.reviewStatus).toBe("approved");
    });

    it("reasigna el slug con sufijo numerico si choca con un aprobado de la localidad (respeta los unicos parciales)", async () => {
      await seedNeighborhood({
        localityId: localityA,
        name: "Otro Nombre Uno",
        slug: "barrio-x",
        status: "approved",
      });
      await seedNeighborhood({
        localityId: localityA,
        name: "Otro Nombre Dos",
        slug: "barrio-x-2",
        status: "approved",
      });
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio X",
        slug: "barrio-x",
        tenant: "a",
      });
      const res = await admin.approve(id);
      expect(res.status).toBe(200);
      expect(ResultEnvelope.parse(res.body).data!.neighborhood.slug).toBe("barrio-x-3");
      expect((await row(id)).slug).toBe("barrio-x-3");
    });

    it("el mismo slug en OTRA localidad no choca", async () => {
      await seedNeighborhood({
        localityId: localityB,
        name: "Otro Nombre",
        slug: "barrio-y",
        status: "approved",
      });
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Y",
        slug: "barrio-y",
        tenant: "a",
      });
      expect(ResultEnvelope.parse((await admin.approve(id)).body).data!.neighborhood.slug).toBe(
        "barrio-y",
      );
    });

    it("es idempotente: aprobar de nuevo, aprobar un aprobado del seed o un alias responde 409 ALREADY_REVIEWED", async () => {
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Doble",
        slug: "barrio-doble",
        tenant: "a",
      });
      expect((await admin.approve(id)).status).toBe(200);
      const again = await admin.approve(id);
      expect(again.status).toBe(409);
      expect(errorCode(again)).toBe("ALREADY_REVIEWED");

      const seeded = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Del Seed",
        slug: "barrio-del-seed",
        status: "approved",
      });
      expect(errorCode(await admin.approve(seeded))).toBe("ALREADY_REVIEWED");
      const alias = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Alias Viejo",
        slug: "barrio-alias-viejo",
        status: "approved",
        aliasOfId: seeded,
      });
      const res = await admin.approve(alias);
      expect(res.status).toBe(409);
      expect(errorCode(res)).toBe("ALREADY_REVIEWED");
      expect(await auditOf(id)).toHaveLength(1);
    });

    it("dos aprobaciones simultaneas: una gana (200) y la otra recibe 409 ALREADY_REVIEWED, sin auditoria doble", async () => {
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Carrera",
        slug: "barrio-carrera",
        tenant: "a",
      });
      const [r1, r2] = await Promise.all([admin.approve(id), admin.approve(id)]);
      expect([r1.status, r2.status].sort()).toEqual([200, 409]);
      expect(await auditOf(id)).toHaveLength(1);
    });

    it("si ya hay un aprobado con ese nombre (sin importar acentos ni mayusculas): 409 MERGE_CONFLICT sugiriendo fusionar; el pendiente no cambia", async () => {
      await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Último",
        slug: "barrio-ultimo",
        status: "approved",
      });
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "BARRIO ULTIMO",
        slug: "barrio-ultimo-2",
        tenant: "a",
      });
      const res = await admin.approve(id);
      expect(res.status).toBe(409);
      expect(errorCode(res)).toBe("MERGE_CONFLICT");
      expect(ApiErrorResponseSchema.parse(res.body).message).toMatch(/fusione/i);
      const db = await row(id);
      expect(db.reviewStatus).toBe("pending_review");
      expect(db.createdByTenantId).toBe(h.seed.a.id);
      expect(await auditOf(id)).toHaveLength(0);
    });

    it("id inexistente o que no es UUID: 404; sin token 401; owner de un tenant 403 y el pendiente no cambia", async () => {
      expect((await admin.approve(randomUUID())).status).toBe(404);
      expect((await admin.approve("no-es-un-uuid")).status).toBe(404);
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Protegido",
        slug: "barrio-protegido",
        tenant: "a",
      });
      expect((await request(app).post(action(id, "approve")).send({})).status).toBe(401);
      const owner = await signIn(h.passwords.ownerA);
      expect((await admin.approve(id, {}, owner)).status).toBe(403);
      expect((await row(id)).reviewStatus).toBe("pending_review");
    });
  });

  /* ---- POST /admin/catalog/:id/correct ------------------------------------------------------ */

  describe("POST /admin/catalog/:id/correct", () => {
    it("corrige el nombre: recalcula nameNorm y slug, sigue pending_review con el mismo creador y deja auditoria", async () => {
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Mal Escrito",
        slug: "barrio-mal-escrito",
        tenant: "a",
      });
      const res = await admin.correct(id, { name: "Barrio Bien Escrito Ñandú" });
      expect(res.status).toBe(200);
      const { neighborhood } = ResultEnvelope.parse(res.body).data!;
      expect(neighborhood).toMatchObject({
        id,
        name: "Barrio Bien Escrito Ñandú",
        slug: "barrio-bien-escrito-nandu",
        reviewStatus: "pending_review",
      });
      const db = await row(id);
      expect(db.nameNorm).toBe("barrio bien escrito nandu");
      expect(db.reviewStatus).toBe("pending_review");
      expect(db.createdByTenantId).toBe(h.seed.a.id);
      const audit = await auditOf(id);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ action: "catalog.neighborhood.correct", tenantId: null });
      expect(audit[0]!.before).toMatchObject({ name: "Barrio Mal Escrito" });
      expect(audit[0]!.after).toMatchObject({ name: "Barrio Bien Escrito Ñandú" });

      // El creador ve ahora el nombre corregido (y sigue pendiente); otro tenant no lo ve.
      const search = await request(app)
        .get("/api/v1/catalog/locations")
        .query({ q: "Bien Escrito Nandu", kind: "neighborhood" })
        .set(as(await signIn(h.passwords.ownerA)));
      expect(SearchEnvelope.parse(search.body).data!.find((r) => r.id === id)).toMatchObject({
        name: "Barrio Bien Escrito Ñandú",
        reviewStatus: "pending_review",
      });
      expect(await readAs(h.seed.b.id, id)).toEqual([]);
    });

    it("corregir NO aprueba: el barrio sigue en la bandeja", async () => {
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Por Corregir",
        slug: "barrio-por-corregir",
        tenant: "b",
      });
      await admin.correct(id, { name: "Barrio Corregido" });
      const data = ListEnvelope.parse((await admin.list()).body).data!;
      expect(data.items.map((item) => item.neighborhood.id)).toContain(id);
    });

    it("si el nombre nuevo choca con un aprobado de la localidad (acentos y mayusculas no cuentan): 409 MERGE_CONFLICT y no cambia nada", async () => {
      await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Único",
        slug: "barrio-unico",
        status: "approved",
      });
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Casi Unico",
        slug: "barrio-casi-unico",
        tenant: "a",
      });
      const res = await admin.correct(id, { name: "BARRIO UNICO" });
      expect(res.status).toBe(409);
      expect(errorCode(res)).toBe("MERGE_CONFLICT");
      expect(ApiErrorResponseSchema.parse(res.body).message).toMatch(/fusione/i);
      expect((await row(id)).name).toBe("Barrio Casi Unico");
      expect(await auditOf(id)).toHaveLength(0);
    });

    it("el mismo nombre en OTRA localidad, o en un pendiente de otro tenant, no choca", async () => {
      await seedNeighborhood({
        localityId: localityB,
        name: "Barrio Repetido",
        slug: "barrio-repetido",
        status: "approved",
      });
      await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Repetido",
        slug: "barrio-repetido",
        tenant: "b",
      });
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Casi Repetido",
        slug: "barrio-casi-repetido",
        tenant: "a",
      });
      expect((await admin.correct(id, { name: "Barrio Repetido" })).status).toBe(200);
    });

    it("si el mismo tenant ya tiene otro pendiente con ese nombre: 409 CONFLICT", async () => {
      await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Propio",
        slug: "barrio-propio",
        tenant: "a",
      });
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Propio Casi",
        slug: "barrio-propio-casi",
        tenant: "a",
      });
      const res = await admin.correct(id, { name: "barrio propio" });
      expect(res.status).toBe(409);
      expect(errorCode(res)).toBe("CONFLICT");
    });

    it("reasigna el slug ante un choque con un aprobado o con otro pendiente del mismo creador", async () => {
      await seedNeighborhood({
        localityId: localityA,
        name: "Otro",
        slug: "barrio-slug",
        status: "approved",
      });
      await seedNeighborhood({
        localityId: localityA,
        name: "Otro Propio",
        slug: "barrio-slug-2",
        tenant: "a",
      });
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Slug Origen",
        slug: "barrio-slug-origen",
        tenant: "a",
      });
      const res = await admin.correct(id, { name: "Barrio Slug" });
      expect(ResultEnvelope.parse(res.body).data!.neighborhood.slug).toBe("barrio-slug-3");
    });

    it("el mismo nombre es un no-op (200, sin auditoria); un barrio ya aprobado o un alias responde 409 ALREADY_REVIEWED", async () => {
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Igual",
        slug: "barrio-igual",
        tenant: "a",
      });
      expect((await admin.correct(id, { name: "Barrio Igual" })).status).toBe(200);
      expect(await auditOf(id)).toHaveLength(0);

      const approved = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Cerrado",
        slug: "barrio-cerrado",
        status: "approved",
      });
      expect(errorCode(await admin.correct(approved, { name: "Barrio Reabierto" }))).toBe(
        "ALREADY_REVIEWED",
      );
      const alias = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Cerrado Viejo",
        slug: "barrio-cerrado-viejo",
        status: "approved",
        aliasOfId: approved,
      });
      expect(errorCode(await admin.correct(alias, { name: "Barrio Reabierto Dos" }))).toBe(
        "ALREADY_REVIEWED",
      );
    });

    it("valida el cuerpo con el schema compartido (422) y responde 404 / 401 / 403 segun corresponda", async () => {
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Validado",
        slug: "barrio-validado",
        tenant: "a",
      });
      expect((await admin.correct(id, { name: "" })).status).toBe(422);
      expect((await admin.correct(id, { name: "x" })).status).toBe(422);
      expect((await admin.correct(id, {})).status).toBe(422);
      expect((await admin.correct(randomUUID(), { name: "Barrio Fantasma" })).status).toBe(404);
      expect(
        (await request(app).post(action(id, "correct")).send({ name: "Barrio Nuevo" })).status,
      ).toBe(401);
      const owner = await signIn(h.passwords.ownerA);
      expect((await admin.correct(id, { name: "Barrio Nuevo" }, owner)).status).toBe(403);
      expect((await row(id)).name).toBe("Barrio Validado");
    });
  });

  /* ---- POST /admin/catalog/:id/merge -------------------------------------------------------- */

  describe("POST /admin/catalog/:id/merge", () => {
    /** Origen pendiente de A y destino aprobado en la misma localidad. */
    async function pair(sourceName = "Barrio Duplicado", targetName = "Barrio Original") {
      const target = await seedNeighborhood({
        localityId: localityA,
        name: targetName,
        slug: "barrio-original",
        status: "approved",
      });
      const source = await seedNeighborhood({
        localityId: localityA,
        name: sourceName,
        slug: "barrio-duplicado",
        tenant: "a",
      });
      return { source, target };
    }

    it("el origen queda como alias aprobado del destino (createdByTenantId NULL), con auditoria; el destino no cambia", async () => {
      const { source, target } = await pair();
      const targetBefore = await row(target);
      const res = await admin.merge(source, { targetId: target });
      expect(res.status).toBe(200);
      expect(MergeEnvelope.parse(res.body).data).toEqual({
        targetId: target,
        aliasId: source,
        reassigned: { TestPropertyRef: 0, TestSearchRef: 0, TestFailRef: 0 },
      });
      expect(res.text).not.toContain(h.seed.a.id);

      const alias = await row(source);
      expect(alias).toMatchObject({
        aliasOfId: target,
        reviewStatus: "approved",
        createdByTenantId: null,
        name: "Barrio Duplicado",
      });
      const targetAfter = await row(target);
      expect(targetAfter.aliasOfId).toBeNull();
      expect(targetAfter.name).toBe(targetBefore.name);
      expect(targetAfter.slug).toBe(targetBefore.slug);

      const audit = await auditOf(source);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        action: "catalog.neighborhood.merge",
        tenantId: null,
        userId: h.seed.superadminId,
      });
      expect(audit[0]!.before).toMatchObject({
        reviewStatus: "pending_review",
        createdByTenantId: h.seed.a.id,
      });
      expect(audit[0]!.after).toMatchObject({ aliasOfId: target });
      expect(JSON.stringify(audit[0])).not.toMatch(/@/);
    });

    it("reasigna las referencias registradas (conteos por tabla), sin tocar las de otros barrios ni el tenantId de cada fila", async () => {
      const { source, target } = await pair();
      const other = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Ajeno",
        slug: "barrio-ajeno",
        status: "approved",
      });
      const ins = async (table: string, tenantId: string | null, neighborhoodId: string) =>
        (
          await q(
            `INSERT INTO "${table}" ("tenantId","neighborhoodId") VALUES ($1,$2) RETURNING "id"`,
            [tenantId, neighborhoodId],
          )
        )[0]!.id as string;
      const p1 = await ins("TestPropertyRef", h.seed.a.id, source);
      const p2 = await ins("TestPropertyRef", h.seed.a.id, source);
      const p3 = await ins("TestPropertyRef", h.seed.a.id, other);
      const s1 = await ins("TestSearchRef", h.seed.a.id, source);

      const res = await admin.merge(source, { targetId: target });
      expect(res.status).toBe(200);
      expect(MergeEnvelope.parse(res.body).data!.reassigned).toEqual({
        TestPropertyRef: 2,
        TestSearchRef: 1,
        TestFailRef: 0,
      });
      const props = await q(
        `SELECT "id","tenantId","neighborhoodId" FROM "TestPropertyRef" ORDER BY "id"`,
      );
      expect(
        props
          .filter((p) => p.neighborhoodId === target)
          .map((p) => p.id)
          .sort(),
      ).toEqual([p1, p2].sort());
      expect(props.find((p) => p.id === p3)!.neighborhoodId).toBe(other);
      expect(props.every((p) => p.tenantId === h.seed.a.id)).toBe(true);
      expect(
        (await q(`SELECT "neighborhoodId" FROM "TestSearchRef" WHERE "id" = $1`, [s1]))[0]!
          .neighborhoodId,
      ).toBe(target);
      // Nada quedo apuntando al alias.
      expect(
        await q(`SELECT 1 FROM "TestPropertyRef" WHERE "neighborhoodId" = $1`, [source]),
      ).toEqual([]);
    });

    it("es atomico: si falla la reasignacion de una referencia no queda alias a medias, ni lo ya reasignado, ni auditoria", async () => {
      const { source, target } = await pair();
      const okRef = (
        await q(
          `INSERT INTO "TestPropertyRef" ("tenantId","neighborhoodId") VALUES ($1,$2) RETURNING "id"`,
          [h.seed.a.id, source],
        )
      )[0]!.id as string;
      await q(`INSERT INTO "TestFailRef" ("tenantId","neighborhoodId") VALUES ($1,$2)`, [
        h.seed.a.id,
        source,
      ]);

      const res = await admin.merge(source, { targetId: target });
      expect(res.status).toBe(500);
      const db = await row(source);
      expect(db).toMatchObject({
        aliasOfId: null,
        reviewStatus: "pending_review",
        createdByTenantId: h.seed.a.id,
      });
      expect(
        (await q(`SELECT "neighborhoodId" FROM "TestPropertyRef" WHERE "id" = $1`, [okRef]))[0]!
          .neighborhoodId,
      ).toBe(source);
      expect(await auditOf(source)).toHaveLength(0);
    });

    it("la busqueda por el nombre viejo sigue funcionando desde cualquier tenant: devuelve el destino con matchedAlias", async () => {
      const { source, target } = await pair("Barrio Viejo Nombre", "Barrio Nombre Nuevo");
      expect((await admin.merge(source, { targetId: target })).status).toBe(200);
      for (const credential of [h.passwords.ownerA, h.passwords.ownerB]) {
        const token = await signIn(credential);
        const res = await request(app)
          .get("/api/v1/catalog/locations")
          .query({ q: "Barrio Viejo Nombre", kind: "neighborhood" })
          .set(as(token));
        const hit = SearchEnvelope.parse(res.body).data!.find((r) => r.id === target);
        expect(hit, "el destino aparece buscando el nombre viejo").toMatchObject({
          name: "Barrio Nombre Nuevo",
          reviewStatus: "approved",
          matchedAlias: "Barrio Viejo Nombre",
        });
        expect(SearchEnvelope.parse(res.body).data!.some((r) => r.id === source)).toBe(false);
      }
    });

    it("el tenant creador y otro tenant ven el alias como aprobado y no ven quien lo creo; el creador no pierde su acceso al barrio", async () => {
      const tenantC = await createTenantC();
      const { source, target } = await pair();
      expect(await readAs(tenantC, source)).toEqual([]);
      await admin.merge(source, { targetId: target });
      for (const tenant of [h.seed.a.id, h.seed.b.id, tenantC]) {
        expect(await readAs(tenant, source)).toEqual([
          { id: source, reviewStatus: "approved", createdByTenantId: null, aliasOfId: target },
        ]);
      }
    });

    it("el destino debe estar aprobado, no ser alias y ser de la misma localidad: 409 MERGE_CONFLICT; el origen no cambia", async () => {
      const source = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Origen",
        slug: "barrio-origen",
        tenant: "a",
      });
      const pending = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Destino Pendiente",
        slug: "barrio-destino-pendiente",
        tenant: "b",
      });
      const approved = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Destino Aprobado",
        slug: "barrio-destino-aprobado",
        status: "approved",
      });
      const alias = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Destino Alias",
        slug: "barrio-destino-alias",
        status: "approved",
        aliasOfId: approved,
      });
      const elsewhere = await seedNeighborhood({
        localityId: localityB,
        name: "Barrio Destino Lejano",
        slug: "barrio-destino-lejano",
        status: "approved",
      });
      for (const [label, targetId] of [
        ["pendiente", pending],
        ["alias", alias],
        ["otra localidad", elsewhere],
      ] as const) {
        const res = await admin.merge(source, { targetId });
        expect(res.status, label).toBe(409);
        expect(errorCode(res), label).toBe("MERGE_CONFLICT");
      }
      expect(await row(source)).toMatchObject({
        aliasOfId: null,
        reviewStatus: "pending_review",
        createdByTenantId: h.seed.a.id,
      });
      expect(await auditOf(source)).toHaveLength(0);
      // Con un destino valido, la misma fusion funciona.
      expect((await admin.merge(source, { targetId: approved })).status).toBe(200);
    });

    it("origen igual al destino: 422; destino inexistente: 422; cuerpo invalido: 422", async () => {
      const { source } = await pair();
      const self = await admin.merge(source, { targetId: source });
      expect(self.status).toBe(422);
      expect((self.body as { errors?: { field: string }[] }).errors?.[0]?.field).toBe("targetId");
      expect((await admin.merge(source, { targetId: randomUUID() })).status).toBe(422);
      expect((await admin.merge(source, { targetId: "no-es-uuid" })).status).toBe(422);
      expect((await admin.merge(source, {})).status).toBe(422);
      expect((await row(source)).aliasOfId).toBeNull();
    });

    it("idempotencia: fusionar de nuevo, o fusionar un barrio ya aprobado o un alias, responde 409 ALREADY_REVIEWED; origen inexistente 404", async () => {
      const { source, target } = await pair();
      expect((await admin.merge(source, { targetId: target })).status).toBe(200);
      const again = await admin.merge(source, { targetId: target });
      expect(again.status).toBe(409);
      expect(errorCode(again)).toBe("ALREADY_REVIEWED");
      expect(errorCode(await admin.merge(target, { targetId: source }))).toBe("ALREADY_REVIEWED");
      expect((await admin.merge(randomUUID(), { targetId: target })).status).toBe(404);
      expect(await auditOf(source)).toHaveLength(1);
    });

    it("un origen aprobado por otro camino (carrera con approve) responde 409 ALREADY_REVIEWED y queda aprobado como barrio propio", async () => {
      const { source, target } = await pair();
      const [approve, merge] = await Promise.all([
        admin.approve(source),
        admin.merge(source, { targetId: target }),
      ]);
      expect([approve.status, merge.status].sort()).toEqual([200, 409]);
      const db = await row(source);
      expect(db.reviewStatus).toBe("approved");
      expect(db.createdByTenantId).toBeNull();
      expect(await auditOf(source)).toHaveLength(1);
    });

    // Carrera pendiente de la revision de M2-05 (M2-06): dos pendientes DISTINTOS con el mismo nombre normalizado.
    it("carrera approve(P1) || merge(P2 -> T) con el mismo nombre: exactamente un 200 y un 409 MERGE_CONFLICT, y los aprobados resuelven a UN solo destino", async () => {
      const ownerA = await signIn(h.passwords.ownerA);
      const outcomes: string[] = [];
      for (let i = 0; i < 6; i += 1) {
        const name = `Barrio Carrera ${String(i)}`;
        const target = await seedNeighborhood({
          localityId: localityA,
          name: `Barrio Destino ${String(i)}`,
          slug: `barrio-destino-${String(i)}`,
          status: "approved",
        });
        const p1 = await seedNeighborhood({
          localityId: localityA,
          name,
          slug: `barrio-carrera-${String(i)}`,
          tenant: "a",
        });
        const p2 = await seedNeighborhood({
          localityId: localityA,
          name: name.toUpperCase(),
          slug: `barrio-carrera-${String(i)}`,
          tenant: "b",
        });
        // El orden de lanzamiento se alterna para ejercitar los dos desenlaces posibles.
        const [first, second] =
          i % 2 === 0
            ? await Promise.all([admin.approve(p1), admin.merge(p2, { targetId: target })])
            : (
                await Promise.all([admin.merge(p2, { targetId: target }), admin.approve(p1)])
              ).reverse();
        const approve = first!;
        const merge = second!;
        expect([approve.status, merge.status].sort(), `repeticion ${String(i)}`).toEqual([
          200, 409,
        ]);
        const loser = approve.status === 409 ? approve : merge;
        expect(errorCode(loser)).toBe("MERGE_CONFLICT");
        outcomes.push(approve.status === 200 ? "gana approve" : "gana merge");

        // Invariante: todos los aprobados con ese nombre resuelven al mismo barrio final.
        const resolved = await q(
          `SELECT DISTINCT COALESCE("aliasOfId","id") AS "finalId" FROM "Neighborhood"
           WHERE "localityId" = $1 AND "nameNorm" = catalog_norm($2::text) AND "reviewStatus" = 'approved'`,
          [localityA, name],
        );
        expect(resolved, `repeticion ${String(i)}`).toHaveLength(1);
        // El perdedor sigue pendiente, intacto y de su creador.
        const loserId = approve.status === 409 ? p1 : p2;
        expect(await row(loserId)).toMatchObject({
          reviewStatus: "pending_review",
          aliasOfId: null,
        });
        // La busqueda de un tenant ajeno al perdedor devuelve un solo destino aprobado.
        const hits = SearchEnvelope.parse(
          (
            await request(app)
              .get("/api/v1/catalog/locations")
              .query({ q: name, kind: "neighborhood", limit: "50" })
              .set(as(ownerA))
          ).body,
        ).data!;
        const approved = hits.filter(
          (hit) =>
            hit.reviewStatus === "approved" &&
            (hit.name === name || hit.matchedAlias?.toLowerCase() === name.toLowerCase()),
        );
        expect(approved, `repeticion ${String(i)}: ${JSON.stringify(hits)}`).toHaveLength(1);
        expect(approved[0]!.id).toBe(resolved[0]!.finalId);
      }
      // Que ocurran los dos desenlaces no esta garantizado (depende del orden de los locks): lo que se exige
      // es la invariante en cada repeticion.
      expect(outcomes).toHaveLength(6);
    });

    it("sin token 401; owner/agent de un tenant 403 y no se fusiona nada", async () => {
      const { source, target } = await pair();
      expect(
        (await request(app).post(action(source, "merge")).send({ targetId: target })).status,
      ).toBe(401);
      for (const credential of [h.passwords.ownerA, h.passwords.agentB]) {
        expect(
          (await admin.merge(source, { targetId: target }, await signIn(credential))).status,
        ).toBe(403);
      }
      expect((await row(source)).aliasOfId).toBeNull();
    });

    // Correccion de D9 (migracion 014): un alias aprobado puede compartir el nombre normalizado de su destino.
    it("dos tenants proponen 'Centro': se aprueba uno, el otro se fusiona en el como alias (sin 500 ni atascarse) y buscar 'centro' devuelve UN resultado", async () => {
      const centroA = await seedNeighborhood({
        localityId: localityA,
        name: "Centro",
        slug: "centro",
        tenant: "a",
        createdAt: "2026-11-01T10:00:00Z",
      });
      const centroB = await seedNeighborhood({
        localityId: localityA,
        name: "CENTRO",
        slug: "centro",
        tenant: "b",
        createdAt: "2026-11-02T10:00:00Z",
      });
      expect((await admin.approve(centroA)).status).toBe(200);

      // Aprobar el segundo seria un duplicado: 409 MERGE_CONFLICT sugiriendo fusionar (no un 500).
      const dup = await admin.approve(centroB);
      expect(dup.status).toBe(409);
      expect(errorCode(dup)).toBe("MERGE_CONFLICT");
      // Fusionarlo si funciona: queda como alias aprobado con un slug propio (el de 'Centro' ya esta usado).
      const merged = await admin.merge(centroB, { targetId: centroA });
      expect(merged.status).toBe(200);
      expect(await row(centroB)).toMatchObject({
        aliasOfId: centroA,
        reviewStatus: "approved",
        createdByTenantId: null,
        slug: "centro-2",
      });

      // El buscador deduplica por destino: alias y destino comparten nombre, pero sale UNA fila.
      for (const credential of [h.passwords.ownerA, h.passwords.ownerB]) {
        const res = await request(app)
          .get("/api/v1/catalog/locations")
          .query({ q: "centro", kind: "neighborhood" })
          .set(as(await signIn(credential)));
        const hits = SearchEnvelope.parse(res.body).data!.filter((r) => r.name === "Centro");
        expect(hits.map((r) => r.id)).toEqual([centroA]);
        expect(SearchEnvelope.parse(res.body).data!.some((r) => r.id === centroB)).toBe(false);
      }
      // El alta de M2-04 de B con ese nombre devuelve el barrio aprobado (sin crear otro ni ambiguedad).
      const again = await request(app)
        .post("/api/v1/catalog/neighborhoods")
        .set(as(await signIn(h.passwords.ownerB)))
        .send({ localityId: localityA, name: "Centro" });
      expect(again.status).toBe(200);
      expect((again.body as { data: { neighborhood: { id: string } } }).data.neighborhood.id).toBe(
        centroA,
      );
    });

    it("tres tenants proponen 'Centro': se aprueba uno y los otros dos se fusionan como alias al MISMO destino (sin 409); buscar 'centro' devuelve UN resultado", async () => {
      const tenantC = await createTenantC();
      const centroA = await seedNeighborhood({
        localityId: localityA,
        name: "Centro",
        slug: "centro",
        tenant: "a",
        createdAt: "2026-11-01T10:00:00Z",
      });
      const centroB = await seedNeighborhood({
        localityId: localityA,
        name: "CENTRO",
        slug: "centro",
        tenant: "b",
        createdAt: "2026-11-02T10:00:00Z",
      });
      const centroC = (
        await q(
          `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId","createdAt")
           VALUES ($1,'centro','Céntro','pending_review',$2,'2026-11-03T10:00:00Z') RETURNING "id"`,
          [localityA, tenantC],
        )
      )[0]!.id as string;
      expect((await admin.approve(centroA)).status).toBe(200);
      for (const source of [centroB, centroC]) {
        const res = await admin.merge(source, { targetId: centroA });
        expect(res.status).toBe(200);
        expect(MergeEnvelope.parse(res.body).data).toMatchObject({
          targetId: centroA,
          aliasId: source,
        });
      }
      expect(await row(centroB)).toMatchObject({ aliasOfId: centroA, slug: "centro-2" });
      expect(await row(centroC)).toMatchObject({ aliasOfId: centroA, slug: "centro-3" });
      expect(ListEnvelope.parse((await admin.list()).body).data!.total).toBe(0);

      for (const credential of [h.passwords.ownerA, h.passwords.ownerB]) {
        const res = await request(app)
          .get("/api/v1/catalog/locations")
          .query({ q: "centro", kind: "neighborhood" })
          .set(as(await signIn(credential)));
        const hits = SearchEnvelope.parse(res.body).data!;
        expect(hits.map((r) => r.id)).toEqual([centroA]);
      }
      // Un alias con el mismo nombre hacia OTRO destino sigue rechazado por el trigger de ambiguedad.
      const other = await seedNeighborhood({
        localityId: localityA,
        name: "Otro Destino",
        slug: "otro-destino",
        status: "approved",
      });
      const failure = await h.migrator
        .query(
          `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","aliasOfId")
           VALUES ($1,'centro-otro','Centro','approved',$2)`,
          [localityA, other],
        )
        .then(
          () => null,
          (error: { constraint?: string }) => error,
        );
      expect(failure?.constraint).toBe("Neighborhood_name_ambiguity_check");
    });

    it("ambiguedad: no se fusiona en un destino si otro aprobado con el mismo nombre normalizado apunta a OTRO barrio (409 MERGE_CONFLICT)", async () => {
      const x = await seedNeighborhood({
        localityId: localityA,
        name: "Destino Equis",
        slug: "destino-equis",
        status: "approved",
      });
      const y = await seedNeighborhood({
        localityId: localityA,
        name: "Destino Ye",
        slug: "destino-ye",
        status: "approved",
      });
      await seedNeighborhood({
        localityId: localityA,
        name: "Nombre Dudoso",
        slug: "nombre-dudoso",
        status: "approved",
        aliasOfId: x,
      });
      const source = await seedNeighborhood({
        localityId: localityA,
        name: "NOMBRE DUDOSO",
        slug: "nombre-dudoso-b",
        tenant: "a",
      });
      const res = await admin.merge(source, { targetId: y });
      expect(res.status).toBe(409);
      expect(errorCode(res)).toBe("MERGE_CONFLICT");
      expect((await row(source)).aliasOfId).toBeNull();
      // Hacia el mismo destino del alias existente SI: varios alias con el mismo nombre al mismo destino no son ambiguos.
      expect((await admin.merge(source, { targetId: x })).status).toBe(200);
    });

    it("approve y correct no crean un no-alias con un nombre que ya usa un alias de otro destino (409 MERGE_CONFLICT)", async () => {
      const x = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Destino Real",
        slug: "barrio-destino-real",
        status: "approved",
      });
      await seedNeighborhood({
        localityId: localityA,
        name: "Nombre Viejo Usado",
        slug: "nombre-viejo-usado",
        status: "approved",
        aliasOfId: x,
      });
      const pending = await seedNeighborhood({
        localityId: localityA,
        name: "NOMBRE VIEJO USADO",
        slug: "nombre-viejo-usado-b",
        tenant: "a",
      });
      expect(errorCode(await admin.approve(pending))).toBe("MERGE_CONFLICT");
      const other = await seedNeighborhood({
        localityId: localityA,
        name: "Otro Pendiente",
        slug: "otro-pendiente",
        tenant: "b",
      });
      expect(errorCode(await admin.correct(other, { name: "Nombre Viejo Usado" }))).toBe(
        "MERGE_CONFLICT",
      );
    });

    it("el alias recibe un slug libre: fusionar 'Villa Gral. Mitre' en 'Villa Gral Mitre' (mismo slug, distinto nameNorm) no da 500", async () => {
      const target = await seedNeighborhood({
        localityId: localityA,
        name: "Villa Gral Mitre",
        slug: "villa-gral-mitre",
        status: "approved",
      });
      const source = await seedNeighborhood({
        localityId: localityA,
        name: "Villa Gral. Mitre",
        slug: "villa-gral-mitre",
        tenant: "a",
      });
      const res = await admin.merge(source, { targetId: target });
      expect(res.status).toBe(200);
      expect(await row(source)).toMatchObject({ aliasOfId: target, slug: "villa-gral-mitre-2" });
      expect((await row(target)).slug).toBe("villa-gral-mitre");
    });

    it("approve compara el slug EXACTO del pendiente (no solo por prefijo de la base del nombre): un choque con un slug ajeno al nombre no da 500", async () => {
      await seedNeighborhood({
        localityId: localityA,
        name: "Otro Nombre Totalmente",
        slug: "slug-personalizado",
        status: "approved",
      });
      const id = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Zeta",
        slug: "slug-personalizado",
        tenant: "a",
      });
      const res = await admin.approve(id);
      expect(res.status).toBe(200);
      expect(ResultEnvelope.parse(res.body).data!.neighborhood.slug).toBe("barrio-zeta");
    });

    it("un slug truncado por largo tambien se resuelve (el candidato con sufijo no empieza con la base completa)", async () => {
      const long = `barrio-${"largo-".repeat(18)}`
        .replace(/-$/, "")
        .slice(0, 120)
        .replace(/-+$/, "");
      await seedNeighborhood({
        localityId: localityA,
        name: "Un Nombre Cualquiera Para El Slug",
        slug: long,
        status: "approved",
      });
      const id = await seedNeighborhood({
        localityId: localityA,
        name: `Barrio ${"Largo ".repeat(12)}`.trim(),
        slug: long,
        tenant: "a",
      });
      const res = await admin.approve(id);
      expect(res.status).toBe(200);
      const { slug } = ResultEnvelope.parse(res.body).data!.neighborhood;
      expect(slug).not.toBe(long);
      expect(slug.length).toBeLessThanOrEqual(120);
    });
  });

  /* ---- Endurecimiento (revision de seguridad de M2-05) -------------------------------------- */

  describe("endurecimiento", () => {
    it("un :id que no es UUID responde 404 aunque el cuerpo tambien sea invalido (el id se valida antes que el cuerpo)", async () => {
      expect((await admin.correct("no-es-uuid", {})).status).toBe(404);
      expect((await admin.merge("no-es-uuid", {})).status).toBe(404);
      expect((await admin.approve("no-es-uuid", { note: "x".repeat(600) })).status).toBe(404);
    });

    it("el repositorio del backoffice exige el contexto superadmin: en uno de tenant lanza y no consulta nada", async () => {
      const repository = createCatalogAdminRepository(h.sequelize);
      await expect(
        withTenantContext(h.sequelize, h.seed.a.id, () =>
          repository.listReviews({ status: "pending_review", limit: 10, offset: 0 }),
        ),
      ).rejects.toThrow(/contexto superadmin/);
      await expect(
        withTenantContext(h.sequelize, h.seed.a.id, () => repository.findById(randomUUID())),
      ).rejects.toThrow(/contexto superadmin/);
      // Con el contexto correcto funciona.
      await expect(
        withSuperadminContext(h.sequelize, () =>
          repository.listReviews({ status: "pending_review", limit: 10, offset: 0 }),
        ),
      ).resolves.toMatchObject({ total: 0 });
    });

    it("el registro rechaza una tabla de tenant con RLS FORCE (la fusion no podria reasignarla): error y no se mueve nada", async () => {
      await h.migrator.query(`
        CREATE TABLE "TestTenantRef" (
          "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
          "tenantId" uuid NOT NULL,
          "neighborhoodId" uuid REFERENCES "Neighborhood" ("id")
        );
        GRANT SELECT, INSERT, UPDATE, DELETE ON "TestTenantRef" TO app;
        ALTER TABLE "TestTenantRef" ENABLE ROW LEVEL SECURITY;
        ALTER TABLE "TestTenantRef" FORCE ROW LEVEL SECURITY;
        CREATE POLICY tenant_isolation ON "TestTenantRef"
          USING ("tenantId" = NULLIF(current_setting('app.tenant_id', true), '')::uuid);
      `);
      try {
        const { source, target } = await (async () => {
          const t = await seedNeighborhood({
            localityId: localityA,
            name: "Destino Rls",
            slug: "destino-rls",
            status: "approved",
          });
          const sId = await seedNeighborhood({
            localityId: localityA,
            name: "Origen Rls",
            slug: "origen-rls",
            tenant: "a",
          });
          return { source: sId, target: t };
        })();
        await q(`INSERT INTO "TestTenantRef" ("tenantId","neighborhoodId") VALUES ($1,$2)`, [
          h.seed.a.id,
          source,
        ]);
        const registry = createCatalogReferenceRegistry();
        registry.register({ table: "TestTenantRef", column: "neighborhoodId" });
        const repository = createCatalogAdminRepository(h.sequelize);
        await expect(
          withSuperadminContext(h.sequelize, () => registry.reassign(repository, source, target)),
        ).rejects.toThrow(CatalogReferenceError);
        expect((await q(`SELECT "neighborhoodId" FROM "TestTenantRef"`))[0]!.neighborhoodId).toBe(
          source,
        );
        // Y una tabla global sin RLS pasa la misma validacion.
        const ok = createCatalogReferenceRegistry();
        ok.register({ table: "TestPropertyRef", column: "neighborhoodId" });
        await expect(
          withSuperadminContext(h.sequelize, () => ok.reassign(repository, source, target)),
        ).resolves.toEqual({ TestPropertyRef: 0 });
      } finally {
        await h.migrator.query(`DROP TABLE "TestTenantRef"`);
      }
    });
  });

  /* ---- Aislamiento (SEC-01, SEC-11/SEC-15, FUN-08) ------------------------------------------ */

  describe("aislamiento y alcance del superadmin", () => {
    it("FUN-08 · una ubicacion nueva se usa de inmediato, llega a la bandeja y al fusionarla las referencias pasan a la correcta", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const create = await request(app)
        .post("/api/v1/catalog/neighborhoods")
        .set(as(owner))
        .send({ localityId: localityA, name: "Barrio Nacido Hoy" });
      expect(create.status).toBe(201);
      const id = (create.body as { data: { neighborhood: { id: string } } }).data.neighborhood.id;
      expect(
        ListEnvelope.parse((await admin.list()).body).data!.items.map((i) => i.neighborhood.id),
      ).toContain(id);

      const target = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Definitivo",
        slug: "barrio-definitivo",
        status: "approved",
      });
      await q(`INSERT INTO "TestPropertyRef" ("tenantId","neighborhoodId") VALUES ($1,$2)`, [
        h.seed.a.id,
        id,
      ]);
      expect(
        MergeEnvelope.parse((await admin.merge(id, { targetId: target })).body).data!.reassigned
          .TestPropertyRef,
      ).toBe(1);
      expect(ListEnvelope.parse((await admin.list()).body).data!.total).toBe(0);
    });

    it("despues de aprobar o fusionar, el tenant B no ve a A como creador en ninguna respuesta que reciba", async () => {
      const ownerB = await signIn(h.passwords.ownerB);
      const approvedId = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio De Alfa Uno",
        slug: "barrio-de-alfa-uno",
        tenant: "a",
      });
      const mergedId = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio De Alfa Dos",
        slug: "barrio-de-alfa-dos",
        tenant: "a",
      });
      const target = await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Destino Alfa",
        slug: "barrio-destino-alfa",
        status: "approved",
      });
      // Antes: B no encuentra los pendientes de A.
      const before = await request(app)
        .get("/api/v1/catalog/locations")
        .query({ q: "Barrio De Alfa", kind: "neighborhood", limit: "50" })
        .set(as(ownerB));
      const beforeIds = SearchEnvelope.parse(before.body).data!.map((r) => r.id);
      expect(beforeIds).not.toContain(approvedId);
      expect(beforeIds).not.toContain(mergedId);

      await admin.approve(approvedId);
      await admin.merge(mergedId, { targetId: target });
      const after = await request(app)
        .get("/api/v1/catalog/locations")
        .query({ q: "Barrio De Alfa", kind: "neighborhood", limit: "50" })
        .set(as(ownerB));
      const found = SearchEnvelope.parse(after.body).data!;
      expect(found.map((r) => r.id)).toEqual(expect.arrayContaining([approvedId, target]));
      for (const text of [
        after.text,
        JSON.stringify(await readAs(h.seed.b.id, approvedId)),
        JSON.stringify(await readAs(h.seed.b.id, mergedId)),
      ]) {
        expect(text).not.toContain(h.seed.a.id);
        expect(text).not.toContain(h.seed.a.slug);
      }
    });

    it("SEC-11/SEC-15 · el superadmin opera con app.role='superadmin' sin app.tenant_id y no lee tablas de datos personales ni de usuarios de ningun tenant", async () => {
      await seedNeighborhood({
        localityId: localityA,
        name: "Barrio Para Revisar",
        slug: "barrio-para-revisar",
        tenant: "a",
      });
      // Lo que el superadmin puede leer bajo RLS: la bandeja si; usuarios de tenants y tokens, no.
      const visible = await inContext(
        appClient,
        { role: "superadmin", userId: h.seed.superadminId },
        async (c) => ({
          users: (await c.query(`SELECT 1 FROM "User" WHERE "tenantId" IS NOT NULL`)).rowCount,
          invitations: (await c.query(`SELECT 1 FROM "Invitation"`)).rowCount,
          resets: (await c.query(`SELECT 1 FROM "PasswordResetToken"`)).rowCount,
          neighborhoods: (
            await c.query(`SELECT 1 FROM "Neighborhood" WHERE "reviewStatus" = 'pending_review'`)
          ).rowCount,
        }),
      );
      expect(visible).toEqual({ users: 0, invitations: 0, resets: 0, neighborhoods: 1 });
      // Y la bandeja, de punta a punta, no devuelve emails ni ids de usuarios.
      const text = (await admin.list()).text;
      for (const secret of [
        h.seed.a.ownerEmail,
        h.seed.a.agentEmail,
        h.seed.a.ownerId,
        h.seed.a.agentId,
        h.seed.b.ownerEmail,
        "passwordHash",
        "totp",
      ]) {
        expect(text).not.toContain(secret);
      }
    });
  });
});
