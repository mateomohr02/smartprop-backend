import { randomBytes } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { FakeSiteRevalidator } from "../../src/integrations/revalidate/index.js";
import { createDefaultCatalogReferenceRegistry } from "../../src/modules/catalog/catalog-references.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { createRevalidateHandler } from "../../src/worker/handlers/revalidate.handler.js";
import { reassignMergedNeighborhoods } from "../../src/worker/jobs/reassign-neighborhoods.js";
import { sweepMediaOrphans } from "../../src/worker/jobs/sweep-media-orphans.js";
import { FakeEmailSender } from "../../src/integrations/email/index.js";
import { registerEmailHandlers } from "../../src/worker/handlers/index.js";
import {
  cookieHeader,
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
} from "../../test-utils/auth-harness.js";
import { prepareInventoryWorld, type InventoryWorld } from "../../test-utils/inventory-fixtures.js";
import { outboxRows } from "../../test-utils/outbox.js";
import request from "supertest";

/**
 * M3-05 · L08 (revalidacion del sitio por outbox), reasignacion de barrios fusionados por tenant (E2E-08 en lo
 * que llega a la API) y barrido de huerfanos de Cloudinary. Postgres real con RLS (rol `app`), el runner real,
 * sitio y Cloudinary FALSOS. El tenant A tiene dominio y secreto; B tambien (para verificar que no se toca).
 */
describe("worker · revalidacion L08, reasignacion de barrios y barrido de huerfanos (M3-05)", () => {
  let h: AuthHarness;
  let w: InventoryWorld;
  const site = new FakeSiteRevalidator();
  const logs: unknown[] = [];
  const logger = {
    info: (o: unknown) => logs.push(o),
    warn: (o: unknown) => logs.push(o),
    error: (o: unknown) => logs.push(o),
  };
  const SECRET_A = randomBytes(12).toString("hex");
  const SECRET_B = randomBytes(12).toString("hex");

  beforeAll(async () => {
    h = await startAuthHarness();
  }, 180_000);
  afterEach(async () => {
    site.reset();
    logs.length = 0;
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });

  /** Columnas del sitio de `Tenant`: solo las modifica el superadmin (trigger `tenant_protect_columns`). */
  async function setTenantSite(
    tenantId: string,
    domain: string | null,
    secretEnc: string | null,
  ): Promise<void> {
    await h.migrator.query("BEGIN");
    try {
      await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await h.migrator.query(
        `UPDATE "Tenant" SET "domain" = $2, "revalidateSecretEnc" = $3 WHERE "id" = $1`,
        [tenantId, domain, secretEnc],
      );
      await h.migrator.query("COMMIT");
    } catch (error) {
      await h.migrator.query("ROLLBACK");
      throw error;
    }
  }

  async function setup(): Promise<void> {
    w = await prepareInventoryWorld(h);
    // El harness siembra jobs de ejemplo: cada prueba parte de una cola vacia.
    await h.migrator.query(`DELETE FROM "OutboxJob"`);
    await setTenantSite(
      w.tenantId.a,
      "inmo-a.example.com",
      h.cipher.encrypt(SECRET_A, w.tenantId.a),
    );
    await setTenantSite(
      w.tenantId.b,
      "inmo-b.example.com",
      h.cipher.encrypt(SECRET_B, w.tenantId.b),
    );
  }

  const runner = (maxAttempts = 5) => {
    const registry = new HandlerRegistry();
    registry.register(
      "revalidate",
      createRevalidateHandler({
        sequelize: h.sequelize,
        revalidator: site,
        cipher: h.cipher,
        logger,
        maxAttempts,
      }),
    );
    registerEmailHandlers(registry, {
      sequelize: h.sequelize,
      sender: new FakeEmailSender(),
      logger,
      maxAttempts,
      fallbackFromAddress: "avisos@smartprop.example.com",
      confirmationPerTenantPerHour: 60,
      adminAlertRecipients: ["alertas@smartprop.example.com"],
      appBaseUrl: "https://app.example.com",
    });
    return createOutboxRunner({
      sequelize: h.sequelize,
      registry,
      jitter: () => 0,
      config: { maxAttempts, backoffBaseMs: 1_000, backoffMaxMs: 60_000 },
    });
  };
  const revalidateJobs = (tenant: "a" | "b") =>
    outboxRows(h.migrator, `"type" = 'revalidate' AND "tenantId" = '${w.tenantId[tenant]}'`);

  /** Una publicacion publicada de A (encola `listing.published`). */
  async function publishedA(): Promise<{ propertyId: string; listingId: string }> {
    const ids = await w.publishableListing("ownerA");
    h.clock.advance(1_000);
    const res = await w.post("ownerA", `/api/v1/listings/${ids.listingId}/transition`, {
      to: "published",
    });
    expect(res.status, res.text).toBe(200);
    return ids;
  }

  describe("handler de `revalidate` (L08)", () => {
    it("rama feliz: llama al sitio de A con SU secreto, los tags tenant:A:* y listing:<id>; el job queda done; B no se toca", async () => {
      await setup();
      const { listingId } = await publishedA();
      h.clock.advance(1_000);
      const [job] = await revalidateJobs("a");
      const beforeB = await revalidateJobs("b");

      const summary = await runner().runOnce(h.clock, { tenantIds: [w.tenantId.a] });
      expect(summary).toMatchObject({ claimed: 1, done: 1, failed: 0 });
      expect(site.calls).toHaveLength(1);
      expect(site.calls[0]).toMatchObject({
        host: "inmo-a.example.com",
        secret: SECRET_A,
        idempotencyKey: job!.idempotencyKey,
      });
      expect(site.calls[0]!.tags).toEqual([
        `tenant:${w.tenantId.a}:listings`,
        `tenant:${w.tenantId.a}:sitemap`,
        `tenant:${w.tenantId.a}:locations`,
        `listing:${listingId}`,
      ]);
      expect(JSON.stringify(site.calls)).not.toContain(w.tenantId.b);
      expect((await revalidateJobs("a"))[0]!.status).toBe("done");
      expect(await revalidateJobs("b")).toEqual(beforeB);
    });

    it("un cambio de medios (sin listingId) revalida los tags de TODAS las publicaciones del inmueble", async () => {
      await setup();
      const { propertyId, listingId } = await publishedA();
      const second = await w.createListing("ownerA", propertyId, { operation: "rent" });
      await w.q(`DELETE FROM "OutboxJob"`);
      const { enqueueRevalidation } =
        await import("../../src/modules/listing/listing.revalidation.js");
      const { withTenantContext } = await import("../../src/shared/tenancy/index.js");
      await withTenantContext(h.sequelize, w.tenantId.a, () =>
        enqueueRevalidation({ propertyId, event: "media.changed" }, h.clock),
      );
      h.clock.advance(1_000);
      await runner().runOnce(h.clock, { tenantIds: [w.tenantId.a] });
      expect(site.calls[0]!.tags).toEqual(
        expect.arrayContaining([`listing:${listingId}`, `listing:${second}`]),
      );
    });

    it("sin dominio (el sitio aun no esta en produccion) no hay nada que invalidar: done sin llamar", async () => {
      await setup();
      await setTenantSite(w.tenantId.a, null, h.cipher.encrypt(SECRET_A, w.tenantId.a));
      await publishedA();
      h.clock.advance(1_000);
      const summary = await runner().runOnce(h.clock, { tenantIds: [w.tenantId.a] });
      expect(summary).toMatchObject({ claimed: 1, done: 1 });
      expect(site.calls).toHaveLength(0);
    });

    it("con dominio y sin REVALIDATE_SECRET falla (error de configuracion) sin revelar el dominio", async () => {
      await setup();
      await setTenantSite(w.tenantId.a, "inmo-a.example.com", null);
      await publishedA();
      h.clock.advance(1_000);
      const summary = await runner().runOnce(h.clock, { tenantIds: [w.tenantId.a] });
      expect(summary).toMatchObject({ retried: 1 });
      const [job] = await revalidateJobs("a");
      expect(job!.lastError).toMatch(/REVALIDATE_SECRET/);
      expect(job!.lastError).not.toContain("inmo-a.example.com");
    });

    it("un secreto cifrado para OTRO tenant no se puede usar (AAD = tenant): el job falla y no llama al sitio", async () => {
      await setup();
      await setTenantSite(
        w.tenantId.a,
        "inmo-a.example.com",
        h.cipher.encrypt(SECRET_B, w.tenantId.b),
      );
      await publishedA();
      h.clock.advance(1_000);
      expect(await runner().runOnce(h.clock, { tenantIds: [w.tenantId.a] })).toMatchObject({
        retried: 1,
      });
      expect(site.calls).toHaveLength(0);
    });

    it("el sitio no responde: reintento con backoff creciente; al volver, done; nunca hay alerta", async () => {
      await setup();
      await publishedA();
      h.clock.advance(1_000);
      site.failNext = 2;
      const run = runner(5);
      expect(await run.runOnce(h.clock, { tenantIds: [w.tenantId.a] })).toMatchObject({
        retried: 1,
      });
      const [afterFirst] = await revalidateJobs("a");
      expect([afterFirst!.status, afterFirst!.attempts]).toEqual(["pending", 1]);
      expect(afterFirst!.lastError).toMatch(/unavailable/i);
      const firstDelay = afterFirst!.nextRunAt.getTime() - h.clock.now().getTime();
      // Antes del backoff no se reintenta.
      expect(await run.runOnce(h.clock, { tenantIds: [w.tenantId.a] })).toMatchObject({
        claimed: 0,
      });
      h.clock.advance(1_000);
      await run.runOnce(h.clock, { tenantIds: [w.tenantId.a] });
      const [afterSecond] = await revalidateJobs("a");
      const secondDelay = afterSecond!.nextRunAt.getTime() - h.clock.now().getTime();
      expect(secondDelay).toBeGreaterThan(firstDelay); // espera creciente
      h.clock.advance(secondDelay);
      expect(await run.runOnce(h.clock, { tenantIds: [w.tenantId.a] })).toMatchObject({ done: 1 });
      expect((await revalidateJobs("a"))[0]!.status).toBe("done");
      expect(await outboxRows(h.migrator, `"type" = 'admin_alert'`)).toHaveLength(0);
    });

    it("tras N fallos el job queda failed y se encola UN admin_alert del tenant, solo con el id del inmueble (L08: alerta en backoffice)", async () => {
      await setup();
      const { propertyId } = await publishedA();
      h.clock.advance(1_000);
      site.alwaysFail = true;
      const run = runner(2);
      await run.runOnce(h.clock, { tenantIds: [w.tenantId.a] });
      expect(await outboxRows(h.migrator, `"type" = 'admin_alert'`)).toHaveLength(0);
      h.clock.advance(60_000);
      expect(await run.runOnce(h.clock, { tenantIds: [w.tenantId.a] })).toMatchObject({
        failed: 1,
      });
      const [failed] = await revalidateJobs("a");
      expect(failed).toMatchObject({ status: "failed", attempts: 2 });
      const alerts = await outboxRows(h.migrator, `"type" = 'admin_alert'`);
      expect(alerts).toHaveLength(1);
      // El aviso se encola con el tenant del inmueble y lo procesa el handler de admin_alert (provisional)
      // en la misma pasada, sin fallar.
      expect(alerts[0]).toMatchObject({ tenantId: w.tenantId.a, status: "done", lastError: null });
      const { rows } = await h.migrator.query(`SELECT "payload" FROM "OutboxJob" WHERE "id" = $1`, [
        alerts[0]!.id,
      ]);
      expect(rows[0].payload).toEqual({ propertyId, event: "revalidation.failed" });
      expect(await run.runOnce(h.clock, { tenantIds: [w.tenantId.a] })).toMatchObject({
        claimed: 0,
      });
      // Ni el secreto, ni el dominio, ni los tags aparecen en logs ni en `lastError`.
      const everything = JSON.stringify([logs, await outboxRows(h.migrator)]);
      expect(everything).not.toMatch(
        new RegExp(`${SECRET_A}|${SECRET_B}|inmo-a[.]example|tenant:`),
      );
    });

    it("consolidacion: dos cambios seguidos del mismo inmueble se resuelven con UNA llamada al sitio", async () => {
      await setup();
      const { listingId, propertyId } = await publishedA();
      const url = `/api/v1/listings/${listingId}`;
      const body = (price: number) => ({
        priceAmount: price,
        priceCurrency: "USD",
        priceVisible: true,
        isFeatured: false,
      });
      await w.put("ownerA", url, body(111_000));
      await w.put("ownerA", url, body(222_000));
      expect((await revalidateJobs("a")).length).toBe(3);
      // Otro inmueble de A con su propio cambio: NO se consolida con el anterior.
      const other = await w.publishableListing("ownerA");
      await w.post("ownerA", `/api/v1/listings/${other.listingId}/transition`, { to: "published" });
      h.clock.advance(1_000);

      const summary = await runner().runOnce(h.clock, { tenantIds: [w.tenantId.a] });
      expect(summary).toMatchObject({ failed: 0 });
      const pending = await outboxRows(
        h.migrator,
        `"type" = 'revalidate' AND "status" = 'pending' AND "tenantId" = '${w.tenantId.a}'`,
      );
      expect(pending).toHaveLength(0);
      // Una llamada por inmueble (2), no una por job (4).
      expect(site.calls).toHaveLength(2);
      const tagged = site.calls.map((c) => c.tags.filter((t) => t.startsWith("listing:")));
      expect(tagged).toEqual(
        expect.arrayContaining([[`listing:${listingId}`], [`listing:${other.listingId}`]]),
      );
      expect(propertyId).toBeDefined();
    });

    it("si la llamada falla, los jobs repetidos NO se consolidan (ninguno se pierde)", async () => {
      await setup();
      const { listingId } = await publishedA();
      await w.put("ownerA", `/api/v1/listings/${listingId}`, {
        priceAmount: 1_000,
        priceCurrency: "USD",
        priceVisible: true,
        isFeatured: false,
      });
      h.clock.advance(1_000);
      site.alwaysFail = true;
      const run = runner();
      await run.runOnce(h.clock, { tenantIds: [w.tenantId.a] });
      expect((await revalidateJobs("a")).map((j) => j.status)).toEqual(["pending", "pending"]);
      // El sitio vuelve: UNA llamada resuelve los dos (consolidados) y no queda nada pendiente.
      site.alwaysFail = false;
      site.calls.length = 0;
      h.clock.advance(3_600_000);
      await run.runOnce(h.clock, { tenantIds: [w.tenantId.a] });
      expect(site.calls).toHaveLength(1);
      expect((await revalidateJobs("a")).map((j) => j.status)).toEqual(["done", "done"]);
    });

    it("idempotencia: una segunda pasada no vuelve a llamar al sitio", async () => {
      await setup();
      await publishedA();
      h.clock.advance(1_000);
      const run = runner();
      await run.runOnce(h.clock);
      const calls = site.calls.length;
      expect(calls).toBeGreaterThan(0);
      expect(await run.runOnce(h.clock)).toMatchObject({ claimed: 0 });
      expect(site.calls).toHaveLength(calls);
    });

    it("un payload con forma inesperada falla el job (no se descarta en silencio)", async () => {
      await setup();
      await w.q(
        `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey","nextRunAt","payload")
         VALUES ($1,'revalidate','x:bad',$2,'{"event":"x"}')`,
        [w.tenantId.a, h.clock.now()],
      );
      expect(await runner().runOnce(h.clock, { tenantIds: [w.tenantId.a] })).toMatchObject({
        retried: 1,
      });
      expect(site.calls).toHaveLength(0);
    });
  });

  describe("reasignacion de Property.neighborhoodId tras una fusion (E2E-08 hasta donde llega la API)", () => {
    async function adminToken(): Promise<string> {
      const first = await request(h.app)
        .post("/api/v1/auth/login")
        .send(loginBody(h.passwords.root));
      const challenge = parseSetCookies(first).sp_2fa!.value;
      const res = await request(h.app)
        .post("/api/v1/auth/login/2fa")
        .set("Cookie", cookieHeader({ challenge }))
        .send({ code: h.totp() });
      expect(res.status).toBe(200);
      return parseSetCookies(res).sp_access!.value;
    }
    const registry = () => {
      return createDefaultCatalogReferenceRegistry();
    };
    const reassign = (tenantIds?: string[]) =>
      reassignMergedNeighborhoods(
        { sequelize: h.sequelize, references: registry().tenantReferences(), logger },
        h.clock,
        tenantIds ? { tenantIds } : {},
      );
    const hood = async (propertyId: string) =>
      (
        await w.q<{ neighborhoodId: string | null }>(
          `SELECT "neighborhoodId" FROM "Property" WHERE "id" = $1`,
          [propertyId],
        )
      )[0]!.neighborhoodId;

    async function mergedWorld() {
      await setup();
      const source = await w.insertNeighborhood({
        localityId: w.geo.localityId,
        name: "Barrio Duplicado",
        slug: "barrio-duplicado",
        status: "pending_review",
        tenant: "a",
      });
      const target = await w.insertNeighborhood({
        localityId: w.geo.localityId,
        name: "Barrio Original",
        slug: "barrio-original",
        status: "approved",
      });
      const live = await publishedA();
      const draft = await w.publishableListing("ownerA");
      // B: un inmueble en el barrio aprobado (el origen es invisible para B).
      const bProperty = await w.createProperty("ownerB", { neighborhoodId: target });
      for (const id of [live.propertyId, draft.propertyId]) {
        await w.q(`UPDATE "Property" SET "neighborhoodId" = $2 WHERE "id" = $1`, [id, source]);
      }
      await w.q(`DELETE FROM "OutboxJob"`);
      const res = await request(h.app)
        .post(`/api/v1/admin/catalog/${source}/merge`)
        .set({ Authorization: `Bearer ${await adminToken()}` })
        .send({ targetId: target });
      return { res, source, target, live, draft, bProperty };
    }

    it("la fusion NO toca la tabla de tenant; el worker reasigna por tenant y la publicacion queda en el barrio correcto", async () => {
      const { res, source, target, live, draft, bProperty } = await mergedWorld();
      expect(res.status, res.text).toBe(200);
      // Bajo D20 la fusion (superadmin) no escribe `Property`: sigue apuntando al alias.
      expect(res.body.data.reassigned).toEqual({});
      expect(await hood(live.propertyId)).toBe(source);

      const beforeB = JSON.stringify(
        await w.q(`SELECT * FROM "Property" WHERE "tenantId" = $1`, [w.tenantId.b]),
      );
      const summary = await reassign([w.tenantId.a]);
      expect(summary).toMatchObject({ tenants: 1, reassigned: { Property: 2 }, tenantErrors: 0 });
      expect(await hood(live.propertyId)).toBe(target);
      expect(await hood(draft.propertyId)).toBe(target);
      expect(
        JSON.stringify(await w.q(`SELECT * FROM "Property" WHERE "tenantId" = $1`, [w.tenantId.b])),
      ).toBe(beforeB);
      expect(await hood(bProperty)).toBe(target);

      // Revalida el sitio solo del inmueble con publicacion fuera del borrador.
      const jobs = await revalidateJobs("a");
      expect(jobs).toHaveLength(1);
      const { rows } = await h.migrator.query(`SELECT "payload" FROM "OutboxJob" WHERE "id" = $1`, [
        jobs[0]!.id,
      ]);
      expect(rows[0].payload).toEqual({ propertyId: live.propertyId, event: "property.updated" });
      expect(await revalidateJobs("b")).toHaveLength(0);
    });

    it("idempotente: una segunda pasada no mueve nada ni encola de nuevo", async () => {
      await mergedWorld();
      await reassign();
      const jobs = (await revalidateJobs("a")).length;
      expect(await reassign()).toMatchObject({ reassigned: { Property: 0 } });
      expect((await revalidateJobs("a")).length).toBe(jobs);
    });

    it("carrera fusionar↔editar: una edicion posterior a la fusion que elige el alias converge al destino", async () => {
      const { source, target, live } = await mergedWorld();
      await reassign();
      const edit = await w.put(
        "ownerA",
        `/api/v1/properties/${live.propertyId}`,
        w.propertyBody({ neighborhoodId: source }),
      );
      expect(edit.status, edit.text).toBe(200);
      expect(await hood(live.propertyId)).toBe(source);
      await reassign();
      expect(await hood(live.propertyId)).toBe(target);
    });

    it("carrera fusionar↔editar: la reasignacion concurrente con una edicion a OTRO barrio no pisa la edicion", async () => {
      const { live } = await mergedWorld();
      const other = await w.insertNeighborhood({
        localityId: w.geo.localityId,
        name: "Barrio Tercero",
        slug: "barrio-tercero",
        status: "approved",
      });
      const [edit] = await Promise.all([
        w.put(
          "ownerA",
          `/api/v1/properties/${live.propertyId}`,
          w.propertyBody({ neighborhoodId: other }),
        ),
        reassign([w.tenantId.a]),
      ]);
      expect(edit.status, edit.text).toBe(200);
      expect(await hood(live.propertyId)).toBe(other);
    });

    it("un tenant que falla se registra y no corta al resto", async () => {
      await mergedWorld();
      const bad = { table: "Property", column: "neighborhoodId", scope: "tenant" as const };
      const summary = await reassignMergedNeighborhoods(
        {
          sequelize: h.sequelize,
          references: [{ ...bad, column: "columnaInexistente" }],
          logger,
        },
        h.clock,
      );
      expect(summary.tenantErrors).toBeGreaterThanOrEqual(2);
      expect(JSON.stringify(logs)).not.toMatch(/Barrio Duplicado/);
    });
  });

  describe("barrido de huerfanos de Cloudinary (media-orphans)", () => {
    const GRACE = 24 * 3_600_000;
    const sweep = (tenantIds?: string[]) =>
      sweepMediaOrphans(
        { sequelize: h.sequelize, storage: h.mediaStorage, logger, graceMs: GRACE },
        h.clock,
        tenantIds ? { tenantIds } : {},
      );
    const file = (
      tenant: "a" | "b",
      propertyId: string,
      name: string,
      ageMs: number,
      resourceType: "image" | "video" = "image",
    ) => {
      const publicId = `smartprop/${w.tenantId[tenant]}/properties/${propertyId}/${name}`;
      h.mediaStorage.addResource({
        publicId,
        resourceType,
        format: resourceType === "video" ? "mp4" : "jpg",
        bytes: 10,
        createdAt: new Date(h.clock.now().getTime() - ageMs),
      });
      return publicId;
    };

    it("borra solo lo no registrado, viejo y dentro de la carpeta de SUS inmuebles; B no se toca; es idempotente", async () => {
      await setup();
      const pa = await w.createProperty("ownerA");
      const pb = await w.createProperty("ownerB");
      const registeredId = file("a", pa, "foto_0", 3 * GRACE);
      await w.addImage("a", pa, { position: 0 });
      const orphanImage = file("a", pa, "huerfana", 3 * GRACE);
      const orphanVideo = file("a", pa, "video_huerfano", 3 * GRACE, "video");
      const recent = file("a", pa, "recien_subida", 1_000);
      const outsidePattern = `smartprop/${w.tenantId.a}/properties/${pa}/sub/carpeta`;
      h.mediaStorage.addResource({
        publicId: outsidePattern,
        resourceType: "image",
        format: "jpg",
        bytes: 1,
        createdAt: new Date(0),
      });
      const logoA = `smartprop/${w.tenantId.a}/branding/logo`;
      h.mediaStorage.addResource({
        publicId: logoA,
        resourceType: "image",
        format: "png",
        bytes: 1,
        createdAt: new Date(0),
      });
      const orphanB = file("b", pb, "huerfana_de_B", 3 * GRACE);

      const result = await sweep([w.tenantId.a]);
      expect(result).toMatchObject({ tenants: 1, orphans: 2, destroyed: 2, tenantErrors: 0 });
      expect(h.mediaStorage.destroyed.map((d) => d.publicId).sort()).toEqual(
        [orphanImage, orphanVideo].sort(),
      );
      for (const kept of [registeredId, recent, outsidePattern, logoA, orphanB]) {
        expect(h.mediaStorage.hasResource(kept), kept).toBe(true);
      }
      // El proveedor solo recibio pedidos con el prefijo de la carpeta de inmuebles de A.
      expect(
        h.mediaStorage.listed.every((l) => l.prefix === `smartprop/${w.tenantId.a}/properties/`),
      ).toBe(true);

      // Idempotente.
      expect(await sweep([w.tenantId.a])).toMatchObject({ orphans: 0, destroyed: 0 });
      // Pasada completa: ahora si limpia el huerfano de B (con SU carpeta).
      expect(await sweep()).toMatchObject({ destroyed: 1 });
      expect(h.mediaStorage.hasResource(orphanB)).toBe(false);
    });

    it("un `destroy` fallido (archivo huerfano que quedo tras borrar la fila) se reintenta en la pasada siguiente", async () => {
      await setup();
      const pa = await w.createProperty("ownerA");
      const orphan = file("a", pa, "huerfana", 3 * GRACE);
      h.mediaStorage.failDestroy = 1;
      expect(await sweep([w.tenantId.a])).toMatchObject({
        orphans: 1,
        destroyed: 0,
        destroyFailed: 1,
      });
      expect(h.mediaStorage.hasResource(orphan)).toBe(true);
      expect(await sweep([w.tenantId.a])).toMatchObject({ destroyed: 1, destroyFailed: 0 });
      expect(h.mediaStorage.hasResource(orphan)).toBe(false);
    });

    it("pagina el listado del proveedor", async () => {
      await setup();
      const pa = await w.createProperty("ownerA");
      for (let i = 0; i < 5; i += 1) file("a", pa, `h${String(i)}`, 3 * GRACE);
      h.mediaStorage.listPageSize = 2;
      expect(await sweep([w.tenantId.a])).toMatchObject({ scanned: 5, destroyed: 5 });
      h.mediaStorage.listPageSize = 100;
    });

    it("si el proveedor falla al listar, el tenant se cuenta como error y no se borra nada", async () => {
      await setup();
      const pa = await w.createProperty("ownerA");
      const orphan = file("a", pa, "huerfana", 3 * GRACE);
      h.mediaStorage.failList = 1;
      expect(await sweep([w.tenantId.a])).toMatchObject({ tenantErrors: 1, destroyed: 0 });
      expect(h.mediaStorage.hasResource(orphan)).toBe(true);
    });
  });
});
