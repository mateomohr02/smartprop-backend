import {
  ApiErrorResponseSchema,
  PropertyDtoSchema,
  PropertyListItemDtoSchema,
  apiSuccessSchema,
  paginatedSchema,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";
import {
  prepareInventoryWorld,
  UUID_NOT_FOUND,
  type InventoryWorld,
} from "../../test-utils/inventory-fixtures.js";

const PropertyEnvelope = apiSuccessSchema(PropertyDtoSchema);
const PropertyPageEnvelope = apiSuccessSchema(paginatedSchema(PropertyListItemDtoSchema));

/**
 * Modulo `property` (M3-03): CRUD de inmuebles, duplicar y validacion contra el catalogo. Postgres real con RLS
 * (rol `app`), dos tenants (A y B). Cada prueba parte de una base recien sembrada.
 */
describe("modulo property: /properties (D12, D10, D9)", () => {
  let h: AuthHarness;
  let w: InventoryWorld;
  beforeAll(async () => {
    h = await startAuthHarness();
  }, 240_000);
  beforeEach(async () => {
    await h.reset();
    w = await prepareInventoryWorld(h);
  });
  afterAll(async () => {
    await h?.close();
  });

  const parse = (res: request.Response) => PropertyEnvelope.parse(res.body).data;
  const fail = (res: request.Response) => ApiErrorResponseSchema.parse(res.body);
  const fieldsOf = (res: request.Response): string[] =>
    (fail(res).status === "fail"
      ? ((res.body as { errors?: { field: string }[] }).errors ?? [])
      : []
    ).map((e) => e.field);

  describe("POST /properties", () => {
    it("crea el inmueble (201) con su DTO: ubicacion exacta, comodidades y ambientes; respeta el contrato", async () => {
      const res = await w.post("ownerA", "/api/v1/properties", w.propertyBody());
      expect(res.status).toBe(201);
      expect(res.headers["cache-control"]).toBe("private, no-store");
      const dto = parse(res);
      expect(dto.address).toBe("Av. Rivadavia 1234");
      expect(dto.geo).toEqual({ lat: -31.74, lng: -60.52 });
      expect(dto.locality?.name).toBe("Oro Verde");
      expect(dto.propertyType.id).toBe(w.catalog.propertyTypeId);
      expect(dto.amenities.map((a) => a.id)).toEqual([w.catalog.amenityId]);
      expect(dto.roomDetails).toHaveLength(1);
      expect(dto.roomDetails[0]!.quantity).toBe(3);
      expect(dto.media).toEqual([]);
      expect(dto.listings).toEqual([]);
      expect(JSON.stringify(res.body)).not.toContain(w.tenantId.a);
    });

    it("el agente tambien carga (D10: todos los roles cargan y editan)", async () => {
      expect((await w.post("agentA", "/api/v1/properties", w.propertyBody())).status).toBe(201);
    });

    it("nunca acepta `id`, `tenantId` ni `createdAt` del body", async () => {
      const res = await w.post(
        "ownerA",
        "/api/v1/properties",
        w.propertyBody({
          id: UUID_NOT_FOUND,
          tenantId: w.tenantId.b,
          createdAt: "2000-01-01T00:00:00.000Z",
        }),
      );
      expect(res.status).toBe(201);
      const dto = parse(res);
      expect(dto.id).not.toBe(UUID_NOT_FOUND);
      const [row] = await w.q<{ tenantId: string; createdAt: Date }>(
        `SELECT "tenantId", "createdAt" FROM "Property" WHERE "id" = $1`,
        [dto.id],
      );
      expect(row!.tenantId).toBe(w.tenantId.a);
      expect(row!.createdAt.getFullYear()).toBeGreaterThan(2020);
      expect(await w.q(`SELECT 1 FROM "Property" WHERE "id" = $1`, [UUID_NOT_FOUND])).toHaveLength(
        0,
      );
    });

    it("sin token responde 401", async () => {
      const res = await request(h.app).post("/api/v1/properties").send(w.propertyBody());
      expect(res.status).toBe(401);
    });

    it("body invalido: 422 con el detalle por campo", async () => {
      const res = await w.post("ownerA", "/api/v1/properties", {
        address: "x",
        coveredM2: 200,
        totalM2: 100,
        geo: { lat: 10, lng: 10 },
      });
      expect(res.status).toBe(422);
      expect(fail(res).status).toBe("fail");
      expect(fieldsOf(res)).toEqual(
        expect.arrayContaining(["propertyTypeId", "address", "geo.lat", "geo.lng"]),
      );
      const covered = await w.post(
        "ownerA",
        "/api/v1/properties",
        w.propertyBody({ coveredM2: 200, totalM2: 100 }),
      );
      expect(covered.status).toBe(422);
      expect(fieldsOf(covered)).toEqual(["coveredM2"]);
    });

    it("valida contra el catalogo: tipo, localidad, comodidad y ambiente deben existir (422 con todos los campos)", async () => {
      const res = await w.post(
        "ownerA",
        "/api/v1/properties",
        w.propertyBody({
          propertyTypeId: UUID_NOT_FOUND,
          localityId: UUID_NOT_FOUND,
          amenityIds: [UUID_NOT_FOUND],
          roomDetails: [{ roomTypeId: UUID_NOT_FOUND, quantity: 1 }],
        }),
      );
      expect(res.status).toBe(422);
      expect(fieldsOf(res).sort()).toEqual(
        ["amenityIds", "localityId", "propertyTypeId", "roomDetails"].sort(),
      );
      expect(
        await w.q(
          `SELECT 1 FROM "Property" WHERE "tenantId" = $1 AND "address" = 'Av. Rivadavia 1234'`,
          [w.tenantId.a],
        ),
      ).toHaveLength(0);
    });

    it("el barrio debe ser de la localidad del inmueble y exige localidad", async () => {
      const barrio = await w.insertNeighborhood({
        localityId: w.geo.otherLocalityId,
        name: "Barrio Centro",
        slug: "barrio-centro",
        status: "approved",
      });
      const other = await w.post(
        "ownerA",
        "/api/v1/properties",
        w.propertyBody({ neighborhoodId: barrio }),
      );
      expect(other.status).toBe(422);
      expect(fieldsOf(other)).toEqual(["neighborhoodId"]);
      const noLocality = await w.post(
        "ownerA",
        "/api/v1/properties",
        w.propertyBody({ localityId: null, neighborhoodId: barrio }),
      );
      expect(noLocality.status).toBe(422);
      expect(fieldsOf(noLocality)).toEqual(["neighborhoodId"]);
      const ok = await w.post(
        "ownerA",
        "/api/v1/properties",
        w.propertyBody({ localityId: w.geo.otherLocalityId, neighborhoodId: barrio }),
      );
      expect(ok.status).toBe(201);
      expect(parse(ok).neighborhood).toEqual({ id: barrio, name: "Barrio Centro" });
    });

    it("un barrio pendiente de OTRO tenant responde igual que uno inexistente (sin oraculo de existencia)", async () => {
      const pendingOfB = await w.insertNeighborhood({
        localityId: w.geo.localityId,
        name: "Barrio Reservado B",
        slug: "barrio-reservado-b",
        status: "pending_review",
        tenant: "b",
      });
      const foreign = await w.post(
        "ownerA",
        "/api/v1/properties",
        w.propertyBody({ neighborhoodId: pendingOfB }),
      );
      const missing = await w.post(
        "ownerA",
        "/api/v1/properties",
        w.propertyBody({ neighborhoodId: UUID_NOT_FOUND }),
      );
      expect(foreign.status).toBe(422);
      expect(foreign.status).toBe(missing.status);
      expect(foreign.body).toEqual(missing.body);
      expect(JSON.stringify(foreign.body)).not.toContain(pendingOfB);
    });

    it("un barrio pendiente PROPIO se puede usar de inmediato (D9)", async () => {
      const own = await w.insertNeighborhood({
        localityId: w.geo.localityId,
        name: "Barrio Nuevo A",
        slug: "barrio-nuevo-a",
        status: "pending_review",
        tenant: "a",
      });
      const res = await w.post(
        "agentA",
        "/api/v1/properties",
        w.propertyBody({ neighborhoodId: own }),
      );
      expect(res.status, res.text).toBe(201);
      expect(parse(res).neighborhood?.id).toBe(own);
    });

    it("deja AuditLog sin direccion ni coordenadas: solo ids y campos", async () => {
      const dto = parse(await w.post("ownerA", "/api/v1/properties", w.propertyBody()));
      const rows = await w.q<{ action: string; userId: string; tenantId: string }>(
        `SELECT * FROM "AuditLog" WHERE "entity" = 'Property' AND "entityId" = $1`,
        [dto.id],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: "property.create",
        userId: w.userId.ownerA,
        tenantId: w.tenantId.a,
      });
      const text = JSON.stringify(rows);
      for (const secret of ["Rivadavia", "-31.74", "-60.52", "lat", "lng", "address"]) {
        expect(text).not.toContain(secret);
      }
    });

    it("limita las escrituras por usuario (429)", async () => {
      const limited = h.build({}, undefined, { inventory: { writePerUserPerMinute: 2 } });
      const post = () =>
        request(limited.app).post("/api/v1/properties").set(w.as("ownerA")).send(w.propertyBody());
      expect((await post()).status).toBe(201);
      expect((await post()).status).toBe(201);
      const blocked = await post();
      expect(blocked.status).toBe(429);
      expect(blocked.headers["retry-after"]).toBeDefined();
      // El limite es por usuario: otro usuario del mismo tenant sigue pudiendo.
      const other = await request(limited.app)
        .post("/api/v1/properties")
        .set(w.as("adminA"))
        .send(w.propertyBody());
      expect(other.status).toBe(201);
    });
  });

  describe("GET /properties", () => {
    it("lista paginada: tope de pagina, totales y ningun dato de otro tenant", async () => {
      for (let i = 0; i < 3; i += 1)
        await w.createProperty("ownerA", { address: `Calle Larga ${String(100 + i)}` });
      const bProperty = await w.createProperty("ownerB", { address: "Calle Larga 999" });
      const res = await w.get("ownerA", "/api/v1/properties?pageSize=2&page=1");
      expect(res.status).toBe(200);
      const page = PropertyPageEnvelope.parse(res.body).data;
      expect(page.items).toHaveLength(2);
      expect(page.total).toBe(4); // 3 nuevos + el sembrado
      expect(page.totalPages).toBe(2);
      const all = PropertyPageEnvelope.parse(
        (await w.get("ownerA", "/api/v1/properties?pageSize=100")).body,
      ).data;
      expect(all.items.map((i) => i.id)).not.toContain(bProperty);
      expect(all.items.map((i) => i.id)).toContain(h.seed.a.propertyId);
      expect(all.items.map((i) => i.id)).not.toContain(h.seed.b.propertyId);
      expect(JSON.stringify(all)).not.toContain("Calle Larga 999");
    });

    it("pageSize mayor al tope (100) es 422", async () => {
      const res = await w.get("ownerA", "/api/v1/properties?pageSize=101");
      expect(res.status).toBe(422);
    });

    it("filtra por tipo y localidad", async () => {
      const apt = await w.createProperty("ownerA", {
        propertyTypeId: w.catalog.otherPropertyTypeId,
        localityId: w.geo.otherLocalityId,
        address: "Calle Filtro 1",
      });
      const byType = PropertyPageEnvelope.parse(
        (
          await w.get(
            "ownerA",
            `/api/v1/properties?propertyTypeId=${w.catalog.otherPropertyTypeId}`,
          )
        ).body,
      ).data;
      expect(byType.items.map((i) => i.id)).toEqual([apt]);
      const byLocality = PropertyPageEnvelope.parse(
        (await w.get("ownerA", `/api/v1/properties?localityId=${w.geo.otherLocalityId}`)).body,
      ).data;
      expect(byLocality.items.map((i) => i.id)).toEqual([apt]);
    });

    it("busca por direccion sin importar acentos, mayusculas ni errores de tipeo", async () => {
      const id = await w.createProperty("ownerA", { address: "Avenida José Hernández 55" });
      const search = async (q: string) =>
        PropertyPageEnvelope.parse(
          (await w.get("ownerA", `/api/v1/properties?q=${encodeURIComponent(q)}`)).body,
        ).data.items.map((i) => i.id);
      expect(await search("jose hernandez")).toContain(id);
      expect(await search("HERNANDEZ")).toContain(id);
      expect(await search("hernandes")).toContain(id);
      expect(await search("55")).toContain(id);
      expect(await search("zzzzzz")).toEqual([]);
    });

    it("la busqueda no cruza tenants: la direccion de B no aparece para A", async () => {
      await w.createProperty("ownerB", { address: "Calle Secreta de B 777" });
      const page = PropertyPageEnvelope.parse(
        (await w.get("ownerA", "/api/v1/properties?q=secreta")).body,
      ).data;
      expect(page.items).toEqual([]);
    });

    it("ordena por fecha en ambos sentidos", async () => {
      const first = await w.createProperty("ownerA", { address: "Calle Orden 1" });
      const second = await w.createProperty("ownerA", { address: "Calle Orden 2" });
      const asc = PropertyPageEnvelope.parse(
        (await w.get("ownerA", "/api/v1/properties?q=orden&sort=createdAt&order=asc")).body,
      ).data.items.map((i) => i.id);
      expect(asc).toEqual([first, second]);
      const desc = PropertyPageEnvelope.parse(
        (await w.get("ownerA", "/api/v1/properties?q=orden&sort=createdAt&order=desc")).body,
      ).data.items.map((i) => i.id);
      expect(desc).toEqual([second, first]);
    });

    it("incluye la miniatura de portada y el resumen de publicaciones", async () => {
      const id = await w.createProperty("ownerA", { address: "Calle Portada 1" });
      await w.addImage("a", id);
      const listing = await w.createListing("ownerA", id);
      const row = PropertyPageEnvelope.parse(
        (await w.get("ownerA", "/api/v1/properties?q=portada")).body,
      ).data.items[0]!;
      expect(row.coverThumbnailUrl).toContain("/image/upload/");
      expect(row.listings).toEqual([
        expect.objectContaining({
          id: listing,
          operation: "sale",
          status: "draft",
          title: "Casa luminosa con patio y pileta",
        }),
      ]);
    });
  });

  describe("GET /properties/:id", () => {
    it("devuelve el inmueble con medios, portada y publicaciones; contrato validado", async () => {
      const id = await w.createProperty("ownerA");
      const first = await w.addImage("a", id, { position: 0 });
      await w.addImage("a", id, { position: 1 });
      const listing = await w.createListing("ownerA", id);
      const res = await w.get("agentA", `/api/v1/properties/${id}`);
      expect(res.status).toBe(200);
      const dto = parse(res);
      expect(dto.media).toHaveLength(2);
      expect(dto.media.filter((m) => m.isCover).map((m) => m.id)).toEqual([first]);
      expect(dto.media[0]!.url).toContain(dto.media[0]!.cloudinaryId);
      expect(dto.listings.map((l) => l.id)).toEqual([listing]);
    });

    it("un inmueble de otro tenant responde 404, igual que uno inexistente", async () => {
      const foreign = await w.get("ownerA", `/api/v1/properties/${h.seed.b.propertyId}`);
      const missing = await w.get("ownerA", `/api/v1/properties/${UUID_NOT_FOUND}`);
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(JSON.stringify(foreign.body)).not.toContain(h.seed.b.propertyId);
    });

    it("un id que no es UUID es 404", async () => {
      expect((await w.get("ownerA", "/api/v1/properties/no-es-uuid")).status).toBe(404);
    });
  });

  describe("PUT /properties/:id", () => {
    it("reemplaza los datos, las comodidades y los ambientes por completo; borra la geo con null", async () => {
      const id = await w.createProperty("ownerA");
      const res = await w.put(
        "agentA",
        `/api/v1/properties/${id}`,
        w.propertyBody({
          address: "Calle Nueva 456",
          geo: null,
          bedrooms: null,
          amenityIds: [w.catalog.otherAmenityId],
          roomDetails: [{ roomTypeId: w.catalog.otherRoomTypeId, quantity: 2 }],
          localityId: w.geo.otherLocalityId,
        }),
      );
      expect(res.status).toBe(200);
      const dto = parse(res);
      expect(dto.address).toBe("Calle Nueva 456");
      expect(dto.geo).toBeNull();
      expect(dto.bedrooms).toBeNull();
      expect(dto.locality?.id).toBe(w.geo.otherLocalityId);
      expect(dto.amenities.map((a) => a.id)).toEqual([w.catalog.otherAmenityId]);
      expect(dto.roomDetails.map((r) => r.roomType.id)).toEqual([w.catalog.otherRoomTypeId]);
      const rows = await w.q(`SELECT "lat","lng" FROM "Property" WHERE "id" = $1`, [id]);
      expect(rows[0]).toEqual({ lat: null, lng: null });
    });

    it("un inmueble de otro tenant es 404 y no se modifica (B intacto)", async () => {
      const before = await w.q(`SELECT * FROM "Property" WHERE "id" = $1`, [h.seed.b.propertyId]);
      const res = await w.put(
        "ownerA",
        `/api/v1/properties/${h.seed.b.propertyId}`,
        w.propertyBody({ address: "Hackeada 1" }),
      );
      expect(res.status).toBe(404);
      expect(await w.q(`SELECT * FROM "Property" WHERE "id" = $1`, [h.seed.b.propertyId])).toEqual(
        before,
      );
    });

    it("valida el catalogo tambien al editar (422) y no cambia nada", async () => {
      const id = await w.createProperty("ownerA");
      const res = await w.put(
        "ownerA",
        `/api/v1/properties/${id}`,
        w.propertyBody({ localityId: UUID_NOT_FOUND }),
      );
      expect(res.status).toBe(422);
      expect(fieldsOf(res)).toEqual(["localityId"]);
    });

    it("ignora id y tenantId del body", async () => {
      const id = await w.createProperty("ownerA");
      const res = await w.put(
        "ownerA",
        `/api/v1/properties/${id}`,
        w.propertyBody({ id: UUID_NOT_FOUND, tenantId: w.tenantId.b }),
      );
      expect(res.status).toBe(200);
      expect(parse(res).id).toBe(id);
      const [row] = await w.q<{ tenantId: string }>(
        `SELECT "tenantId" FROM "Property" WHERE "id" = $1`,
        [id],
      );
      expect(row!.tenantId).toBe(w.tenantId.a);
    });

    it("AuditLog con los NOMBRES de campos modificados, sin direccion ni coordenadas", async () => {
      const id = await w.createProperty("ownerA");
      await w.put(
        "ownerA",
        `/api/v1/properties/${id}`,
        w.propertyBody({ address: "Calle Distinta 9", bedrooms: 5 }),
      );
      const rows = await w.q<{ after: { fields: string[] } }>(
        `SELECT "after" FROM "AuditLog" WHERE "entityId" = $1 AND "action" = 'property.update'`,
        [id],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.after.fields.sort()).toEqual(["address", "bedrooms"]);
      const text = JSON.stringify(rows);
      expect(text).not.toContain("Calle Distinta");
      expect(text).not.toContain("-31.74");
    });

    it("encola UNA revalidacion por publicacion viva, solo con IDs; ninguna si solo hay borradores (L08)", async () => {
      const { propertyId, listingId } = await w.publishableListing("ownerA");
      // Con solo un borrador no se encola nada.
      await w.put(
        "ownerA",
        `/api/v1/properties/${propertyId}`,
        w.propertyBody({ address: "Calle Borrador 1" }),
      );
      const jobs = () =>
        w.q<{ payload: Record<string, string>; idempotencyKey: string; tenantId: string }>(
          `SELECT "payload","idempotencyKey","tenantId" FROM "OutboxJob"
           WHERE "type" = 'revalidate' AND "payload"->>'propertyId' = $1`,
          [propertyId],
        );
      expect(await jobs()).toHaveLength(0);

      expect(
        (await w.post("ownerA", `/api/v1/listings/${listingId}/transition`, { to: "published" }))
          .status,
      ).toBe(200);
      const afterPublish = (await jobs()).length;
      await w.put(
        "ownerA",
        `/api/v1/properties/${propertyId}`,
        w.propertyBody({ address: "Calle Publicada 2" }),
      );
      const all = await jobs();
      expect(all).toHaveLength(afterPublish + 1);
      const job = all.find((j) => j.payload.event === "property.updated")!;
      expect(Object.keys(job.payload).sort()).toEqual(["event", "listingId", "propertyId"]);
      expect(job.payload.listingId).toBe(listingId);
      expect(job.tenantId).toBe(w.tenantId.a);
      expect(JSON.stringify(job)).not.toContain("Calle");

      // Una edicion sin cambios no encola nada.
      await w.put(
        "ownerA",
        `/api/v1/properties/${propertyId}`,
        w.propertyBody({ address: "Calle Publicada 2" }),
      );
      expect(await jobs()).toHaveLength(afterPublish + 1);
    });
  });

  describe("DELETE /properties/:id", () => {
    it("owner y admin eliminan un inmueble sin publicaciones; deja AuditLog", async () => {
      const a = await w.createProperty("ownerA");
      const b = await w.createProperty("ownerA");
      expect((await w.del("ownerA", `/api/v1/properties/${a}`)).status).toBe(200);
      expect((await w.del("adminA", `/api/v1/properties/${b}`)).status).toBe(200);
      expect(await w.q(`SELECT 1 FROM "Property" WHERE "id" = ANY($1)`, [[a, b]])).toHaveLength(0);
      const audit = await w.q(
        `SELECT 1 FROM "AuditLog" WHERE "action" = 'property.delete' AND "entityId" = $1`,
        [a],
      );
      expect(audit).toHaveLength(1);
    });

    it("el agente no puede eliminar (403) y el inmueble sigue", async () => {
      const id = await w.createProperty("agentA");
      const res = await w.del("agentA", `/api/v1/properties/${id}`);
      expect(res.status).toBe(403);
      expect(await w.q(`SELECT 1 FROM "Property" WHERE "id" = $1`, [id])).toHaveLength(1);
    });

    it("con publicaciones responde 409 y no borra nada", async () => {
      const id = await w.createProperty("ownerA");
      await w.createListing("ownerA", id);
      const res = await w.del("ownerA", `/api/v1/properties/${id}`);
      expect(res.status).toBe(409);
      expect(fail(res).status === "fail" && (res.body as { code: string }).code).toBe("CONFLICT");
      expect(await w.q(`SELECT 1 FROM "Property" WHERE "id" = $1`, [id])).toHaveLength(1);
    });

    it("de otro tenant: 404 igual que inexistente; B intacto", async () => {
      const foreign = await w.del("ownerA", `/api/v1/properties/${h.seed.b.propertyId}`);
      const missing = await w.del("ownerA", `/api/v1/properties/${UUID_NOT_FOUND}`);
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(
        await w.q(`SELECT 1 FROM "Property" WHERE "id" = $1`, [h.seed.b.propertyId]),
      ).toHaveLength(1);
    });
  });

  describe("POST /properties/:id/duplicate", () => {
    it("copia el inmueble sin fotos y la publicacion como BORRADOR con slug nuevo, historial y sin destacada", async () => {
      const { propertyId, listingId } = await w.publishableListing("ownerA");
      await w.put("ownerA", `/api/v1/listings/${listingId}`, {
        priceAmount: 15_000_000,
        priceCurrency: "USD",
        priceVisible: true,
        isFeatured: true,
        agentId: w.userId.agentA,
      });
      expect(
        (await w.post("ownerA", `/api/v1/listings/${listingId}/transition`, { to: "published" }))
          .status,
      ).toBe(200);

      const res = await w.post("agentA", `/api/v1/properties/${propertyId}/duplicate`, {});
      expect(res.status).toBe(201);
      const copy = parse(res);
      expect(copy.id).not.toBe(propertyId);
      expect(copy.address).toBe("Av. Rivadavia 1234");
      expect(copy.geo).toEqual({ lat: -31.74, lng: -60.52 });
      expect(copy.media).toEqual([]);
      expect(copy.amenities).toHaveLength(1);
      expect(copy.roomDetails).toHaveLength(1);
      expect(copy.listings).toHaveLength(1);
      expect(copy.listings[0]).toMatchObject({
        status: "draft",
        operation: "sale",
        priceAmount: 15_000_000,
      });

      const detail = (await w.get("ownerA", `/api/v1/listings/${copy.listings[0]!.id}`)).body as {
        data: {
          isFeatured: boolean;
          agent: { id: string } | null;
          translations: { slug: string }[];
          history: { from: string | null; to: string }[];
          publishedAt: string | null;
        };
      };
      expect(detail.data.isFeatured).toBe(false);
      expect(detail.data.agent?.id).toBe(w.userId.agentA);
      expect(detail.data.publishedAt).toBeNull();
      expect(detail.data.translations[0]!.slug).toBe("casa-luminosa-con-patio-y-pileta-2");
      expect(detail.data.history).toMatchObject([{ from: null, to: "draft" }]);
      // Los borradores no son publicos: no hay revalidacion para la copia.
      expect(
        await w.q(`SELECT 1 FROM "OutboxJob" WHERE "payload"->>'listingId' = $1`, [
          copy.listings[0]!.id,
        ]),
      ).toHaveLength(0);
      // El original no cambio.
      expect(
        parse(await w.get("ownerA", `/api/v1/properties/${propertyId}`)).listings[0]!.status,
      ).toBe("published");
    });

    it("includeListing=false copia solo el inmueble", async () => {
      const { propertyId } = await w.publishableListing("ownerA");
      const copy = parse(
        await w.post("ownerA", `/api/v1/properties/${propertyId}/duplicate`, {
          includeListing: false,
        }),
      );
      expect(copy.listings).toEqual([]);
    });

    it("no copia el agente si ya no esta activo", async () => {
      const { propertyId, listingId } = await w.publishableListing("ownerA");
      await w.put("ownerA", `/api/v1/listings/${listingId}`, {
        priceAmount: 1000,
        priceCurrency: "USD",
        priceVisible: true,
        isFeatured: false,
        agentId: w.userId.agentA,
      });
      await w.q(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [w.userId.agentA]);
      const copy = parse(await w.post("ownerA", `/api/v1/properties/${propertyId}/duplicate`, {}));
      const detail = (await w.get("ownerA", `/api/v1/listings/${copy.listings[0]!.id}`)).body as {
        data: { agent: unknown };
      };
      expect(detail.data.agent).toBeNull();
    });

    it("copyMedia=true responde 422 (lo completa M3-04) y no crea nada", async () => {
      const before = await w.q(`SELECT count(*)::int AS n FROM "Property" WHERE "tenantId" = $1`, [
        w.tenantId.a,
      ]);
      const res = await w.post("ownerA", `/api/v1/properties/${h.seed.a.propertyId}/duplicate`, {
        copyMedia: true,
      });
      expect(res.status).toBe(422);
      expect(fieldsOf(res)).toEqual(["copyMedia"]);
      expect(
        await w.q(`SELECT count(*)::int AS n FROM "Property" WHERE "tenantId" = $1`, [
          w.tenantId.a,
        ]),
      ).toEqual(before);
    });

    it("de otro tenant: 404 y B intacto", async () => {
      const res = await w.post("ownerA", `/api/v1/properties/${h.seed.b.propertyId}/duplicate`, {});
      expect(res.status).toBe(404);
      expect(
        await w.q(`SELECT count(*)::int AS n FROM "Property" WHERE "tenantId" = $1`, [
          w.tenantId.b,
        ]),
      ).toEqual([{ n: 1 }]);
    });
  });
});
