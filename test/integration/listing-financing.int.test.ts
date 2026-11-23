import { ApiErrorResponseSchema, ListingDtoSchema, apiSuccessSchema } from "@smartprop/shared";
import type request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";
import { prepareInventoryWorld, type InventoryWorld } from "../../test-utils/inventory-fixtures.js";

const ListingEnvelope = apiSuccessSchema(ListingDtoSchema);

/**
 * D32 · financiacion en la publicacion (`Listing.financingAvailable` / `financingDetail`): alta, edicion, duplicado, auditoria
 * y CHECKs de la base. Postgres real con RLS (rol `app`), dos tenants.
 */
describe("D32 · financiacion de la publicacion", () => {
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
  const columns = async (id: string) =>
    (
      await w.q<{ financingAvailable: boolean; financingDetail: string | null }>(
        `SELECT "financingAvailable","financingDetail" FROM "Listing" WHERE "id" = $1`,
        [id],
      )
    )[0]!;
  const editBody = (extra: Record<string, unknown> = {}) => ({
    priceAmount: 14_500_000,
    priceCurrency: "USD",
    priceVisible: true,
    isFeatured: false,
    ...extra,
  });

  it("un alta sin los campos nuevos (panel anterior) queda sin financiacion", async () => {
    const propertyId = await w.createProperty("agentA");
    const dto = parse(await w.post("agentA", "/api/v1/listings", w.listingBody(propertyId)));
    expect(dto).toMatchObject({ financingAvailable: false, financingDetail: null });
    expect(await columns(dto.id)).toEqual({ financingAvailable: false, financingDetail: null });
  });

  it("alta con financiacion y detalle: se guarda y vuelve en el DTO", async () => {
    const propertyId = await w.createProperty("agentA");
    const dto = parse(
      await w.post(
        "agentA",
        "/api/v1/listings",
        w.listingBody(propertyId, {
          financingAvailable: true,
          financingDetail: "  Anticipo 30% y saldo en 24 cuotas.  ",
        }),
      ),
    );
    expect(dto).toMatchObject({
      financingAvailable: true,
      financingDetail: "Anticipo 30% y saldo en 24 cuotas.",
    });
  });

  it("si financingAvailable es false el detalle se guarda como null aunque venga texto", async () => {
    const propertyId = await w.createProperty("agentA");
    const dto = parse(
      await w.post(
        "agentA",
        "/api/v1/listings",
        w.listingBody(propertyId, { financingAvailable: false, financingDetail: "texto huerfano" }),
      ),
    );
    expect(dto).toMatchObject({ financingAvailable: false, financingDetail: null });
    expect(await columns(dto.id)).toEqual({ financingAvailable: false, financingDetail: null });
  });

  it("detalle de mas de 500 caracteres: 422 y no se guarda nada", async () => {
    const propertyId = await w.createProperty("agentA");
    const res = await w.post(
      "agentA",
      "/api/v1/listings",
      w.listingBody(propertyId, { financingAvailable: true, financingDetail: "x".repeat(501) }),
    );
    expect(res.status).toBe(422);
    ApiErrorResponseSchema.parse(res.body);
    const fields = ((res.body as { errors?: { field: string }[] }).errors ?? []).map(
      (e) => e.field,
    );
    expect(fields).toContain("financingDetail");
    const ok = await w.post(
      "agentA",
      "/api/v1/listings",
      w.listingBody(propertyId, { financingAvailable: true, financingDetail: "x".repeat(500) }),
    );
    expect(ok.status).toBe(201);
  });

  describe("PUT /listings/:id", () => {
    const create = async () => {
      const propertyId = await w.createProperty("ownerA");
      return w.createListing("ownerA", propertyId, {
        financingAvailable: true,
        financingDetail: "Cuotas sin interes",
      });
    };

    it("un panel anterior que no manda los campos NO apaga la financiacion cargada (ausente = sin cambios)", async () => {
      const id = await create();
      const dto = parse(await w.put("ownerA", `/api/v1/listings/${id}`, editBody()));
      expect(dto).toMatchObject({
        financingAvailable: true,
        financingDetail: "Cuotas sin interes",
      });
    });

    it("cambia el detalle; `null` o vacio lo borra; apagar la financiacion borra el detalle", async () => {
      const id = await create();
      const changed = parse(
        await w.put(
          "ownerA",
          `/api/v1/listings/${id}`,
          editBody({ financingAvailable: true, financingDetail: "Banco Nacion, 60 cuotas" }),
        ),
      );
      expect(changed.financingDetail).toBe("Banco Nacion, 60 cuotas");
      const cleared = parse(
        await w.put("ownerA", `/api/v1/listings/${id}`, editBody({ financingDetail: "   " })),
      );
      expect(cleared).toMatchObject({ financingAvailable: true, financingDetail: null });
      await w.put("ownerA", `/api/v1/listings/${id}`, editBody({ financingDetail: "Otra vez" }));
      const off = parse(
        await w.put("ownerA", `/api/v1/listings/${id}`, editBody({ financingAvailable: false })),
      );
      expect(off).toMatchObject({ financingAvailable: false, financingDetail: null });
      expect(await columns(id)).toEqual({ financingAvailable: false, financingDetail: null });
    });

    it("la auditoria deja constancia del cambio sin copiar el texto libre del detalle", async () => {
      const id = await create();
      await w.put(
        "ownerA",
        `/api/v1/listings/${id}`,
        editBody({ financingAvailable: true, financingDetail: "Secreto comercial 12345" }),
      );
      const rows = await w.q<{ before: unknown; after: unknown }>(
        `SELECT "before","after" FROM "AuditLog" WHERE "entityId" = $1 AND "action" = 'listing.update'`,
        [id],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]!.after).toMatchObject({ financingDetailEdited: true });
      expect(JSON.stringify(rows)).not.toContain("Secreto comercial");
      expect(JSON.stringify(rows)).not.toContain("Cuotas sin interes");
    });

    it("editar la financiacion de una publicada encola la revalidacion del sitio", async () => {
      const { listingId } = await w.publishableListing("ownerA");
      h.clock.advance(1000);
      expect(
        (await w.post("ownerA", `/api/v1/listings/${listingId}/transition`, { to: "published" }))
          .status,
      ).toBe(200);
      const before = await w.q(`SELECT 1 FROM "OutboxJob" WHERE "payload"->>'listingId' = $1`, [
        listingId,
      ]);
      h.clock.advance(1000);
      const res = await w.put(
        "ownerA",
        `/api/v1/listings/${listingId}`,
        editBody({ financingAvailable: true, financingDetail: "Nueva financiacion" }),
      );
      expect(res.status).toBe(200);
      const after = await w.q(`SELECT 1 FROM "OutboxJob" WHERE "payload"->>'listingId' = $1`, [
        listingId,
      ]);
      expect(after.length).toBeGreaterThan(before.length);
    });

    it("una publicacion de otro tenant: 404 y no cambia", async () => {
      const foreign = h.seed.b.listingId;
      const res = await w.put(
        "ownerA",
        `/api/v1/listings/${foreign}`,
        editBody({ financingAvailable: true, financingDetail: "intruso" }),
      );
      expect(res.status).toBe(404);
      expect(await columns(foreign)).toEqual({ financingAvailable: false, financingDetail: null });
    });
  });

  it("el duplicado de un inmueble con su publicacion copia la financiacion", async () => {
    const propertyId = await w.createProperty("ownerA");
    await w.createListing("ownerA", propertyId, {
      financingAvailable: true,
      financingDetail: "Cuotas",
    });
    const res = await w.post("ownerA", `/api/v1/properties/${propertyId}/duplicate`, {
      includeListing: true,
    });
    expect(res.status).toBe(201);
    const copyId = (res.body as { data: { id: string } }).data.id;
    const rows = await w.q<{ financingAvailable: boolean; financingDetail: string | null }>(
      `SELECT "financingAvailable","financingDetail" FROM "Listing" WHERE "propertyId" = $1`,
      [copyId],
    );
    expect(rows).toEqual([{ financingAvailable: true, financingDetail: "Cuotas" }]);
  });

  describe("CHECKs de la base (defensa en profundidad)", () => {
    it("el detalle no puede pasar de 500 caracteres ni existir sin financiacion", async () => {
      const id = h.seed.a.listingId;
      await expect(
        w.q(
          `UPDATE "Listing" SET "financingAvailable" = true, "financingDetail" = $2 WHERE "id" = $1`,
          [id, "x".repeat(501)],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        w.q(
          `UPDATE "Listing" SET "financingAvailable" = false, "financingDetail" = 'huerfano' WHERE "id" = $1`,
          [id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });
});
