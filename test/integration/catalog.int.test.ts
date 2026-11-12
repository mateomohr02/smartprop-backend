import {
  AmenityDtoSchema,
  ApiErrorResponseSchema,
  CreateNeighborhoodResponseSchema,
  LocationSearchResultDtoSchema,
  PropertyTypeDtoSchema,
  RoomTypeDtoSchema,
  apiSuccessSchema,
} from "@smartprop/shared";
import request from "supertest";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createCatalogRepository } from "../../src/db/repositories/catalog.repository.js";
import { withSuperadminContext, withTenantContext } from "../../src/shared/tenancy/index.js";
import {
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
  type Credentials,
} from "../../test-utils/auth-harness.js";
import { seedGeo } from "../../test-utils/seed-geo.js";

const SearchEnvelope = apiSuccessSchema(z.array(LocationSearchResultDtoSchema));
const CreateEnvelope = apiSuccessSchema(CreateNeighborhoodResponseSchema);

/**
 * Modulo `catalog` (M2-04): busqueda de ubicaciones, alta de barrios y catalogos planos. Postgres real con
 * RLS (rol `app`), snapshot de Argentina sembrado con `seedGeo`. Cubre las ramas de L13 que corresponden
 * al tenant (buscar, encontrar, crear pendiente usable de inmediato, aviso al superadmin) y FUN-08 / SEC-01.
 */
describe("modulo catalog: GET /catalog/locations, POST /catalog/neighborhoods y catalogos planos (D9, L13)", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness();
    await seedGeo(h.pg);
  }, 180_000);
  afterEach(async () => {
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });

  const signIn = async (credential: Credentials): Promise<string> => {
    const res = await request(h.app).post("/api/v1/auth/login").send(loginBody(credential));
    expect(res.status).toBe(200);
    return parseSetCookies(res).sp_access!.value;
  };
  const as = (access: string) => ({ Authorization: `Bearer ${access}` });
  const q = async (sql: string, params: unknown[] = []) =>
    (await h.migrator.query(sql, params)).rows;

  const localityId = async (name: string, province?: string): Promise<string> => {
    const rows = await q(
      `SELECT l."id" FROM "Locality" l JOIN "Department" d ON d."id" = l."departmentId"
       JOIN "Province" p ON p."id" = d."provinceId"
       WHERE l."name" = $1 AND ($2::text IS NULL OR p."name" = $2) ORDER BY l."externalId" LIMIT 1`,
      [name, province ?? null],
    );
    expect(rows, `localidad ${name} en el snapshot`).toHaveLength(1);
    return rows[0].id as string;
  };

  const search = (access: string, query: Record<string, string>) =>
    request(h.app).get("/api/v1/catalog/locations").query(query).set(as(access));
  const results = (res: request.Response) => SearchEnvelope.parse(res.body).data!;
  const create = (access: string, body: object) =>
    request(h.app).post("/api/v1/catalog/neighborhoods").set(as(access)).send(body);

  /** Inserta un barrio como `migrator` (ignora RLS): solo para sembrar. */
  const insertNeighborhood = async (input: {
    localityId: string;
    name: string;
    slug: string;
    status: "approved" | "pending_review";
    tenantId?: string;
    aliasOfId?: string;
  }): Promise<string> =>
    (
      await q(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId","aliasOfId")
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING "id"`,
        [
          input.localityId,
          input.slug,
          input.name,
          input.status,
          input.tenantId ?? null,
          input.aliasOfId ?? null,
        ],
      )
    )[0].id as string;

  describe("GET /catalog/locations", () => {
    it("tolera acentos, mayusculas y la ene: 'cordoba' encuentra la provincia y la ciudad, con su path", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const res = await search(owner, { q: "cordoba" });
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("private, no-store");
      const found = results(res);
      const province = found.find((r) => r.kind === "province" && r.name === "Córdoba");
      const city = found.find(
        (r) => r.kind === "locality" && r.name === "Córdoba" && r.path[2] === "Córdoba",
      );
      expect(province?.path).toEqual(["Córdoba", "Argentina"]);
      expect(province?.similarity).toBe(1);
      expect(city?.path).toHaveLength(4);
      expect(city?.path.at(-1)).toBe("Argentina");
      expect(found.every((r) => r.reviewStatus === "approved")).toBe(true);
    });

    it.each([
      ["Concepcion del uruguay", "Concepción del Uruguay"],
      ["CONCEPCIÓN DEL URUGUAY", "Concepción del Uruguay"],
      ["  concepcion   del   uruguay ", "Concepción del Uruguay"],
      ["parana", "Paraná"],
      ["PARANÁ", "Paraná"],
    ])("'%s' encuentra %s", async (term, expected) => {
      const owner = await signIn(h.passwords.ownerA);
      const found = results(await search(owner, { q: term }));
      expect(found.map((r) => r.name)).toContain(expected);
      expect(found[0]!.similarity).toBeGreaterThan(0.9);
    });

    it("tolera errores de tipeo ('cordobba', 'conception del uruguay') y el autocompletado por prefijo ('concepcion del')", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const typo = results(await search(owner, { q: "cordobba" }));
      expect(typo.map((r) => r.name)).toContain("Córdoba");
      const typo2 = results(await search(owner, { q: "conception del uruguay" }));
      expect(typo2.map((r) => r.name)).toContain("Concepción del Uruguay");
      const prefix = results(await search(owner, { q: "concepcion del" }));
      expect(prefix.map((r) => r.name)).toContain("Concepción del Uruguay");
    });

    it("ordena por similitud descendente y, a igualdad, por tipo (provincia antes que localidad)", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const found = results(await search(owner, { q: "cordoba", limit: "50" }));
      const similarities = found.map((r) => r.similarity);
      expect([...similarities].sort((a, b) => b - a)).toEqual(similarities);
      const exact = found.filter((r) => r.similarity === 1);
      const rank = { country: 0, province: 1, department: 2, locality: 3, neighborhood: 4 };
      expect(exact.map((r) => rank[r.kind])).toEqual(
        [...exact.map((r) => rank[r.kind])].sort((a, b) => a - b),
      );
      expect(exact[0]!.kind).toBe("province");
    });

    it("respeta limit (por defecto 10, maximo 50) y los filtros kind, provinceId y countryCode", async () => {
      const owner = await signIn(h.passwords.ownerA);
      expect(results(await search(owner, { q: "san", limit: "3" }))).toHaveLength(3);
      expect(results(await search(owner, { q: "san" })).length).toBeLessThanOrEqual(10);

      const onlyLocalities = results(await search(owner, { q: "san", kind: "locality" }));
      expect(onlyLocalities.length).toBeGreaterThan(0);
      expect(onlyLocalities.every((r) => r.kind === "locality")).toBe(true);

      const [entreRios] = await q(`SELECT "id" FROM "Province" WHERE "name" = 'Entre Ríos'`);
      const inProvince = results(
        await search(owner, { q: "san", provinceId: entreRios.id, limit: "50" }),
      );
      expect(inProvince.length).toBeGreaterThan(0);
      expect(inProvince.every((r) => r.path.includes("Entre Ríos"))).toBe(true);

      expect(
        results(await search(owner, { q: "cordoba", countryCode: "AR" })).length,
      ).toBeGreaterThan(0);
      // El snapshot aun no trae Brasil (pendiente de M2-03): sin resultados, no error.
      expect(results(await search(owner, { q: "cordoba", countryCode: "BR" }))).toEqual([]);
    });

    it("sin resultados responde 200 con lista vacia", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const res = await search(owner, { q: "zzqqxxyy" });
      expect(res.status).toBe(200);
      expect(results(res)).toEqual([]);
    });

    it("422 con detalle por campo: q de 1 caracter, sin q, limit fuera de rango, kind invalido, q repetido", async () => {
      const owner = await signIn(h.passwords.ownerA);
      for (const [query, field] of [
        [{ q: "a" }, "q"],
        [{ q: "   " }, "q"],
        [{}, "q"],
        [{ q: "pa", limit: "51" }, "limit"],
        [{ q: "pa", limit: "0" }, "limit"],
        [{ q: "pa", kind: "planet" }, "kind"],
        [{ q: "pa", provinceId: "no-es-uuid" }, "provinceId"],
      ] as const) {
        const res = await search(owner, { ...query });
        expect(res.status, JSON.stringify(query)).toBe(422);
        expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({
          code: "VALIDATION_ERROR",
          errors: expect.arrayContaining([expect.objectContaining({ field })]) as unknown,
        });
      }
      const repeated = await request(h.app)
        .get("/api/v1/catalog/locations?q=pa&q=ra")
        .set(as(owner));
      expect(repeated.status).toBe(422);
    });

    it("una inyeccion SQL en q es inocua: se trata como texto y las tablas siguen intactas", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const before = (await q(`SELECT count(*)::int AS n FROM "Locality"`))[0].n as number;
      for (const hostile of [
        `'; DROP TABLE "Neighborhood"; --`,
        `" OR 1=1 --`,
        `%%`,
        `_%_`,
        `\\'; SELECT pg_sleep(5); --`,
        `' UNION SELECT id,id,id FROM "User" --`,
      ]) {
        const res = await search(owner, { q: hostile });
        expect(res.status, hostile).toBe(200);
        expect(results(res), hostile).toEqual([]);
      }
      expect((await q(`SELECT count(*)::int AS n FROM "Locality"`))[0].n).toBe(before);
      expect((await q(`SELECT to_regclass('"Neighborhood"') AS t`))[0].t).not.toBeNull();
    });

    it("cualquier rol del tenant puede buscar; sin token, 401", async () => {
      for (const credential of [h.passwords.ownerA, h.passwords.agentA]) {
        const res = await search(await signIn(credential), { q: "parana" });
        expect(res.status).toBe(200);
      }
      const anon = await request(h.app).get("/api/v1/catalog/locations?q=parana");
      expect(anon.status).toBe(401);
      expect(ApiErrorResponseSchema.parse(anon.body).code).toBe("UNAUTHORIZED");
    });

    it("encuentra un barrio aprobado, y uno fusionado por su nombre viejo apuntando al destino con matchedAlias", async () => {
      const locality = await localityId("Concepción del Uruguay");
      const target = await insertNeighborhood({
        localityId: locality,
        name: "Barrio Industrial",
        slug: "barrio-industrial",
        status: "approved",
      });
      await insertNeighborhood({
        localityId: locality,
        name: "Zona Fabril",
        slug: "zona-fabril",
        status: "approved",
        aliasOfId: target,
      });
      const owner = await signIn(h.passwords.ownerA);

      const direct = results(await search(owner, { q: "barrio industrial", kind: "neighborhood" }));
      expect(direct).toHaveLength(1);
      expect(direct[0]).toMatchObject({
        id: target,
        kind: "neighborhood",
        name: "Barrio Industrial",
      });
      expect(direct[0]!.matchedAlias).toBeUndefined();
      expect(direct[0]!.path.slice(0, 2)).toEqual(["Barrio Industrial", "Concepción del Uruguay"]);

      const byOldName = results(await search(owner, { q: "zona fabril", kind: "neighborhood" }));
      expect(byOldName).toHaveLength(1);
      expect(byOldName[0]).toMatchObject({
        id: target,
        name: "Barrio Industrial",
        matchedAlias: "Zona Fabril",
      });
    });

    it("el pendiente propio aparece con reviewStatus pending_review y el de otro tenant no (SEC-01 / FUN-08)", async () => {
      const locality = await localityId("Paraná", "Entre Ríos");
      const ownPending = await insertNeighborhood({
        localityId: locality,
        name: "Villa Ñandubay",
        slug: "villa-nandubay",
        status: "pending_review",
        tenantId: h.seed.a.id,
      });
      const otherPending = await insertNeighborhood({
        localityId: locality,
        name: "Barrio Secreto de B",
        slug: "barrio-secreto-de-b",
        status: "pending_review",
        tenantId: h.seed.b.id,
      });
      const a = await signIn(h.passwords.ownerA);
      const b = await signIn(h.passwords.ownerB);

      const own = results(await search(a, { q: "villa nandubay", kind: "neighborhood" }));
      expect(own).toHaveLength(1);
      expect(own[0]).toMatchObject({ id: ownPending, reviewStatus: "pending_review" });
      const foreign = await search(a, { q: "barrio secreto", kind: "neighborhood" });
      expect(results(foreign)).toEqual([]);
      expect(foreign.text).not.toContain(otherPending);

      expect(results(await search(b, { q: "villa nandubay", kind: "neighborhood" }))).toEqual([]);
      expect(
        results(await search(b, { q: "barrio secreto", kind: "neighborhood" })).map((r) => r.id),
      ).toEqual([otherPending]);

      // El superadmin (D9, ampliacion) ve todos los pendientes: aprobar o fusionar los necesita.
      const repository = createCatalogRepository(h.sequelize);
      const seen = await withSuperadminContext(h.sequelize, () =>
        repository.searchLocations({
          term: "barrio",
          limit: 50,
          kinds: ["neighborhood"],
          similarityThreshold: 0.3,
          wordSimilarityThreshold: 0.6,
        }),
      );
      expect(seen.map((r) => r.id)).toContain(otherPending);
      // Un contexto de tenant sin ese pendiente no lo ve, aunque consulte el repositorio directo.
      const asB = await withTenantContext(h.sequelize, h.seed.b.id, () =>
        repository.searchLocations({
          term: "villa",
          limit: 50,
          kinds: ["neighborhood"],
          similarityThreshold: 0.3,
          wordSimilarityThreshold: 0.6,
        }),
      );
      expect(asB.map((r) => r.id)).not.toContain(ownPending);
    });

    it("respeta el umbral configurado: con un umbral alto un tipeo ya no coincide", async () => {
      const repository = createCatalogRepository(h.sequelize);
      const run = (similarityThreshold: number) =>
        withTenantContext(h.sequelize, h.seed.a.id, () =>
          repository.searchLocations({
            term: "cordobba",
            limit: 5,
            kinds: ["province"],
            similarityThreshold,
            wordSimilarityThreshold: 1,
          }),
        );
      expect((await run(0.3)).map((r) => r.name)).toContain("Córdoba");
      expect(await run(0.95)).toEqual([]);
    });
  });

  describe("POST /catalog/neighborhoods", () => {
    it("201: crea el barrio pendiente del tenant, usable de inmediato, con aviso en el outbox y auditoria sin PII", async () => {
      const locality = await localityId("Concepción del Uruguay");
      const owner = await signIn(h.passwords.ownerA);
      const res = await create(owner, { localityId: locality, name: "  Villa Nueva Esperanza " });
      expect(res.status).toBe(201);
      const body = CreateEnvelope.parse(res.body).data!;
      expect(body.neighborhood).toMatchObject({
        name: "Villa Nueva Esperanza",
        slug: "villa-nueva-esperanza",
        reviewStatus: "pending_review",
        isOwn: true,
        locality: { id: locality, name: "Concepción del Uruguay" },
      });
      expect(JSON.stringify(res.body)).not.toMatch(/createdByTenantId|aliasOfId|tenantId/);

      const [row] = await q(`SELECT * FROM "Neighborhood" WHERE "id" = $1`, [body.neighborhood.id]);
      expect(row).toMatchObject({
        reviewStatus: "pending_review",
        createdByTenantId: h.seed.a.id,
        aliasOfId: null,
        nameNorm: "villa nueva esperanza",
      });

      // Usable de inmediato: la busqueda del mismo tenant lo encuentra.
      const found = results(
        await search(owner, { q: "villa nueva esperanza", kind: "neighborhood" }),
      );
      expect(found.map((r) => r.id)).toEqual([body.neighborhood.id]);

      // Aviso al superadmin (L13): un job por alta, solo ids, en la misma transaccion.
      const jobs = await q(
        `SELECT * FROM "OutboxJob" WHERE "type" = 'admin_alert' AND "payload" ? 'neighborhoodId'`,
      );
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        tenantId: h.seed.a.id,
        status: "pending",
        idempotencyKey: `${h.seed.a.id}:neighborhood:${body.neighborhood.id}:pending-review`,
        payload: { neighborhoodId: body.neighborhood.id, event: "neighborhood.pending_review" },
      });
      expect(JSON.stringify(jobs[0].payload)).not.toMatch(/Villa|Esperanza|@|owner/i);

      const audit = await q(
        `SELECT * FROM "AuditLog" WHERE "entity" = 'Neighborhood' AND "entityId" = $1`,
        [body.neighborhood.id],
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        tenantId: h.seed.a.id,
        userId: h.seed.a.ownerId,
        action: "catalog.neighborhood.propose",
      });
      expect(JSON.stringify(audit[0])).not.toMatch(/Villa|Esperanza|@/);
    });

    it("es idempotente: repetir el alta (tambien con otra grafia) devuelve el mismo barrio con 200 y no crea otro job", async () => {
      const locality = await localityId("Concepción del Uruguay");
      const owner = await signIn(h.passwords.ownerA);
      const first = CreateEnvelope.parse(
        (await create(owner, { localityId: locality, name: "Barrio Los Ñandúes" })).body,
      ).data!;
      const again = await create(owner, { localityId: locality, name: "barrio  los nandues" });
      expect(again.status).toBe(200);
      expect(CreateEnvelope.parse(again.body).data!.neighborhood.id).toBe(first.neighborhood.id);
      expect(
        await q(`SELECT 1 FROM "Neighborhood" WHERE "createdByTenantId" = $1`, [h.seed.a.id]),
      ).toHaveLength(1);
      expect(
        await q(
          `SELECT 1 FROM "OutboxJob" WHERE "type" = 'admin_alert' AND "payload" ? 'neighborhoodId'`,
        ),
      ).toHaveLength(1);
    });

    it("si ya existe un barrio APROBADO con ese nombre (o un alias suyo) lo devuelve, sin crear un pendiente", async () => {
      const locality = await localityId("Concepción del Uruguay");
      const approved = await insertNeighborhood({
        localityId: locality,
        name: "Barrio Centro",
        slug: "barrio-centro",
        status: "approved",
      });
      await insertNeighborhood({
        localityId: locality,
        name: "Casco Viejo",
        slug: "casco-viejo",
        status: "approved",
        aliasOfId: approved,
      });
      const owner = await signIn(h.passwords.ownerA);

      const exact = await create(owner, { localityId: locality, name: "barrio CENTRO" });
      expect(exact.status).toBe(200);
      expect(CreateEnvelope.parse(exact.body).data!.neighborhood).toMatchObject({
        id: approved,
        reviewStatus: "approved",
        isOwn: false,
      });
      const byAlias = await create(owner, { localityId: locality, name: "Casco Viejo" });
      expect(byAlias.status).toBe(200);
      expect(CreateEnvelope.parse(byAlias.body).data!.neighborhood.id).toBe(approved);
      expect(
        await q(`SELECT 1 FROM "Neighborhood" WHERE "reviewStatus" = 'pending_review'`),
      ).toHaveLength(0);
      expect(
        await q(
          `SELECT 1 FROM "OutboxJob" WHERE "type" = 'admin_alert' AND "payload" ? 'neighborhoodId'`,
        ),
      ).toHaveLength(0);
    });

    it("similar: lista los parecidos visibles, sin el barrio devuelto y sin pendientes ajenos", async () => {
      const locality = await localityId("Concepción del Uruguay");
      const near = await insertNeighborhood({
        localityId: locality,
        name: "Villa San Miguel",
        slug: "villa-san-miguel",
        status: "approved",
      });
      const foreignNear = await insertNeighborhood({
        localityId: locality,
        name: "Villa San Migueles",
        slug: "villa-san-migueles",
        status: "pending_review",
        tenantId: h.seed.b.id,
      });
      const owner = await signIn(h.passwords.ownerA);
      const res = await create(owner, { localityId: locality, name: "Villa San Miguel Norte" });
      expect(res.status).toBe(201);
      const body = CreateEnvelope.parse(res.body).data!;
      expect(body.similar.map((r) => r.id)).toContain(near);
      expect(body.similar.map((r) => r.id)).not.toContain(body.neighborhood.id);
      expect(body.similar.map((r) => r.id)).not.toContain(foreignNear);
      expect(res.text).not.toContain(foreignNear);
      expect(body.similar.every((r) => r.kind === "neighborhood")).toBe(true);
    });

    it("el slug es unico en la localidad: un nombre distinto con el mismo slug recibe sufijo", async () => {
      const locality = await localityId("Concepción del Uruguay");
      await insertNeighborhood({
        localityId: locality,
        name: "Los Pinos",
        slug: "los-pinos",
        status: "approved",
      });
      const owner = await signIn(h.passwords.ownerA);
      const res = await create(owner, { localityId: locality, name: "Los-Pinos" });
      expect(res.status).toBe(201);
      expect(CreateEnvelope.parse(res.body).data!.neighborhood.slug).toBe("los-pinos-2");
    });

    it("SEC-01: el mismo nombre en otro tenant no revela nada ni falla: cada uno tiene su pendiente", async () => {
      const locality = await localityId("Paraná", "Entre Ríos");
      const a = await signIn(h.passwords.ownerA);
      const b = await signIn(h.passwords.ownerB);
      const fromA = CreateEnvelope.parse(
        (await create(a, { localityId: locality, name: "Barrio Reservado" })).body,
      ).data!;

      const resB = await create(b, { localityId: locality, name: "Barrio Reservado" });
      expect(resB.status).toBe(201);
      const fromB = CreateEnvelope.parse(resB.body).data!;
      expect(fromB.neighborhood.id).not.toBe(fromA.neighborhood.id);
      expect(fromB.neighborhood.isOwn).toBe(true);
      expect(fromB.similar).toEqual([]);
      expect(resB.text).not.toContain(fromA.neighborhood.id);

      const rows = await q(
        `SELECT "createdByTenantId", "slug" FROM "Neighborhood" ORDER BY "createdAt"`,
      );
      expect(rows.map((r) => r.createdByTenantId)).toEqual([h.seed.a.id, h.seed.b.id]);
      // Una busqueda de B no ve el de A (y viceversa).
      expect(
        results(await search(b, { q: "barrio reservado", kind: "neighborhood" })).map((r) => r.id),
      ).toEqual([fromB.neighborhood.id]);
      // El aviso de cada alta es del tenant que la hizo y el otro no lo ve.
      const bView = await withTenantContext(h.sequelize, h.seed.b.id, async (ctx) => {
        const [rows2] = await h.sequelize.query(
          `SELECT "payload"->>'neighborhoodId' AS id FROM "OutboxJob" WHERE "type" = 'admin_alert' AND "payload" ? 'neighborhoodId'`,
          { transaction: ctx.transaction },
        );
        return (rows2 as { id: string }[]).map((r) => r.id);
      });
      expect(bView).toEqual([fromB.neighborhood.id]);
    });

    it("el tenant sale de la sesion: un tenantId o createdByTenantId en el body se ignora", async () => {
      const locality = await localityId("Paraná", "Entre Ríos");
      const a = await signIn(h.passwords.ownerA);
      const res = await create(a, {
        localityId: locality,
        name: "Barrio Inyectado",
        tenantId: h.seed.b.id,
        createdByTenantId: h.seed.b.id,
        reviewStatus: "approved",
        aliasOfId: locality,
      });
      expect(res.status).toBe(201);
      const [row] = await q(`SELECT * FROM "Neighborhood" WHERE "id" = $1`, [
        CreateEnvelope.parse(res.body).data!.neighborhood.id,
      ]);
      expect(row).toMatchObject({
        createdByTenantId: h.seed.a.id,
        reviewStatus: "pending_review",
        aliasOfId: null,
      });
    });

    it("localidad inexistente: 422 con el campo localityId; localityId invalido o nombre invalido: 422", async () => {
      const a = await signIn(h.passwords.ownerA);
      const missing = await create(a, {
        localityId: "11111111-1111-4111-8111-111111111111",
        name: "Barrio Fantasma",
      });
      expect(missing.status).toBe(422);
      expect(ApiErrorResponseSchema.parse(missing.body)).toMatchObject({
        code: "VALIDATION_ERROR",
        errors: [{ field: "localityId" }],
      });

      const locality = await localityId("Paraná", "Entre Ríos");
      for (const bad of [
        { localityId: "no-es-uuid", name: "Barrio" },
        { localityId: locality, name: "x" },
        { localityId: locality, name: "a".repeat(81) },
        { localityId: locality },
        { name: "Barrio" },
      ]) {
        expect((await create(a, bad)).status, JSON.stringify(bad)).toBe(422);
      }
      expect(await q(`SELECT 1 FROM "Neighborhood"`)).toHaveLength(0);
      expect(
        await q(
          `SELECT 1 FROM "OutboxJob" WHERE "type" = 'admin_alert' AND "payload" ? 'neighborhoodId'`,
        ),
      ).toHaveLength(0);
    });

    it("cuota: con 50 pendientes propios el siguiente es 409 CONFLICT y no deja nada; los de otro tenant no cuentan", async () => {
      const locality = await localityId("Paraná", "Entre Ríos");
      for (let i = 0; i < 50; i += 1) {
        await insertNeighborhood({
          localityId: locality,
          name: `Pendiente ${String(i)}`,
          slug: `pendiente-${String(i)}`,
          status: "pending_review",
          tenantId: h.seed.a.id,
        });
      }
      const a = await signIn(h.passwords.ownerA);
      const over = await create(a, { localityId: locality, name: "Uno de mas" });
      expect(over.status).toBe(409);
      expect(ApiErrorResponseSchema.parse(over.body).code).toBe("CONFLICT");
      expect(await q(`SELECT 1 FROM "Neighborhood" WHERE "name" = 'Uno de mas'`)).toHaveLength(0);
      expect(
        await q(
          `SELECT 1 FROM "OutboxJob" WHERE "type" = 'admin_alert' AND "payload" ? 'neighborhoodId'`,
        ),
      ).toHaveLength(0);

      // Repetir un pendiente existente no choca con la cuota: devuelve el existente.
      const existing = await create(a, { localityId: locality, name: "pendiente 7" });
      expect(existing.status).toBe(200);

      // B tiene su propia cuota.
      const b = await signIn(h.passwords.ownerB);
      expect((await create(b, { localityId: locality, name: "Uno de B" })).status).toBe(201);
    });

    it("rate limit: el usuario que supera las altas por hora recibe 429 con Retry-After; otro usuario no", async () => {
      const locality = await localityId("Paraná", "Entre Ríos");
      const owner = await signIn(h.passwords.ownerA);
      for (let i = 0; i < 10; i += 1) {
        expect(
          (await create(owner, { localityId: locality, name: `Alta ${String(i)}` })).status,
        ).toBe(201);
      }
      const limited = await create(owner, { localityId: locality, name: "Alta once" });
      expect(limited.status).toBe(429);
      expect(ApiErrorResponseSchema.parse(limited.body).code).toBe("RATE_LIMITED");
      expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
      expect(await q(`SELECT 1 FROM "Neighborhood" WHERE "name" = 'Alta once'`)).toHaveLength(0);

      // Otro usuario del mismo tenant tiene su propio cupo por usuario (el del tenant es 20 por hora).
      const agent = await signIn(h.passwords.agentA);
      expect((await create(agent, { localityId: locality, name: "Alta del agente" })).status).toBe(
        201,
      );
    });

    it("cualquier rol del tenant puede proponer un barrio (D10); sin token 401", async () => {
      const locality = await localityId("Paraná", "Entre Ríos");
      const agent = await signIn(h.passwords.agentA);
      expect(
        (await create(agent, { localityId: locality, name: "Barrio del Agente" })).status,
      ).toBe(201);
      const anon = await request(h.app)
        .post("/api/v1/catalog/neighborhoods")
        .send({ localityId: locality, name: "Sin sesion" });
      expect(anon.status).toBe(401);
    });

    it("dos altas simultaneas del mismo nombre: una crea y la otra devuelve el existente, sin 500", async () => {
      const locality = await localityId("Paraná", "Entre Ríos");
      const owner = await signIn(h.passwords.ownerA);
      const [one, two] = await Promise.all([
        create(owner, { localityId: locality, name: "Barrio Carrera" }),
        create(owner, { localityId: locality, name: "Barrio Carrera" }),
      ]);
      expect([one.status, two.status].sort()).toEqual([200, 201]);
      expect(CreateEnvelope.parse(one.body).data!.neighborhood.id).toBe(
        CreateEnvelope.parse(two.body).data!.neighborhood.id,
      );
      expect(await q(`SELECT 1 FROM "Neighborhood"`)).toHaveLength(1);
    });
  });

  describe("GET /catalog/property-types, /amenities y /room-types", () => {
    it.each([
      ["property-types", PropertyTypeDtoSchema, "PropertyType"],
      ["amenities", AmenityDtoSchema, "Amenity"],
      ["room-types", RoomTypeDtoSchema, "RoomType"],
    ] as const)(
      "%s: lista ordenada, con contrato, para todos los roles; 401 sin token",
      async (path, schema, table) => {
        const total = (await q(`SELECT count(*)::int AS n FROM "${table}"`))[0].n as number;
        expect(total).toBeGreaterThan(0);
        for (const credential of [h.passwords.ownerA, h.passwords.agentA, h.passwords.ownerB]) {
          const res = await request(h.app)
            .get(`/api/v1/catalog/${path}`)
            .set(as(await signIn(credential)));
          expect(res.status).toBe(200);
          expect(res.headers["cache-control"]).toBe("private, no-store");
          const items = apiSuccessSchema(z.array(schema)).parse(res.body).data!;
          expect(items).toHaveLength(total);
          const names = items.map((i) => i.name);
          expect(names).toEqual(
            [...names].sort((x, y) =>
              x
                .normalize("NFD")
                .replace(/\p{M}/gu, "")
                .toLowerCase()
                .localeCompare(y.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase()),
            ),
          );
        }
        const anon = await request(h.app).get(`/api/v1/catalog/${path}`);
        expect(anon.status).toBe(401);
      },
    );
  });
});
