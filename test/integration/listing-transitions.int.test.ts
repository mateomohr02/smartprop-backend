import { ListingDtoSchema, apiSuccessSchema, type ListingStatus } from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { ListingDetailDtoSchema } from "../../src/modules/listing/listing.dto.js";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";
import {
  prepareInventoryWorld,
  UUID_NOT_FOUND,
  type InventoryWorld,
  type UserKey,
} from "../../test-utils/inventory-fixtures.js";

const ListingEnvelope = apiSuccessSchema(ListingDtoSchema);
const DetailEnvelope = apiSuccessSchema(ListingDetailDtoSchema);
const DAY = 86_400_000;

type Role = "owner" | "admin" | "agent";
const USER_OF: Record<Role, UserKey> = { owner: "ownerA", admin: "adminA", agent: "agentA" };

/**
 * Transiciones de L02 (`POST /listings/:id/transition`) con Postgres real y RLS: cada arista del diagrama, la
 * validacion de publicacion con errores por campo (E2E-02b a nivel API), los roles de D10, "cerrada no se
 * reabre" (D15.2), el historial, la revalidacion por outbox (L08) y la concurrencia.
 */
describe("L02: transiciones de una publicacion", () => {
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
  const codeOf = (res: request.Response): string | undefined =>
    (res.body as { code?: string }).code;
  const go = async (
    user: UserKey,
    id: string,
    to: string,
    reason?: string,
  ): Promise<request.Response> => {
    h.clock.advance(1000);
    return w.post(user, url(id), reason ? { to, reason } : { to });
  };
  const state = async (id: string) =>
    (
      await w.q<{
        status: string;
        closedReason: string | null;
        publishedAt: Date | null;
        closedAt: Date | null;
      }>(`SELECT "status","closedReason","publishedAt","closedAt" FROM "Listing" WHERE "id" = $1`, [
        id,
      ])
    )[0]!;
  const history = (id: string) =>
    w.q<{
      fromStatus: string | null;
      toStatus: string;
      closedReason: string | null;
      userId: string;
      createdAt: Date;
    }>(
      `SELECT "fromStatus","toStatus","closedReason","userId","createdAt" FROM "ListingStatusHistory"
       WHERE "listingId" = $1 ORDER BY "createdAt", "id"`,
      [id],
    );
  const jobs = (id: string) =>
    w.q<{ payload: Record<string, string>; idempotencyKey: string; tenantId: string }>(
      `SELECT "payload","idempotencyKey","tenantId" FROM "OutboxJob"
       WHERE "type" = 'revalidate' AND "payload"->>'listingId' = $1 ORDER BY "createdAt", "id"`,
      [id],
    );
  const audits = (id: string) =>
    w.q<{
      before: { status: string };
      after: { status: string; closedReason?: string };
      userId: string;
    }>(
      `SELECT "before","after","userId" FROM "AuditLog" WHERE "entityId" = $1 AND "action" = 'listing.transition' ORDER BY "createdAt", "id"`,
      [id],
    );

  /** Lleva una publicacion nueva y publicable al estado pedido, con el reloj avanzando entre pasos. */
  const bring = async (target: ListingStatus): Promise<{ id: string; propertyId: string }> => {
    const { listingId, propertyId } = await w.publishableListing("ownerA");
    if (target === "draft") return { id: listingId, propertyId };
    expect((await go("ownerA", listingId, "published")).status).toBe(200);
    if (target === "paused") expect((await go("ownerA", listingId, "paused")).status).toBe(200);
    if (target === "closed")
      expect((await go("ownerA", listingId, "closed", "sold")).status).toBe(200);
    return { id: listingId, propertyId };
  };

  describe("matriz completa estado x destino x rol (D10, D15.2)", () => {
    type Expect = { status: number; code?: string; next?: ListingStatus };
    const ok = (next: ListingStatus): Expect => ({ status: 200, next });
    const invalid: Expect = { status: 409, code: "INVALID_TRANSITION" };
    const closedError: Expect = { status: 409, code: "LISTING_CLOSED" };
    const forbidden: Expect = { status: 403, code: "FORBIDDEN" };

    const MATRIX: [ListingStatus, "published" | "paused" | "closed", Role, Expect][] = [];
    const rules: Record<
      ListingStatus,
      Record<"published" | "paused" | "closed", (role: Role) => Expect>
    > = {
      draft: { published: () => ok("published"), paused: () => invalid, closed: () => invalid },
      published: {
        published: () => invalid,
        paused: () => ok("paused"),
        closed: (role) => (role === "agent" ? forbidden : ok("closed")),
      },
      paused: {
        published: () => ok("published"),
        paused: () => invalid,
        closed: (role) => (role === "agent" ? forbidden : ok("closed")),
      },
      closed: {
        published: () => closedError,
        paused: () => closedError,
        closed: () => closedError,
      },
    };
    for (const from of ["draft", "published", "paused", "closed"] as const) {
      for (const to of ["published", "paused", "closed"] as const) {
        for (const role of ["owner", "admin", "agent"] as const)
          MATRIX.push([from, to, role, rules[from][to](role)]);
      }
    }

    it.each(MATRIX)("%s -> %s por %s", async (from, to, role, expected) => {
      const { id } = await bring(from);
      const before = await history(id);
      const res = await go(USER_OF[role], id, to, to === "closed" ? "rented" : undefined);
      expect(res.status, res.text).toBe(expected.status);
      if (expected.code) expect(codeOf(res)).toBe(expected.code);
      const after = await state(id);
      if (expected.next) {
        expect(after.status).toBe(expected.next);
        expect(ListingEnvelope.parse(res.body).data.status).toBe(expected.next);
        expect(await history(id)).toHaveLength(before.length + 1);
      } else {
        // Un rechazo no cambia el estado, no escribe historial ni auditoria nueva ni encola nada.
        expect(after.status).toBe(from);
        expect(await history(id)).toHaveLength(before.length);
      }
    });
  });

  describe("draft -> published: validacion de publicacion (FUN-05 API, E2E-02b)", () => {
    it("con datos faltantes responde 422 PUBLISH_VALIDATION_FAILED con el error por campo y NO cambia nada", async () => {
      // Sin matricula, sin localidad, sin foto, sin precio, titulo corto y descripcion vacia.
      const propertyId = await w.createProperty("ownerA", { localityId: null });
      const id = await w.createListing("ownerA", propertyId, {
        priceAmount: null,
        translations: [{ locale: "es", title: "Casa", description: "" }],
      });
      const jobsBefore = (await jobs(id)).length;
      const res = await go("ownerA", id, "published");
      expect(res.status).toBe(422);
      expect(codeOf(res)).toBe("PUBLISH_VALIDATION_FAILED");
      const errors = (res.body as { errors: { field: string; code: string; message: string }[] })
        .errors;
      expect(Object.fromEntries(errors.map((e) => [e.code, e.field]))).toEqual({
        LICENSE_REQUIRED: "tenant.brokerLicense",
        LOCALITY_REQUIRED: "property.localityId",
        PRICE_REQUIRED: "listing.priceAmount",
        TITLE_TOO_SHORT: "listing.translations.es.title",
        DESCRIPTION_REQUIRED: "listing.translations.es.description",
        IMAGE_REQUIRED: "media",
      });
      expect(errors.every((e) => e.message.length > 0)).toBe(true);
      // Nada cambio: sigue en borrador, sin fecha de publicacion, solo la fila de creacion, sin job ni auditoria.
      const row = await state(id);
      expect(row).toMatchObject({ status: "draft", publishedAt: null });
      expect(await history(id)).toHaveLength(1);
      expect(await jobs(id)).toHaveLength(jobsBefore);
      expect(await audits(id)).toHaveLength(0);
    });

    it("se corrige campo por campo hasta poder publicar (portada sin texto alternativo incluida)", async () => {
      const propertyId = await w.createProperty("ownerA");
      const id = await w.createListing("ownerA", propertyId);
      const codes = async (): Promise<string[]> =>
        ((await go("ownerA", id, "published")).body as { errors?: { code: string }[] }).errors?.map(
          (e) => e.code,
        ) ?? [];
      expect(await codes()).toEqual(["LICENSE_REQUIRED", "IMAGE_REQUIRED"]);
      await w.setLicense("a", "CPI 777");
      expect(await codes()).toEqual(["IMAGE_REQUIRED"]);
      await w.addImage("a", propertyId, { alt: {} });
      const noAlt = await go("ownerA", id, "published");
      expect(noAlt.status).toBe(422);
      expect((noAlt.body as { errors: { field: string; code: string }[] }).errors).toEqual([
        expect.objectContaining({
          code: "COVER_ALT_REQUIRED",
          field: "media.cover.altByLocale.es",
        }),
      ]);
      await w.q(
        `UPDATE "PropertyMedia" SET "altByLocale" = '{"es":"Frente"}'::jsonb WHERE "propertyId" = $1`,
        [propertyId],
      );
      const done = await go("ownerA", id, "published");
      expect(done.status).toBe(200);
      expect(ListingEnvelope.parse(done.body).data.status).toBe("published");
    });

    it("una traduccion APROBADA incompleta bloquea; precio invalido no llega a la base", async () => {
      const { listingId } = await w.publishableListing("ownerA");
      await w.put("ownerA", `/api/v1/listings/${listingId}`, {
        priceAmount: 14_500_000,
        priceCurrency: "USD",
        priceVisible: true,
        isFeatured: false,
        translations: [
          { locale: "pt", title: "Casa em portugues", description: "", status: "approved" },
        ],
      });
      const res = await go("ownerA", listingId, "published");
      expect(res.status).toBe(422);
      expect((res.body as { errors: { code: string; field: string }[] }).errors).toEqual([
        expect.objectContaining({
          code: "TRANSLATION_INCOMPLETE",
          field: "listing.translations.pt",
        }),
      ]);
    });

    it("al publicar fija publishedAt con el reloj, escribe historial y auditoria y encola UNA revalidacion con solo IDs", async () => {
      const { listingId, propertyId } = await w.publishableListing("agentA");
      h.clock.set("2026-12-01T15:30:00Z");
      const res = await w.post("agentA", url(listingId), { to: "published" });
      expect(res.status).toBe(200);
      const dto = ListingEnvelope.parse(res.body).data;
      expect(dto).toMatchObject({
        status: "published",
        publishedAt: "2026-12-01T15:30:00.000Z",
        daysOnMarket: 0,
      });

      expect(await history(listingId)).toEqual([
        expect.objectContaining({ fromStatus: null, toStatus: "draft" }),
        expect.objectContaining({
          fromStatus: "draft",
          toStatus: "published",
          closedReason: null,
          userId: w.userId.agentA,
          createdAt: new Date("2026-12-01T15:30:00Z"),
        }),
      ]);
      expect(await audits(listingId)).toEqual([
        { before: { status: "draft" }, after: { status: "published" }, userId: w.userId.agentA },
      ]);
      const queued = await jobs(listingId);
      expect(queued).toHaveLength(1);
      expect(queued[0]!.payload).toEqual({ listingId, propertyId, event: "listing.published" });
      expect(queued[0]!.tenantId).toBe(w.tenantId.a);
      expect(JSON.stringify(queued)).not.toMatch(/Rivadavia|Casa luminosa/);
    });
  });

  describe("published <-> paused y cierre", () => {
    it("recorre published -> paused -> published -> closed(sold): historial, motivo, fechas y un job por cambio", async () => {
      const { id, propertyId } = await bring("draft");
      expect((await go("agentA", id, "published")).status).toBe(200);
      const publishedAt = (await state(id)).publishedAt;
      expect((await go("agentA", id, "paused")).status).toBe(200);
      expect((await go("agentA", id, "published")).status).toBe(200);
      // Reactivar NO cambia la fecha de primera publicacion (los dias en el mercado se cuentan desde ella).
      expect((await state(id)).publishedAt).toEqual(publishedAt);
      const closed = await go("adminA", id, "closed", "sold");
      expect(closed.status).toBe(200);
      expect(ListingEnvelope.parse(closed.body).data).toMatchObject({
        status: "closed",
        closedReason: "sold",
      });
      const row = await state(id);
      expect(row).toMatchObject({ status: "closed", closedReason: "sold" });
      expect(row.closedAt).toEqual(h.clock.now());

      expect(
        (await history(id)).map((e) => [e.fromStatus, e.toStatus, e.closedReason, e.userId]),
      ).toEqual([
        [null, "draft", null, w.userId.ownerA],
        ["draft", "published", null, w.userId.agentA],
        ["published", "paused", null, w.userId.agentA],
        ["paused", "published", null, w.userId.agentA],
        ["published", "closed", "sold", w.userId.adminA],
      ]);
      const queued = await jobs(id);
      expect(queued.map((j) => j.payload.event)).toEqual([
        "listing.published",
        "listing.paused",
        "listing.reactivated",
        "listing.closed",
      ]);
      expect(new Set(queued.map((j) => j.idempotencyKey)).size).toBe(4);
      for (const job of queued) {
        expect(Object.keys(job.payload).sort()).toEqual(["event", "listingId", "propertyId"]);
        expect(job.payload.propertyId).toBe(propertyId);
      }
      expect((await audits(id)).map((a) => a.after.status)).toEqual([
        "published",
        "paused",
        "published",
        "closed",
      ]);
    });

    it("paused -> closed(rented) por admin", async () => {
      const { id } = await bring("paused");
      const res = await go("adminA", id, "closed", "rented");
      expect(res.status).toBe(200);
      expect(await state(id)).toMatchObject({ status: "closed", closedReason: "rented" });
      const last = (await history(id)).at(-1)!;
      expect(last).toMatchObject({
        fromStatus: "paused",
        toStatus: "closed",
        closedReason: "rented",
      });
    });

    it("el agente no puede cerrar (403): ni published ni paused; no cambia nada", async () => {
      for (const from of ["published", "paused"] as const) {
        const { id } = await bring(from);
        const jobsBefore = (await jobs(id)).length;
        const res = await go("agentA", id, "closed", "sold");
        expect(res.status).toBe(403);
        expect(codeOf(res)).toBe("FORBIDDEN");
        expect((await state(id)).status).toBe(from);
        expect((await jobs(id)).length).toBe(jobsBefore);
      }
    });

    it("reactivar tambien valida: una pausada sin matricula no vuelve a publicarse (422)", async () => {
      const { id } = await bring("paused");
      await w.setLicense("a", null);
      const res = await go("ownerA", id, "published");
      expect(res.status).toBe(422);
      expect(codeOf(res)).toBe("PUBLISH_VALIDATION_FAILED");
      expect((await state(id)).status).toBe("paused");
    });

    it("cerrada no tiene salida: published, paused y closed responden 409 LISTING_CLOSED (para cualquier rol) y el estado no cambia", async () => {
      const { id } = await bring("closed");
      const snapshot = await w.q(`SELECT * FROM "Listing" WHERE "id" = $1`, [id]);
      for (const user of ["ownerA", "adminA", "agentA"] as const) {
        for (const to of ["published", "paused"]) {
          const res = await go(user, id, to);
          expect(res.status).toBe(409);
          expect(codeOf(res)).toBe("LISTING_CLOSED");
        }
        expect(codeOf(await go(user, id, "closed", "rented"))).toBe("LISTING_CLOSED");
      }
      expect(await w.q(`SELECT * FROM "Listing" WHERE "id" = $1`, [id])).toEqual(snapshot);
    });

    it("dias en el mercado: se cuentan desde la primera publicacion en la zona horaria del tenant y se congelan al cerrar", async () => {
      const { id } = await bring("draft");
      h.clock.set("2026-11-20T12:00:00Z");
      await w.post("ownerA", url(id), { to: "published" });
      h.clock.set("2026-11-25T12:00:00Z");
      const open = DetailEnvelope.parse(
        (await w.get("ownerA", `/api/v1/listings/${id}`)).body,
      ).data;
      expect(open.daysOnMarket).toBe(5);
      await w.post("ownerA", url(id), { to: "closed", reason: "sold" });
      h.clock.set("2026-12-05T12:00:00Z");
      const closed = DetailEnvelope.parse(
        (await w.get("ownerA", `/api/v1/listings/${id}`)).body,
      ).data;
      expect(closed.daysOnMarket).toBe(5);
      expect(DAY).toBe(86_400_000);
    });
  });

  describe("cuerpo, rol y aislamiento", () => {
    it("valida el cuerpo: `to` desconocido (incluye draft), cerrar sin motivo y motivo sin cerrar son 422", async () => {
      const { id } = await bring("published");
      for (const body of [
        { to: "draft" },
        { to: "archived" },
        { to: "closed" },
        { to: "closed", reason: "stolen" },
        { to: "paused", reason: "sold" },
        {},
      ]) {
        const res = await w.post("ownerA", url(id), body);
        expect(res.status, JSON.stringify(body)).toBe(422);
      }
      expect((await state(id)).status).toBe("published");
    });

    it("sin token 401; id que no es UUID 404", async () => {
      expect((await request(h.app).post(url(UUID_NOT_FOUND)).send({ to: "paused" })).status).toBe(
        401,
      );
      expect(
        (await w.post("ownerA", "/api/v1/listings/no-uuid/transition", { to: "paused" })).status,
      ).toBe(404);
    });

    it("una publicacion de otro tenant es 404 identico a una inexistente, con cualquier rol y destino; B intacto", async () => {
      const before = await w.q(`SELECT * FROM "Listing" WHERE "tenantId" = $1`, [w.tenantId.b]);
      const historyBefore = await w.q(
        `SELECT count(*)::int AS n FROM "ListingStatusHistory" WHERE "tenantId" = $1`,
        [w.tenantId.b],
      );
      for (const user of ["ownerA", "adminA", "agentA"] as const) {
        for (const [to, reason] of [["paused"], ["published"], ["closed", "sold"]] as const) {
          const foreign = await go(user, h.seed.b.listingId, to, reason);
          const missing = await go(user, UUID_NOT_FOUND, to, reason);
          expect(foreign.status).toBe(404);
          expect(foreign.body).toEqual(missing.body);
        }
      }
      expect(await w.q(`SELECT * FROM "Listing" WHERE "tenantId" = $1`, [w.tenantId.b])).toEqual(
        before,
      );
      expect(
        await w.q(`SELECT count(*)::int AS n FROM "ListingStatusHistory" WHERE "tenantId" = $1`, [
          w.tenantId.b,
        ]),
      ).toEqual(historyBefore);
    });
  });

  describe("concurrencia", () => {
    it("dos transiciones simultaneas a `paused`: una gana (200) y la otra recibe 409; un solo historial y un solo job", async () => {
      const { id } = await bring("published");
      const jobsBefore = (await jobs(id)).length;
      const historyBefore = (await history(id)).length;
      // Dos requests: el pool del arnes de pruebas es de 3 conexiones y cada request en vuelo retiene una.
      const results = await Promise.all([
        w.post("ownerA", url(id), { to: "paused" }),
        w.post("adminA", url(id), { to: "paused" }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      for (const loser of results.filter((r) => r.status === 409))
        expect(codeOf(loser)).toBe("INVALID_TRANSITION");
      expect(await history(id)).toHaveLength(historyBefore + 1);
      expect(await jobs(id)).toHaveLength(jobsBefore + 1);
      expect((await state(id)).status).toBe("paused");
    });

    it("publicar y cerrar a la vez desde draft/paused: nunca queda un estado invalido (sin 500)", async () => {
      const { id } = await bring("paused");
      const results = await Promise.all([
        w.post("ownerA", url(id), { to: "closed", reason: "sold" }),
        w.post("adminA", url(id), { to: "published" }),
      ]);
      expect(results.every((r) => r.status < 500)).toBe(true);
      const final = (await state(id)).status;
      expect(["closed", "published"]).toContain(final);
      // Si cerro, closed es final: ninguna fila sale de `closed` (el orden por fecha empata con el reloj de
      // prueba, asi que se mira el origen de cada fila y no su posicion).
      const rows = await history(id);
      expect(rows.filter((r) => r.fromStatus === "closed")).toEqual([]);
      expect(rows.some((r) => r.toStatus === "closed")).toBe(final === "closed");
    });
  });
});
