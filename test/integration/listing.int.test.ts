import {
  ApiErrorResponseSchema,
  ListingDtoSchema,
  ListingListItemDtoSchema,
  apiSuccessSchema,
  paginatedSchema,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ListingDetailDtoSchema } from "../../src/modules/listing/listing.dto.js";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";
import {
  prepareInventoryWorld,
  UUID_NOT_FOUND,
  type InventoryWorld,
} from "../../test-utils/inventory-fixtures.js";

const ListingEnvelope = apiSuccessSchema(ListingDtoSchema);
const DetailEnvelope = apiSuccessSchema(ListingDetailDtoSchema);
const PageEnvelope = apiSuccessSchema(paginatedSchema(ListingListItemDtoSchema));

const TITLE = "Casa luminosa con patio y pileta";
const SLUG = "casa-luminosa-con-patio-y-pileta";

/**
 * Modulo `listing` (M3-03): alta, listado, detalle, edicion y baja de borradores de publicaciones, slugs por
 * idioma y una sola publicacion viva por inmueble y operacion. Las transiciones de L02 estan en
 * `listing-transitions.int.test.ts`. Postgres real con RLS (rol `app`), dos tenants (A y B).
 */
describe("modulo listing: /listings (D12, D10, D15)", () => {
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

  const parse = (res: request.Response) => ListingEnvelope.parse(res.body).data;
  const detail = (res: request.Response) => DetailEnvelope.parse(res.body).data;
  const fail = (res: request.Response) => ApiErrorResponseSchema.parse(res.body);
  const codeOf = (res: request.Response): string | undefined =>
    (res.body as { code?: string }).code;
  const fieldsOf = (res: request.Response): string[] =>
    ((res.body as { errors?: { field: string }[] }).errors ?? []).map((e) => e.field);
  const slugsOf = async (listingId: string): Promise<Record<string, string>> =>
    Object.fromEntries(
      (
        await w.q<{ locale: string; slug: string }>(
          `SELECT "locale","slug" FROM "ListingTranslation" WHERE "listingId" = $1`,
          [listingId],
        )
      ).map((row) => [row.locale, row.slug]),
    );
  const jobs = (listingId: string) =>
    w.q<{ payload: Record<string, string>; tenantId: string }>(
      `SELECT "payload","tenantId" FROM "OutboxJob" WHERE "type" = 'revalidate' AND "payload"->>'listingId' = $1`,
      [listingId],
    );
  const close = async (listingId: string, user: "ownerA" | "adminA" = "ownerA") => {
    h.clock.advance(1000);
    expect(
      (await w.post(user, `/api/v1/listings/${listingId}/transition`, { to: "published" })).status,
    ).toBe(200);
    h.clock.advance(1000);
    expect(
      (
        await w.post(user, `/api/v1/listings/${listingId}/transition`, {
          to: "closed",
          reason: "sold",
        })
      ).status,
    ).toBe(200);
  };

  describe("POST /listings", () => {
    it("crea un borrador (201) con slug, historial de creacion y contrato valido; sin tenantId en la respuesta", async () => {
      const propertyId = await w.createProperty("agentA");
      const res = await w.post("agentA", "/api/v1/listings", w.listingBody(propertyId));
      expect(res.status).toBe(201);
      expect(res.headers["cache-control"]).toBe("private, no-store");
      const dto = parse(res);
      expect(dto).toMatchObject({
        propertyId,
        operation: "sale",
        status: "draft",
        closedReason: null,
        priceAmount: 14_500_000,
        priceCurrency: "USD",
        publishedAt: null,
        daysOnMarket: null,
        agent: null,
      });
      expect(dto.translations).toEqual([
        {
          locale: "es",
          slug: SLUG,
          title: TITLE,
          description: expect.any(String),
          status: "draft",
        },
      ]);
      expect(JSON.stringify(res.body)).not.toContain(w.tenantId.a);
      const history = await w.q(
        `SELECT "fromStatus","toStatus","userId" FROM "ListingStatusHistory" WHERE "listingId" = $1`,
        [dto.id],
      );
      expect(history).toEqual([{ fromStatus: null, toStatus: "draft", userId: w.userId.agentA }]);
    });

    it("nace SIEMPRE como borrador: ignora `status`, `id`, `tenantId`, `publishedAt` y `closedReason` del body", async () => {
      const propertyId = await w.createProperty("ownerA");
      const res = await w.post(
        "ownerA",
        "/api/v1/listings",
        w.listingBody(propertyId, {
          status: "published",
          id: UUID_NOT_FOUND,
          tenantId: w.tenantId.b,
          publishedAt: "2020-01-01T00:00:00.000Z",
          closedReason: "sold",
        }),
      );
      expect(res.status).toBe(201);
      const dto = parse(res);
      expect(dto.status).toBe("draft");
      expect(dto.id).not.toBe(UUID_NOT_FOUND);
      const [row] = await w.q<{ tenantId: string; publishedAt: Date | null }>(
        `SELECT "tenantId","publishedAt" FROM "Listing" WHERE "id" = $1`,
        [dto.id],
      );
      expect(row).toEqual({ tenantId: w.tenantId.a, publishedAt: null });
    });

    it("acepta precio vacio solo como borrador y traduccion solo en espanol; los idiomas extra se guardan", async () => {
      const propertyId = await w.createProperty("ownerA");
      const res = await w.post(
        "ownerA",
        "/api/v1/listings",
        w.listingBody(propertyId, {
          priceAmount: null,
          translations: [
            { locale: "es", title: TITLE, description: "" },
            { locale: "pt", title: "Casa luminosa com patio", description: "Casa bonita" },
          ],
        }),
      );
      expect(res.status).toBe(201);
      const dto = parse(res);
      expect(dto.priceAmount).toBeNull();
      expect(dto.translations.map((t) => t.locale)).toEqual(["es", "pt"]);
    });

    it("sin traduccion en espanol es 422; sin token 401", async () => {
      const propertyId = await w.createProperty("ownerA");
      const res = await w.post(
        "ownerA",
        "/api/v1/listings",
        w.listingBody(propertyId, {
          translations: [{ locale: "pt", title: "Casa", description: "x" }],
        }),
      );
      expect(res.status).toBe(422);
      expect(fieldsOf(res)).toEqual(["translations"]);
      expect((await request(h.app).post("/api/v1/listings").send({})).status).toBe(401);
    });

    it("body invalido (operacion, moneda, precio decimal): 422 por campo", async () => {
      const propertyId = await w.createProperty("ownerA");
      const res = await w.post(
        "ownerA",
        "/api/v1/listings",
        w.listingBody(propertyId, { operation: "venta", priceCurrency: "XXX", priceAmount: 10.5 }),
      );
      expect(res.status).toBe(422);
      expect(fieldsOf(res).sort()).toEqual(["operation", "priceAmount", "priceCurrency"]);
    });

    it("el inmueble de otro tenant o inexistente responde 404 identico (sin oraculo)", async () => {
      const foreign = await w.post(
        "ownerA",
        "/api/v1/listings",
        w.listingBody(h.seed.b.propertyId),
      );
      const missing = await w.post("ownerA", "/api/v1/listings", w.listingBody(UUID_NOT_FOUND));
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(
        await w.q(`SELECT 1 FROM "Listing" WHERE "tenantId" = $1`, [w.tenantId.b]),
      ).toHaveLength(1);
    });

    it("slug unico por tenant e idioma: el segundo titulo igual lleva sufijo -2, el tercero -3 (entre inmuebles y operaciones)", async () => {
      const p1 = await w.createProperty("ownerA");
      const p2 = await w.createProperty("ownerA");
      const first = parse(await w.post("ownerA", "/api/v1/listings", w.listingBody(p1)));
      const second = parse(await w.post("ownerA", "/api/v1/listings", w.listingBody(p2)));
      // Venta y alquiler del MISMO inmueble comparten titulo: el slug de la segunda tambien lleva sufijo.
      const rent = parse(
        await w.post("ownerA", "/api/v1/listings", w.listingBody(p1, { operation: "rent" })),
      );
      expect(first.translations[0]!.slug).toBe(SLUG);
      expect(second.translations[0]!.slug).toBe(`${SLUG}-2`);
      expect(rent.translations[0]!.slug).toBe(`${SLUG}-3`);
    });

    it("el slug es por idioma (el pt no choca con el es) y por tenant (B usa el mismo sin sufijo)", async () => {
      const p1 = await w.createProperty("ownerA");
      const p2 = await w.createProperty("ownerA");
      await w.post("ownerA", "/api/v1/listings", w.listingBody(p1));
      const second = parse(
        await w.post(
          "ownerA",
          "/api/v1/listings",
          w.listingBody(p2, {
            translations: [
              { locale: "es", title: TITLE, description: "" },
              { locale: "pt", title: TITLE, description: "" },
            ],
          }),
        ),
      );
      expect(second.translations.map((t) => [t.locale, t.slug])).toEqual([
        ["es", `${SLUG}-2`],
        ["pt", SLUG],
      ]);
      const pb = await w.createProperty("ownerB");
      const b = parse(await w.post("ownerB", "/api/v1/listings", w.listingBody(pb)));
      expect(b.translations[0]!.slug).toBe(SLUG);
    });

    it("normaliza acentos y simbolos en el slug", async () => {
      const propertyId = await w.createProperty("ownerA");
      const dto = parse(
        await w.post(
          "ownerA",
          "/api/v1/listings",
          w.listingBody(propertyId, {
            translations: [
              { locale: "es", title: "¡Casa Ñandú, única! (2 plantas)", description: "" },
            ],
          }),
        ),
      );
      expect(dto.translations[0]!.slug).toBe("casa-nandu-unica-2-plantas");
    });

    it("dos altas simultaneas con el mismo titulo obtienen slugs distintos (sin 500)", async () => {
      const p1 = await w.createProperty("ownerA");
      const p2 = await w.createProperty("ownerA");
      const [a, b] = await Promise.all([
        w.post("ownerA", "/api/v1/listings", w.listingBody(p1)),
        w.post("adminA", "/api/v1/listings", w.listingBody(p2)),
      ]);
      expect([a.status, b.status]).toEqual([201, 201]);
      const slugs = [parse(a).translations[0]!.slug, parse(b).translations[0]!.slug].sort();
      expect(slugs).toEqual([SLUG, `${SLUG}-2`]);
    });

    it("una sola publicacion viva por inmueble y operacion: la segunda es 409; otra operacion si", async () => {
      const propertyId = await w.createProperty("ownerA");
      await w.createListing("ownerA", propertyId);
      const again = await w.post("ownerA", "/api/v1/listings", w.listingBody(propertyId));
      expect(again.status).toBe(409);
      expect(codeOf(again)).toBe("CONFLICT");
      expect(
        (
          await w.post(
            "ownerA",
            "/api/v1/listings",
            w.listingBody(propertyId, { operation: "rent" }),
          )
        ).status,
      ).toBe(201);
      expect(
        await w.q(`SELECT 1 FROM "Listing" WHERE "propertyId" = $1`, [propertyId]),
      ).toHaveLength(2);
    });

    it("dos altas simultaneas de la misma operacion: una gana y la otra recibe 409 (nunca 500)", async () => {
      const propertyId = await w.createProperty("ownerA");
      const results = await Promise.all([
        w.post("ownerA", "/api/v1/listings", w.listingBody(propertyId)),
        w.post("adminA", "/api/v1/listings", w.listingBody(propertyId)),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(
        await w.q(`SELECT 1 FROM "Listing" WHERE "propertyId" = $1`, [propertyId]),
      ).toHaveLength(1);
    });

    it("tras cerrar una publicacion se puede crear una NUEVA para el mismo inmueble y operacion (D15.2)", async () => {
      const { propertyId, listingId } = await w.publishableListing("ownerA");
      await close(listingId);
      const fresh = await w.post("ownerA", "/api/v1/listings", w.listingBody(propertyId));
      expect(fresh.status).toBe(201);
      expect(parse(fresh).id).not.toBe(listingId);
      // La cerrada conserva su slug (responde 410): el titulo nuevo no lo reutiliza.
      expect(parse(fresh).translations[0]!.slug).toBe(`${SLUG}-2`);
    });

    it("agentId: valido (agente, admin, owner del tenant) o 422 con el MISMO mensaje (de otro tenant, inactivo, inexistente, superadmin)", async () => {
      const propertyId = await w.createProperty("ownerA");
      for (const [i, agent] of (["agentA", "adminA", "ownerA"] as const).entries()) {
        const p = i === 0 ? propertyId : await w.createProperty("ownerA");
        const res = await w.post(
          "ownerA",
          "/api/v1/listings",
          w.listingBody(p, { agentId: w.userId[agent] }),
        );
        expect(res.status).toBe(201);
        expect(parse(res).agent).toEqual({ id: w.userId[agent], name: expect.any(String) });
      }
      const bodies: unknown[] = [];
      for (const bad of [
        w.userId.agentB,
        w.userId.inactiveA,
        UUID_NOT_FOUND,
        h.seed.superadminId,
      ]) {
        const p = await w.createProperty("ownerA");
        const res = await w.post("ownerA", "/api/v1/listings", w.listingBody(p, { agentId: bad }));
        expect(res.status, String(bad)).toBe(422);
        expect(fieldsOf(res)).toEqual(["agentId"]);
        bodies.push(res.body);
        expect(JSON.stringify(res.body)).not.toContain(String(bad));
      }
      expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
    });

    it("un borrador no encola revalidacion; deja AuditLog sin datos del inmueble", async () => {
      const propertyId = await w.createProperty("ownerA");
      const dto = parse(await w.post("ownerA", "/api/v1/listings", w.listingBody(propertyId)));
      expect(await jobs(dto.id)).toHaveLength(0);
      const audit = await w.q(`SELECT * FROM "AuditLog" WHERE "entityId" = $1`, [dto.id]);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ action: "listing.create", userId: w.userId.ownerA });
      expect(JSON.stringify(audit)).not.toContain("Rivadavia");
    });

    it("limita las escrituras por inmobiliaria (429)", async () => {
      // La alta del inmueble tambien cuenta (el contador es del tenant y se comparte entre apps): 3 escrituras.
      const limited = h.build({}, undefined, { inventory: { writePerTenantPerMinute: 3 } });
      const propertyId = await w.createProperty("ownerA");
      const post = (user: "ownerA" | "adminA", operation: string) =>
        request(limited.app)
          .post("/api/v1/listings")
          .set(w.as(user))
          .send(w.listingBody(propertyId, { operation }));
      expect((await post("ownerA", "sale")).status).toBe(201);
      expect((await post("adminA", "rent")).status).toBe(201);
      // El contador es del tenant: ni siquiera otro usuario del mismo tenant pasa.
      const blocked = await post("ownerA", "temporary");
      expect(blocked.status).toBe(429);
      // Otro tenant no se ve afectado.
      const bProperty = await w.createProperty("ownerB");
      expect(
        (
          await request(limited.app)
            .post("/api/v1/listings")
            .set(w.as("ownerB"))
            .send(w.listingBody(bProperty))
        ).status,
      ).toBe(201);
    });
  });

  describe("GET /listings", () => {
    it("lista paginada con el contrato de P2; nunca filas de otro tenant", async () => {
      const p1 = await w.createProperty("ownerA", { address: "Calle Lista 1" });
      const id1 = await w.createListing("ownerA", p1, { agentId: w.userId.agentA });
      await w.addImage("a", p1);
      const pb = await w.createProperty("ownerB", { address: "Calle Lista B" });
      const idB = await w.createListing("ownerB", pb);
      const res = await w.get("agentA", "/api/v1/listings?pageSize=100");
      expect(res.status).toBe(200);
      const page = PageEnvelope.parse(res.body).data;
      expect(page.items.map((i) => i.id)).toContain(id1);
      expect(page.items.map((i) => i.id)).toContain(h.seed.a.listingId);
      expect(page.items.map((i) => i.id)).not.toContain(idB);
      expect(page.items.map((i) => i.id)).not.toContain(h.seed.b.listingId);
      const row = page.items.find((i) => i.id === id1)!;
      expect(row).toMatchObject({
        status: "draft",
        title: TITLE,
        agent: { id: w.userId.agentA },
        locality: { name: "Oro Verde" },
        daysOnMarket: null,
      });
      expect(row.coverThumbnailUrl).toContain("/image/upload/");
      expect(JSON.stringify(page)).not.toContain(w.tenantId.b);
    });

    it("pagina y ordena; el tope de pageSize es 100 (422 si se pasa)", async () => {
      const ids: string[] = [];
      for (let i = 0; i < 3; i += 1) {
        const p = await w.createProperty("ownerA", { address: `Calle Paginada ${String(i)}` });
        ids.push(
          await w.createListing("ownerA", p, {
            priceAmount: 1000 * (i + 1),
            translations: [{ locale: "es", title: `Aviso paginado ${String(i)}`, description: "" }],
          }),
        );
      }
      const res = await w.get(
        "ownerA",
        "/api/v1/listings?q=paginado&pageSize=2&page=2&sort=price&order=asc",
      );
      const page = PageEnvelope.parse(res.body).data;
      expect(page).toMatchObject({ page: 2, pageSize: 2, total: 3, totalPages: 2 });
      expect(page.items.map((i) => i.id)).toEqual([ids[2]]);
      expect((await w.get("ownerA", "/api/v1/listings?pageSize=101")).status).toBe(422);
    });

    it("filtra por estado, operacion, tipo, localidad, agente y texto", async () => {
      const pa = await w.createProperty("ownerA", {
        propertyTypeId: w.catalog.otherPropertyTypeId,
        localityId: w.geo.otherLocalityId,
        address: "Calle Filtro Unica 5",
      });
      const rent = await w.createListing("ownerA", pa, {
        operation: "rent",
        agentId: w.userId.adminA,
        translations: [{ locale: "es", title: "Departamento centrico luminoso", description: "" }],
      });
      const ids = async (query: string): Promise<string[]> =>
        PageEnvelope.parse(
          (await w.get("ownerA", `/api/v1/listings?${query}`)).body,
        ).data.items.map((i) => i.id);
      expect(await ids("operation=rent")).toEqual([rent]);
      expect(await ids(`propertyTypeId=${w.catalog.otherPropertyTypeId}`)).toEqual([rent]);
      expect(await ids(`localityId=${w.geo.otherLocalityId}`)).toEqual([rent]);
      expect(await ids(`agentId=${w.userId.adminA}`)).toEqual([rent]);
      expect(await ids("q=centrico")).toEqual([rent]);
      expect(await ids("q=UNICA")).toEqual([rent]);
      expect(await ids("status=draft")).toEqual([rent]);
      expect(await ids("status=published")).toEqual([h.seed.a.listingId]);
      expect(await ids("q=zzzz")).toEqual([]);
    });

    it("calcula dias en el mercado (null si nunca se publico)", async () => {
      const { listingId } = await w.publishableListing("ownerA");
      h.clock.advance(1000);
      await w.post("ownerA", `/api/v1/listings/${listingId}/transition`, { to: "published" });
      h.clock.advance(3 * 86_400_000);
      const page = PageEnvelope.parse(
        (await w.get("ownerA", `/api/v1/listings?q=luminosa`)).body,
      ).data;
      expect(page.items[0]!.daysOnMarket).toBe(3);
    });
  });

  describe("GET /listings/:id", () => {
    it("devuelve la publicacion con traducciones e historial (de, a, usuario, fecha)", async () => {
      const { listingId } = await w.publishableListing("agentA");
      h.clock.advance(60_000);
      await w.post("agentA", `/api/v1/listings/${listingId}/transition`, { to: "published" });
      h.clock.advance(60_000);
      await w.post("agentA", `/api/v1/listings/${listingId}/transition`, { to: "paused" });
      const res = await w.get("ownerA", `/api/v1/listings/${listingId}`);
      expect(res.status).toBe(200);
      const dto = detail(res);
      expect(dto.status).toBe("paused");
      expect(dto.translations).toHaveLength(1);
      expect(dto.history.map((h2) => [h2.from, h2.to])).toEqual([
        [null, "draft"],
        ["draft", "published"],
        ["published", "paused"],
      ]);
      expect(dto.history[1]!.user).toEqual({ id: w.userId.agentA, name: "Usuario agent a" });
      expect(dto.history.every((entry) => entry.listingId === listingId)).toBe(true);
      expect(new Date(dto.history[2]!.at).getTime()).toBeGreaterThan(
        new Date(dto.history[1]!.at).getTime(),
      );
    });

    it("de otro tenant: 404 identico a uno inexistente; id no UUID: 404", async () => {
      const foreign = await w.get("ownerA", `/api/v1/listings/${h.seed.b.listingId}`);
      const missing = await w.get("ownerA", `/api/v1/listings/${UUID_NOT_FOUND}`);
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(JSON.stringify(foreign.body)).not.toContain(h.seed.b.translationSlug);
      expect((await w.get("ownerA", "/api/v1/listings/nope")).status).toBe(404);
    });
  });

  describe("PUT /listings/:id", () => {
    it("reemplaza los datos comerciales y hace upsert de traducciones: conserva es, agrega pt", async () => {
      const propertyId = await w.createProperty("ownerA");
      const id = await w.createListing("ownerA", propertyId, {
        agentId: w.userId.agentA,
        expensesAmountArs: 50_000,
      });
      const res = await w.put("agentA", `/api/v1/listings/${id}`, {
        priceAmount: 99_000,
        priceCurrency: "EUR",
        priceVisible: false,
        isFeatured: true,
        translations: [
          {
            locale: "pt",
            title: "Casa com piscina",
            description: "Casa linda",
            status: "approved",
          },
        ],
      });
      expect(res.status).toBe(200);
      const dto = parse(res);
      expect(dto).toMatchObject({
        priceAmount: 99_000,
        priceCurrency: "EUR",
        priceVisible: false,
        isFeatured: true,
        expensesAmountArs: null, // reemplazo completo: lo que no viaja se limpia
        agent: null,
        status: "draft",
      });
      expect(dto.translations.map((t) => [t.locale, t.slug, t.status])).toEqual([
        ["es", SLUG, "draft"],
        ["pt", "casa-com-piscina", "approved"],
      ]);
    });

    it("en borrador el slug se regenera si cambia el titulo; en una publicada se CONSERVA (la URL ya pudo indexarse)", async () => {
      const { listingId } = await w.publishableListing("ownerA");
      const edit = (title: string) =>
        w.put("ownerA", `/api/v1/listings/${listingId}`, {
          priceAmount: 14_500_000,
          priceCurrency: "USD",
          priceVisible: true,
          isFeatured: false,
          translations: [
            {
              locale: "es",
              title,
              description:
                "Descripcion suficientemente larga para publicar la casa en el sitio web.",
            },
          ],
        });
      expect((await edit("Titulo nuevo del borrador")).status).toBe(200);
      expect((await slugsOf(listingId)).es).toBe("titulo-nuevo-del-borrador");
      h.clock.advance(1000);
      await w.post("ownerA", `/api/v1/listings/${listingId}/transition`, { to: "published" });
      const res = await edit("Otro titulo distinto ya publicado");
      expect(res.status).toBe(200);
      expect(parse(res).translations[0]).toMatchObject({
        title: "Otro titulo distinto ya publicado",
        slug: "titulo-nuevo-del-borrador",
      });
      // Una traduccion nueva en una publicada si genera su slug.
      const pt = await w.put("ownerA", `/api/v1/listings/${listingId}`, {
        priceAmount: 14_500_000,
        priceCurrency: "USD",
        priceVisible: true,
        isFeatured: false,
        translations: [{ locale: "pt", title: "Casa publicada em portugues", description: "" }],
      });
      expect(parse(pt).translations.find((t) => t.locale === "pt")!.slug).toBe(
        "casa-publicada-em-portugues",
      );
    });

    it("agentId invalido: 422 y no cambia nada; null lo limpia", async () => {
      const propertyId = await w.createProperty("ownerA");
      const id = await w.createListing("ownerA", propertyId, { agentId: w.userId.agentA });
      const body = {
        priceAmount: 5000,
        priceCurrency: "USD",
        priceVisible: true,
        isFeatured: false,
      };
      for (const bad of [w.userId.agentB, w.userId.inactiveA, UUID_NOT_FOUND]) {
        const res = await w.put("ownerA", `/api/v1/listings/${id}`, { ...body, agentId: bad });
        expect(res.status).toBe(422);
        expect(fieldsOf(res)).toEqual(["agentId"]);
      }
      expect(
        (
          await w.q<{ agentId: string }>(`SELECT "agentId" FROM "Listing" WHERE "id" = $1`, [id])
        )[0]!.agentId,
      ).toBe(w.userId.agentA);
      expect(
        parse(await w.put("ownerA", `/api/v1/listings/${id}`, { ...body, agentId: null })).agent,
      ).toBeNull();
    });

    it("una publicada no admite precio vacio (422) y queda intacta", async () => {
      const { listingId } = await w.publishableListing("ownerA");
      await w.post("ownerA", `/api/v1/listings/${listingId}/transition`, { to: "published" });
      const res = await w.put("ownerA", `/api/v1/listings/${listingId}`, {
        priceAmount: null,
        priceCurrency: "USD",
        priceVisible: true,
        isFeatured: false,
      });
      expect(res.status).toBe(422);
      expect(codeOf(res)).toBe("PUBLISH_VALIDATION_FAILED");
      expect(fieldsOf(res)).toEqual(["listing.priceAmount"]);
      expect(
        (
          await w.q<{ priceAmount: string }>(
            `SELECT "priceAmount" FROM "Listing" WHERE "id" = $1`,
            [listingId],
          )
        )[0]!.priceAmount,
      ).toBe("14500000");
    });

    it("una CERRADA no admite ningun cambio (409 LISTING_CLOSED), tampoco agentId", async () => {
      const { listingId } = await w.publishableListing("ownerA");
      await close(listingId);
      const before = await w.q(`SELECT * FROM "Listing" WHERE "id" = $1`, [listingId]);
      const base = { priceAmount: 1, priceCurrency: "USD", priceVisible: true, isFeatured: false };
      for (const body of [
        { ...base, priceAmount: 20_000_000 },
        { ...base, priceAmount: 14_500_000, agentId: w.userId.agentA },
        {
          ...base,
          priceAmount: 14_500_000,
          translations: [{ locale: "es", title: "Cambio", description: "x" }],
        },
      ]) {
        const res = await w.put("ownerA", `/api/v1/listings/${listingId}`, body);
        expect(res.status).toBe(409);
        expect(codeOf(res)).toBe("LISTING_CLOSED");
      }
      expect(await w.q(`SELECT * FROM "Listing" WHERE "id" = $1`, [listingId])).toEqual(before);
    });

    it("de otro tenant: 404 y B intacto; ignora id/tenantId/status del body", async () => {
      const before = await w.q(`SELECT * FROM "Listing" WHERE "id" = $1`, [h.seed.b.listingId]);
      const base = { priceAmount: 1, priceCurrency: "USD", priceVisible: true, isFeatured: false };
      const res = await w.put("ownerA", `/api/v1/listings/${h.seed.b.listingId}`, base);
      expect(res.status).toBe(404);
      expect(await w.q(`SELECT * FROM "Listing" WHERE "id" = $1`, [h.seed.b.listingId])).toEqual(
        before,
      );
      // Una publicada propia y VALIDA (editar una publicada corre validatePublishable: la sembrada no lo cumple).
      const { listingId, propertyId } = await w.publishableListing("ownerA");
      h.clock.advance(1000);
      await w.post("ownerA", `/api/v1/listings/${listingId}/transition`, { to: "published" });
      const own = await w.put("ownerA", `/api/v1/listings/${listingId}`, {
        ...base,
        status: "closed",
        id: UUID_NOT_FOUND,
        tenantId: w.tenantId.b,
        propertyId: h.seed.b.propertyId,
        operation: "rent",
      });
      expect(own.status, own.text).toBe(200);
      expect(parse(own)).toMatchObject({
        id: listingId,
        status: "published",
        operation: "sale",
        propertyId,
      });
    });

    it("AuditLog con los campos cambiados (incluye precio y moneda: historial de precios); sin direccion", async () => {
      const propertyId = await w.createProperty("ownerA");
      const id = await w.createListing("ownerA", propertyId);
      await w.put("ownerA", `/api/v1/listings/${id}`, {
        priceAmount: 20_000_000,
        priceCurrency: "ARS",
        priceVisible: true,
        isFeatured: false,
      });
      const [row] = await w.q<{ before: Record<string, unknown>; after: Record<string, unknown> }>(
        `SELECT "before","after" FROM "AuditLog" WHERE "entityId" = $1 AND "action" = 'listing.update'`,
        [id],
      );
      expect(row!.before).toEqual({ priceAmount: 14_500_000, priceCurrency: "USD" });
      expect(row!.after).toEqual({ priceAmount: 20_000_000, priceCurrency: "ARS" });
      expect(JSON.stringify(row)).not.toContain("Rivadavia");
    });

    it("encola UNA revalidacion con solo IDs al editar una publicada; ninguna al editar un borrador", async () => {
      const { listingId, propertyId } = await w.publishableListing("ownerA");
      const base = {
        priceAmount: 16_000_000,
        priceCurrency: "USD",
        priceVisible: true,
        isFeatured: false,
      };
      await w.put("ownerA", `/api/v1/listings/${listingId}`, base);
      expect(await jobs(listingId)).toHaveLength(0);
      h.clock.advance(1000);
      await w.post("ownerA", `/api/v1/listings/${listingId}/transition`, { to: "published" });
      const afterPublish = (await jobs(listingId)).length;
      await w.put("ownerA", `/api/v1/listings/${listingId}`, { ...base, priceAmount: 17_000_000 });
      const all = await jobs(listingId);
      expect(all).toHaveLength(afterPublish + 1);
      const edit = all.find((j) => j.payload.event === "listing.updated")!;
      expect(edit.payload).toEqual({ listingId, propertyId, event: "listing.updated" });
      expect(edit.tenantId).toBe(w.tenantId.a);
    });
  });

  describe("DELETE /listings/:id", () => {
    it("owner y admin eliminan un borrador (con sus traducciones e historial); AuditLog", async () => {
      const p1 = await w.createProperty("ownerA");
      const p2 = await w.createProperty("ownerA");
      const a = await w.createListing("ownerA", p1);
      const b = await w.createListing("agentA", p2);
      expect((await w.del("ownerA", `/api/v1/listings/${a}`)).status).toBe(200);
      expect((await w.del("adminA", `/api/v1/listings/${b}`)).status).toBe(200);
      expect(await w.q(`SELECT 1 FROM "Listing" WHERE "id" = ANY($1)`, [[a, b]])).toHaveLength(0);
      expect(
        await w.q(`SELECT 1 FROM "ListingTranslation" WHERE "listingId" = ANY($1)`, [[a, b]]),
      ).toHaveLength(0);
      expect(
        await w.q(`SELECT 1 FROM "ListingStatusHistory" WHERE "listingId" = ANY($1)`, [[a, b]]),
      ).toHaveLength(0);
      expect(
        await w.q(
          `SELECT 1 FROM "AuditLog" WHERE "action" = 'listing.delete' AND "entityId" = $1`,
          [a],
        ),
      ).toHaveLength(1);
      // El slug queda libre.
      const p3 = await w.createProperty("ownerA");
      expect(
        parse(await w.post("ownerA", "/api/v1/listings", w.listingBody(p3))).translations[0]!.slug,
      ).toBe(SLUG);
    });

    it("el agente no puede eliminar (403) y el borrador sigue", async () => {
      const propertyId = await w.createProperty("agentA");
      const id = await w.createListing("agentA", propertyId);
      expect((await w.del("agentA", `/api/v1/listings/${id}`)).status).toBe(403);
      expect(await w.q(`SELECT 1 FROM "Listing" WHERE "id" = $1`, [id])).toHaveLength(1);
    });

    it("publicada o pausada: 409; cerrada: 409 LISTING_CLOSED (el historial se conserva)", async () => {
      const { listingId } = await w.publishableListing("ownerA");
      h.clock.advance(1000);
      await w.post("ownerA", `/api/v1/listings/${listingId}/transition`, { to: "published" });
      expect((await w.del("ownerA", `/api/v1/listings/${listingId}`)).status).toBe(409);
      h.clock.advance(1000);
      await w.post("ownerA", `/api/v1/listings/${listingId}/transition`, { to: "paused" });
      const paused = await w.del("ownerA", `/api/v1/listings/${listingId}`);
      expect(paused.status).toBe(409);
      expect(codeOf(paused)).toBe("CONFLICT");
      h.clock.advance(1000);
      await w.post("ownerA", `/api/v1/listings/${listingId}/transition`, {
        to: "closed",
        reason: "rented",
      });
      const closed = await w.del("adminA", `/api/v1/listings/${listingId}`);
      expect(closed.status).toBe(409);
      expect(codeOf(closed)).toBe("LISTING_CLOSED");
      expect(
        await w.q(`SELECT 1 FROM "ListingStatusHistory" WHERE "listingId" = $1`, [listingId]),
      ).toHaveLength(4);
    });

    it("de otro tenant: 404 igual que inexistente; B intacto", async () => {
      const foreign = await w.del("ownerA", `/api/v1/listings/${h.seed.b.listingId}`);
      const missing = await w.del("ownerA", `/api/v1/listings/${UUID_NOT_FOUND}`);
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(
        await w.q(`SELECT 1 FROM "Listing" WHERE "id" = $1`, [h.seed.b.listingId]),
      ).toHaveLength(1);
      expect(fail(foreign).status).toBe("fail");
    });
  });
});
