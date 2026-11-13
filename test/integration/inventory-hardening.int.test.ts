import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { enqueueRevalidation } from "../../src/modules/listing/listing.revalidation.js";
import { withTenantContext } from "../../src/shared/tenancy/index.js";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";
import { prepareInventoryWorld, type InventoryWorld } from "../../test-utils/inventory-fixtures.js";

/**
 * Endurecimiento de M3-03 (revision de seguridad): TOCTOU al publicar, validacion de publicacion al editar
 * publicaciones e inmuebles vivos, idempotencia de la revalidacion y topes. Postgres real con RLS (rol `app`).
 */
describe("inventario: integridad al publicar y al editar (hardening de M3-03)", () => {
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

  const url = (id: string): string => `/api/v1/listings/${id}/transition`;
  const publish = (id: string) => w.post("ownerA", url(id), { to: "published" });
  const status = async (id: string): Promise<string> =>
    (await w.q<{ status: string }>(`SELECT "status" FROM "Listing" WHERE "id" = $1`, [id]))[0]!
      .status;
  const codesOf = (res: { body: unknown }): string[] =>
    ((res.body as { errors?: { code: string }[] }).errors ?? []).map((e) => e.code);
  const jobs = (listingId: string) =>
    w.q<{ idempotencyKey: string; payload: Record<string, string> }>(
      `SELECT "idempotencyKey","payload" FROM "OutboxJob"
       WHERE "type" = 'revalidate' AND "payload"->>'listingId' = $1 ORDER BY "createdAt", "id"`,
      [listingId],
    );
  /** Una publicacion publicada y valida lista para editar. */
  const published = async (): Promise<{ propertyId: string; listingId: string }> => {
    const ids = await w.publishableListing("ownerA");
    h.clock.advance(1000);
    expect((await publish(ids.listingId)).status).toBe(200);
    return ids;
  };
  const listingBody = (overrides: Record<string, unknown> = {}) => ({
    priceAmount: 14_500_000,
    priceCurrency: "USD",
    priceVisible: true,
    isFeatured: false,
    ...overrides,
  });

  /** Espera (sondeando `pg_locks`, sin dormir a ciegas) a que una consulta quede bloqueada por un lock. */
  const waitForLockWait = async (): Promise<void> => {
    for (let i = 0; i < 200; i += 1) {
      // `pg_locks` es visible para cualquier rol (pg_stat_activity oculta las sesiones de otros roles).
      const rows = await w.q(`SELECT 1 FROM pg_locks WHERE NOT granted`);
      if (rows.length > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error("la transicion no quedo esperando el lock del inmueble");
  };

  describe("TOCTOU: publicar toma el lock del inmueble ANTES de leer fotos y localidad (orden listing -> property)", () => {
    it.each([["draft"], ["paused"]] as const)(
      "desde %s: otra transaccion que borra la ultima foto y confirma mientras se publica hace que NO se publique sin portada",
      async (from) => {
        const { propertyId, listingId } = await w.publishableListing("ownerA");
        if (from === "paused") {
          expect((await publish(listingId)).status).toBe(200);
          h.clock.advance(1000);
          expect((await w.post("ownerA", url(listingId), { to: "paused" })).status).toBe(200);
          h.clock.advance(1000);
        }
        // Otra transaccion (lo que haria `DELETE /media` o un borrado directo) retiene el inmueble.
        await h.migrator.query("BEGIN");
        try {
          await h.migrator.query(`SELECT 1 FROM "Property" WHERE "id" = $1 FOR NO KEY UPDATE`, [
            propertyId,
          ]);
          let settled = false;
          const pending = Promise.resolve(publish(listingId)).then((res) => {
            settled = true;
            return res;
          });
          await waitForLockWait();
          // La transaccion de publicar esta ESPERANDO el inmueble: todavia no leyo las fotos.
          expect(settled).toBe(false);
          await h.migrator.query(`DELETE FROM "PropertyMedia" WHERE "propertyId" = $1`, [
            propertyId,
          ]);
          await h.migrator.query("COMMIT");
          const res = await pending;
          expect(res.status).toBe(422);
          expect(codesOf(res)).toContain("IMAGE_REQUIRED");
        } catch (error) {
          await h.migrator.query("ROLLBACK").catch(() => undefined);
          throw error;
        }
        expect(await status(listingId)).toBe(from);
      },
    );

    it("lo mismo con la localidad: quitarla y confirmar mientras se publica da 422 LOCALITY_REQUIRED", async () => {
      const { propertyId, listingId } = await w.publishableListing("ownerA");
      await h.migrator.query("BEGIN");
      try {
        await h.migrator.query(`SELECT 1 FROM "Property" WHERE "id" = $1 FOR NO KEY UPDATE`, [
          propertyId,
        ]);
        const pending = Promise.resolve(publish(listingId)).then((res) => res);
        await waitForLockWait();
        await h.migrator.query(
          `UPDATE "Property" SET "localityId" = NULL, "neighborhoodId" = NULL WHERE "id" = $1`,
          [propertyId],
        );
        await h.migrator.query("COMMIT");
        const res = await pending;
        expect(res.status).toBe(422);
        expect(codesOf(res)).toContain("LOCALITY_REQUIRED");
      } catch (error) {
        await h.migrator.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
      expect(await status(listingId)).toBe("draft");
    });

    it("carrera real: publicar vs borrar la ultima foto (DELETE /media): o se publica y el borrado se rechaza, o se borra y no se publica; nunca publicada sin portada", async () => {
      for (let round = 0; round < 6; round += 1) {
        const { propertyId, listingId } = await w.publishableListing("ownerA");
        const mediaId = (
          await w.q<{ id: string }>(`SELECT "id" FROM "PropertyMedia" WHERE "propertyId" = $1`, [
            propertyId,
          ])
        )[0]!.id;
        const [pub, del] = await Promise.all([
          publish(listingId),
          w.del("ownerA", `/api/v1/properties/${propertyId}/media/${mediaId}`),
        ]);
        expect(pub.status, pub.text).toBeLessThan(500);
        expect(del.status, del.text).toBeLessThan(500);
        const images = await w.q(`SELECT 1 FROM "PropertyMedia" WHERE "propertyId" = $1`, [
          propertyId,
        ]);
        const state = await status(listingId);
        // Invariante: una publicada siempre tiene portada.
        expect(state === "published" && images.length === 0).toBe(false);
        expect([pub.status, del.status].sort()).not.toEqual([200, 200]);
        h.clock.advance(1000);
      }
    });

    it("carrera real: publicar vs `PUT /properties/:id` con localityId null; nunca publicada sin localidad", async () => {
      for (let round = 0; round < 6; round += 1) {
        const { propertyId, listingId } = await w.publishableListing("ownerA");
        const [pub, put] = await Promise.all([
          publish(listingId),
          w.put("agentA", `/api/v1/properties/${propertyId}`, w.propertyBody({ localityId: null })),
        ]);
        expect(pub.status, pub.text).toBeLessThan(500);
        expect(put.status, put.text).toBeLessThan(500);
        const [row] = await w.q<{ localityId: string | null }>(
          `SELECT "localityId" FROM "Property" WHERE "id" = $1`,
          [propertyId],
        );
        expect((await status(listingId)) === "published" && row!.localityId === null).toBe(false);
        // Exactamente una de las dos gana.
        expect([pub.status, put.status].sort()).toEqual([200, 422]);
        h.clock.advance(1000);
      }
    });
  });

  describe("editar una publicacion fuera del borrador corre validatePublishable (422 PUBLISH_VALIDATION_FAILED)", () => {
    const edit = (id: string, title: string, description: string) =>
      w.put(
        "ownerA",
        `/api/v1/listings/${id}`,
        listingBody({ translations: [{ locale: "es", title, description }] }),
      );
    const GOOD_DESCRIPTION =
      "Descripcion suficientemente larga para publicar la casa en el sitio web de la inmobiliaria.";

    it.each([
      [
        "published",
        "descripcion vacia",
        "Titulo suficientemente largo",
        "",
        "DESCRIPTION_REQUIRED",
      ],
      [
        "published",
        "descripcion corta",
        "Titulo suficientemente largo",
        "corta",
        "DESCRIPTION_TOO_SHORT",
      ],
      ["paused", "titulo corto", "Casa", GOOD_DESCRIPTION, "TITLE_TOO_SHORT"],
    ] as const)(
      "%s con %s: 422 y la publicacion queda intacta",
      async (from, _label, title, description, code) => {
        const { listingId } = await published();
        if (from === "paused") {
          h.clock.advance(1000);
          await w.post("ownerA", url(listingId), { to: "paused" });
        }
        const before = await w.q(`SELECT * FROM "ListingTranslation" WHERE "listingId" = $1`, [
          listingId,
        ]);
        const jobsBefore = (await jobs(listingId)).length;
        const res = await edit(listingId, title, description);
        expect(res.status).toBe(422);
        expect((res.body as { code: string }).code).toBe("PUBLISH_VALIDATION_FAILED");
        expect(codesOf(res)).toEqual([code]);
        // El rollback deshizo la escritura de la traduccion y no se encolo nada.
        expect(
          await w.q(`SELECT * FROM "ListingTranslation" WHERE "listingId" = $1`, [listingId]),
        ).toEqual(before);
        expect((await jobs(listingId)).length).toBe(jobsBefore);
      },
    );

    it("precio vacio en una publicada: 422 PRICE_REQUIRED (campo listing.priceAmount)", async () => {
      const { listingId } = await published();
      const res = await w.put(
        "ownerA",
        `/api/v1/listings/${listingId}`,
        listingBody({ priceAmount: null }),
      );
      expect(res.status).toBe(422);
      expect((res.body as { errors: { field: string; code: string }[] }).errors).toEqual([
        expect.objectContaining({ field: "listing.priceAmount", code: "PRICE_REQUIRED" }),
      ]);
    });

    it("un borrador SI admite descripcion vacia y titulo corto (guardado automatico)", async () => {
      const propertyId = await w.createProperty("ownerA");
      const id = await w.createListing("ownerA", propertyId);
      expect((await edit(id, "Casa", "")).status).toBe(200);
    });

    it("una edicion valida de una publicada sigue funcionando (200)", async () => {
      const { listingId } = await published();
      expect(
        (await edit(listingId, "Titulo nuevo suficientemente largo", GOOD_DESCRIPTION)).status,
      ).toBe(200);
    });
  });

  describe("PUT /properties/:id con publicaciones `published` corre validatePublishable", () => {
    it("quitar la localidad con una publicada: 422 LOCALITY_REQUIRED y el inmueble no cambia", async () => {
      const { propertyId } = await published();
      const before = await w.q(`SELECT * FROM "Property" WHERE "id" = $1`, [propertyId]);
      const res = await w.put(
        "ownerA",
        `/api/v1/properties/${propertyId}`,
        w.propertyBody({ localityId: null, address: "Otra direccion 1" }),
      );
      expect(res.status).toBe(422);
      expect((res.body as { code: string }).code).toBe("PUBLISH_VALIDATION_FAILED");
      expect(codesOf(res)).toEqual(["LOCALITY_REQUIRED"]);
      expect(await w.q(`SELECT * FROM "Property" WHERE "id" = $1`, [propertyId])).toEqual(before);
    });

    it("si la matricula del tenant falta, tambien rechaza (la publicada debe seguir siendo publicable)", async () => {
      const { propertyId } = await published();
      await w.setLicense("a", null);
      const res = await w.put("ownerA", `/api/v1/properties/${propertyId}`, w.propertyBody());
      expect(res.status).toBe(422);
      expect(codesOf(res)).toContain("LICENSE_REQUIRED");
    });

    it("con la publicacion en borrador o pausada, quitar la localidad SI se permite; con una publicada valida, editar la direccion tambien", async () => {
      const draft = await w.publishableListing("ownerA");
      expect(
        (
          await w.put(
            "ownerA",
            `/api/v1/properties/${draft.propertyId}`,
            w.propertyBody({ localityId: null }),
          )
        ).status,
      ).toBe(200);
      const live = await published();
      expect(
        (
          await w.put(
            "ownerA",
            `/api/v1/properties/${live.propertyId}`,
            w.propertyBody({ address: "Calle Nueva 55" }),
          )
        ).status,
      ).toBe(200);
      h.clock.advance(1000);
      await w.post("ownerA", url(live.listingId), { to: "paused" });
      expect(
        (
          await w.put(
            "ownerA",
            `/api/v1/properties/${live.propertyId}`,
            w.propertyBody({ localityId: null }),
          )
        ).status,
      ).toBe(200);
    });
  });

  describe("revalidacion: idempotencia y cambios vacios", () => {
    it("cada cambio es un job propio: la clave lleva un UUID del cambio, no el updatedAt ni el reloj", async () => {
      const { listingId, propertyId } = await published();
      const [first] = await jobs(listingId);
      expect(first!.idempotencyKey).toMatch(
        new RegExp(
          String.raw`^${w.tenantId.a}:revalidate:listing\.published:${listingId}:[0-9a-f-]{36}$`,
        ),
      );
      const before = (await jobs(listingId)).length;
      await withTenantContext(h.sequelize, w.tenantId.a, async () => {
        for (let i = 0; i < 2; i += 1) {
          await enqueueRevalidation({ listingId, propertyId, event: "listing.updated" }, h.clock);
        }
      });
      expect((await jobs(listingId)).length).toBe(before + 2);
    });

    it("una edicion de SOLO traducciones, dos veces seguidas, encola un job por cada una (el sitio no queda con contenido viejo)", async () => {
      const { listingId } = await published();
      const before = (await jobs(listingId)).length;
      const withTitle = (title: string) =>
        listingBody({
          translations: [
            {
              locale: "es",
              title,
              description: "Descripcion suficientemente larga para publicar sin problemas.",
            },
          ],
        });
      expect(
        (await w.put("ownerA", `/api/v1/listings/${listingId}`, withTitle("Titulo uno largo")))
          .status,
      ).toBe(200);
      expect(
        (await w.put("ownerA", `/api/v1/listings/${listingId}`, withTitle("Titulo dos largo")))
          .status,
      ).toBe(200);
      expect(await jobs(listingId)).toHaveLength(before + 2);
    });

    it("dos ediciones reales seguidas generan dos jobs distintos (un cambio posterior no se pierde)", async () => {
      const { listingId } = await published();
      const before = (await jobs(listingId)).length;
      await w.put(
        "ownerA",
        `/api/v1/listings/${listingId}`,
        listingBody({ priceAmount: 15_000_000 }),
      );
      await new Promise((resolve) => setTimeout(resolve, 5));
      await w.put(
        "ownerA",
        `/api/v1/listings/${listingId}`,
        listingBody({ priceAmount: 16_000_000 }),
      );
      const all = await jobs(listingId);
      expect(all).toHaveLength(before + 2);
      expect(new Set(all.map((j) => j.idempotencyKey)).size).toBe(all.length);
    });

    it("un PUT sin cambios y sin traducciones no encola nada; con traducciones en el body, si", async () => {
      const { listingId } = await published();
      const before = (await jobs(listingId)).length;
      const res = await w.put("ownerA", `/api/v1/listings/${listingId}`, listingBody());
      expect(res.status).toBe(200);
      expect(await jobs(listingId)).toHaveLength(before);
      await w.put(
        "ownerA",
        `/api/v1/listings/${listingId}`,
        listingBody({
          translations: [
            {
              locale: "es",
              title: "Casa luminosa con patio y pileta",
              description:
                "Descripcion suficientemente larga para publicar la casa en el sitio web.",
            },
          ],
        }),
      );
      expect(await jobs(listingId)).toHaveLength(before + 1);
    });
  });

  describe("agentId: se valida solo si cambia", () => {
    it("reeditar con el MISMO agente ya dado de baja funciona; cambiar a otro inactivo sigue siendo 422", async () => {
      const propertyId = await w.createProperty("ownerA");
      const id = await w.createListing("ownerA", propertyId, { agentId: w.userId.agentA });
      await w.q(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [w.userId.agentA]);
      const same = await w.put(
        "ownerA",
        `/api/v1/listings/${id}`,
        listingBody({ agentId: w.userId.agentA, priceAmount: 20_000 }),
      );
      expect(same.status, same.text).toBe(200);
      const other = await w.put(
        "ownerA",
        `/api/v1/listings/${id}`,
        listingBody({ agentId: w.userId.inactiveA }),
      );
      expect(other.status).toBe(422);
      expect((other.body as { errors: { field: string }[] }).errors.map((e) => e.field)).toEqual([
        "agentId",
      ]);
    });
  });

  describe("tope de pagina", () => {
    it.each([["/api/v1/listings"], ["/api/v1/properties"]])(
      "%s: page=1000 es valido y page=1001 es 422",
      async (path) => {
        expect((await w.get("ownerA", `${path}?page=1000`)).status).toBe(200);
        const res = await w.get("ownerA", `${path}?page=1001`);
        expect(res.status).toBe(422);
        expect((res.body as { errors: { field: string }[] }).errors.map((e) => e.field)).toEqual([
          "page",
        ]);
      },
    );
  });
});
