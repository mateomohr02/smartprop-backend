import { randomUUID } from "node:crypto";
import {
  ApiErrorResponseSchema,
  ListingListItemDtoSchema,
  PanelSessionResponseSchema,
  UserLookupListResponseSchema,
  UtmLinkResponseSchema,
  apiSuccessSchema,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  startMetricsPanelWorld,
  type MetricsPanelWorld,
} from "../../test-utils/metrics-panel-world.js";

const CORDOBA = "America/Argentina/Cordoba";
const NOW = "2026-11-14T12:00:00Z"; // 09:00 del 14 en Cordoba; la ventana de 30 dias va del 2026-10-16 al 2026-11-14

/**
 * Cierre de la API del panel (M5-05/M6-05): `GET /session`, `GET /users/lookup`, `POST /utm-links` y los conteos
 * `leadCount` / `visits30d` del listado de publicaciones. Postgres real con RLS y dos tenants. Valida contra los
 * schemas de `packages/shared`, los roles (todos), el rate limit y que nada cruza de un tenant a otro.
 */
describe("cierre de la API del panel (M5-05/M6-05)", () => {
  let w: MetricsPanelWorld;

  beforeAll(async () => {
    w = await startMetricsPanelWorld({ partitions: { from: "2026-11-01", to: "2026-11-20" } });
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });
  beforeEach(async () => {
    await w.clearMetrics();
    await w.q(`DELETE FROM "Lead"`);
    await w.q(`DELETE FROM "Contact"`);
    await w.setTimezone("a", CORDOBA);
    await w.setTimezone("b", CORDOBA);
    w.h.clock.set(NOW);
  });

  const post = (user: Parameters<MetricsPanelWorld["get"]>[0], url: string, body: object) =>
    request(w.app).post(url).set(w.w.as(user)).send(body);
  const fail = (res: request.Response, status: number, code?: string) => {
    expect(res.status).toBe(status);
    const body = ApiErrorResponseSchema.parse(res.body);
    if (code) expect(body.code).toBe(code);
  };

  /** UPDATE de `Tenant` como el backoffice (el trigger deja las columnas del dominio solo al superadmin). */
  async function asSuperadmin(sql: string, params: unknown[]): Promise<void> {
    await w.h.migrator.query("BEGIN");
    try {
      await w.h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await w.h.migrator.query(sql, params);
      await w.h.migrator.query("COMMIT");
    } catch (error) {
      await w.h.migrator.query("ROLLBACK");
      throw error;
    }
  }

  async function addLead(tenant: "a" | "b", listingId: string): Promise<void> {
    const unique = randomUUID().slice(0, 8);
    const [contact] = await w.q<{ id: string }>(
      `INSERT INTO "Contact" ("tenantId","name","emailNorm") VALUES ($1,$2,$3) RETURNING "id"`,
      [w.tenantId[tenant], `Persona ${unique}`, `persona-${unique}@example.com`],
    );
    await w.q(
      `INSERT INTO "Lead" ("tenantId","contactId","listingId","source","channel","locale") VALUES ($1,$2,$3,'form','direct','es')`,
      [w.tenantId[tenant], contact!.id, listingId],
    );
  }

  async function addViews(
    tenant: "a" | "b",
    listingId: string,
    day: string,
    count: number,
  ): Promise<void> {
    await w.q(
      `INSERT INTO "MetricSummary" ("tenantId","day","eventType","pageType","entityId","device","count","uniqueVisitors","entries")
       VALUES ($1,$2::date,'property_view','property_detail',$3,'desktop',$4,1,0)`,
      [w.tenantId[tenant], day, listingId, count],
    );
  }

  /** Marca un dia como resumido (el resto de los dias se agregan en vivo del crudo). */
  async function markSummarized(tenant: "a" | "b", day: string): Promise<void> {
    await w.q(
      `INSERT INTO "MetricSummaryDay" ("tenantId","day","timezone","windowStart","windowEnd","events","searches","uniqueVisitors")
       VALUES ($1,$2::date,$3,$2::date,$2::date + 1,1,0,1) ON CONFLICT DO NOTHING`,
      [w.tenantId[tenant], day, CORDOBA],
    );
  }

  describe("GET /session", () => {
    it("devuelve userId, rol, tenantId y zona horaria de la sesion, sin PII, a cada rol", async () => {
      for (const [user, role] of [
        ["ownerA", "owner"],
        ["adminA", "admin"],
        ["agentA", "agent"],
      ] as const) {
        const res = await w.get(user, "/api/v1/session");
        expect(res.status, user).toBe(200);
        const session = PanelSessionResponseSchema.parse(res.body).data!;
        expect(session).toEqual({
          userId: w.w.userId[user],
          role,
          tenantId: w.tenantId.a,
          tenant: { timezone: CORDOBA },
        });
        expect(res.text).not.toMatch(/@example\.com|Usuario |passwordHash/);
        expect(res.headers["cache-control"]).toBe("private, no-store");
      }
    });

    it("refleja la zona horaria del tenant y no mezcla tenants", async () => {
      await w.setTimezone("b", "America/Argentina/Buenos_Aires");
      const b = PanelSessionResponseSchema.parse(
        (await w.get("ownerB", "/api/v1/session")).body,
      ).data!;
      expect(b.tenantId).toBe(w.tenantId.b);
      expect(b.tenant).toEqual({ timezone: "America/Argentina/Buenos_Aires" });
      const a = PanelSessionResponseSchema.parse(
        (await w.get("ownerA", "/api/v1/session")).body,
      ).data!;
      expect(a.tenant).toEqual({ timezone: CORDOBA });
      expect(JSON.stringify(a)).not.toContain(w.tenantId.b);
    });

    it("401 sin token; un usuario inactivo no entra", async () => {
      fail(await request(w.app).get("/api/v1/session"), 401, "UNAUTHORIZED");
      expect((await w.get("inactiveA", "/api/v1/session")).status).toBe(401);
    });
  });

  describe("GET /users/lookup", () => {
    const LookupEnvelope = apiSuccessSchema(UserLookupListResponseSchema);

    it("lo leen los tres roles: solo usuarios ACTIVOS del tenant, con id y nombre y nada mas", async () => {
      for (const user of ["ownerA", "adminA", "agentA"] as const) {
        const res = await w.get(user, "/api/v1/users/lookup");
        expect(res.status, user).toBe(200);
        const list = LookupEnvelope.parse(res.body).data!;
        expect(list.map((item) => item.id).sort()).toEqual(
          [w.w.userId.ownerA, w.w.userId.adminA, w.w.userId.agentA].sort(),
        );
        for (const item of res.body.data as Record<string, unknown>[]) {
          expect(Object.keys(item).sort()).toEqual(["id", "name"]);
        }
        expect(res.text).not.toMatch(/@example\.com|role|isActive|tenantId|passwordHash/);
      }
    });

    it("excluye a los inactivos y a los usuarios de otros tenants; orden estable por nombre", async () => {
      const res = await w.get("agentA", "/api/v1/users/lookup");
      const list = LookupEnvelope.parse(res.body).data!;
      expect(list.map((item) => item.id)).not.toContain(w.w.userId.inactiveA);
      expect(list.map((item) => item.id)).not.toContain(w.w.userId.ownerB);
      expect(list.map((item) => item.id)).not.toContain(w.w.userId.agentB);
      const names = list.map((item) => item.name);
      expect(names).toEqual([...names].sort((x, y) => x.localeCompare(y, "en")));
      expect((await w.get("agentA", "/api/v1/users/lookup")).body).toEqual(res.body);
      const b = LookupEnvelope.parse((await w.get("agentB", "/api/v1/users/lookup")).body).data!;
      expect(b.map((item) => item.id).sort()).toEqual(
        [w.w.userId.ownerB, w.w.userId.agentB].sort(),
      );
    });

    it("401 sin token y 429 al pasar el limite por usuario (60 por minuto)", async () => {
      fail(await request(w.app).get("/api/v1/users/lookup"), 401, "UNAUTHORIZED");
      let last = 200;
      for (let i = 0; i < 61; i += 1) {
        last = (await w.get("adminA", "/api/v1/users/lookup")).status;
      }
      expect(last).toBe(429);
    });
  });

  describe("POST /utm-links", () => {
    const home = { destination: { kind: "home" }, placement: "instagram_bio" };
    const listingBody = (listingId: string, extra: object = {}) => ({
      destination: { kind: "listing", listingId },
      placement: "tiktok",
      ...extra,
    });
    const urlOf = (res: request.Response) => UtmLinkResponseSchema.parse(res.body).data!.url;
    const counts = async () => ({
      outbox: await w.q(`SELECT count(*) AS n FROM "OutboxJob"`),
      audit: await w.q(`SELECT count(*) AS n FROM "AuditLog"`),
    });

    it("home: dominio del tenant + UTM del lugar de compartir, para todos los roles", async () => {
      for (const user of ["ownerA", "adminA", "agentA"] as const) {
        const res = await post(user, "/api/v1/utm-links", home);
        expect(res.status, user).toBe(200);
        expect(urlOf(res)).toBe(
          `https://${w.h.seed.a.domain}/?utm_source=instagram&utm_medium=social&utm_content=bio`,
        );
      }
    });

    it("publicacion: ruta publica /<operacion>/<slug> del idioma principal + UTM y campania", async () => {
      const res = await post("ownerA", "/api/v1/utm-links", {
        ...listingBody(w.h.seed.a.listingId),
        campaign: "Loteo-Norte",
      });
      expect(res.status).toBe(200);
      expect(urlOf(res)).toBe(
        `https://${w.h.seed.a.domain}/venta/${w.h.seed.a.translationSlug}?utm_source=tiktok&utm_medium=social&utm_campaign=loteo-norte`,
      );
    });

    it("usa el idioma principal del sitio publicado (portugues: /venda/<slug>)", async () => {
      const [site] = await w.q<{ publishedConfig: { locales: object } }>(
        `SELECT "publishedConfig" FROM "TenantSite" WHERE "tenantId" = $1`,
        [w.tenantId.a],
      );
      const config = {
        ...site!.publishedConfig,
        locales: { default: "pt", enabled: ["pt", "es"] },
      };
      await w.q(`UPDATE "TenantSite" SET "publishedConfig" = $2::jsonb WHERE "tenantId" = $1`, [
        w.tenantId.a,
        JSON.stringify(config),
      ]);
      try {
        // Sin traduccion en el idioma principal no hay pagina publica: 409.
        fail(
          await post("ownerA", "/api/v1/utm-links", listingBody(w.h.seed.a.listingId)),
          409,
          "CONFLICT",
        );
        await w.q(
          `INSERT INTO "ListingTranslation" ("tenantId","listingId","locale","slug","title","description")
           VALUES ($1,$2,'pt','casa-com-piscina','Casa com piscina','')`,
          [w.tenantId.a, w.h.seed.a.listingId],
        );
        const res = await post("ownerA", "/api/v1/utm-links", listingBody(w.h.seed.a.listingId));
        expect(urlOf(res)).toBe(
          `https://${w.h.seed.a.domain}/venda/casa-com-piscina?utm_source=tiktok&utm_medium=social`,
        );
      } finally {
        await w.q(`DELETE FROM "ListingTranslation" WHERE "tenantId" = $1 AND "locale" = 'pt'`, [
          w.tenantId.a,
        ]);
        await w.q(`UPDATE "TenantSite" SET "publishedConfig" = $2::jsonb WHERE "tenantId" = $1`, [
          w.tenantId.a,
          JSON.stringify(site!.publishedConfig),
        ]);
      }
    });

    it("la publicacion de otro tenant es 404 identico a una inexistente; un tenantId del body se ignora", async () => {
      const foreign = await post("ownerA", "/api/v1/utm-links", listingBody(w.h.seed.b.listingId));
      const missing = await post("ownerA", "/api/v1/utm-links", listingBody(randomUUID()));
      fail(foreign, 404, "NOT_FOUND");
      expect(foreign.body).toEqual(missing.body);
      expect(foreign.text).not.toContain(w.h.seed.b.domain);
      const injected = await post("ownerA", "/api/v1/utm-links", {
        ...home,
        tenantId: w.tenantId.b,
      });
      expect(urlOf(injected)).toContain(w.h.seed.a.domain);
    });

    it("409 si el tenant no tiene dominio, o si la publicacion no esta publicada", async () => {
      await asSuperadmin(`UPDATE "Tenant" SET "domain" = NULL WHERE "id" = $1`, [w.tenantId.a]);
      try {
        fail(await post("ownerA", "/api/v1/utm-links", home), 409, "CONFLICT");
        fail(
          await post("ownerA", "/api/v1/utm-links", listingBody(w.h.seed.a.listingId)),
          409,
          "CONFLICT",
        );
      } finally {
        await asSuperadmin(`UPDATE "Tenant" SET "domain" = $2 WHERE "id" = $1`, [
          w.tenantId.a,
          w.h.seed.a.domain,
        ]);
      }
      await w.q(`UPDATE "Listing" SET "status" = 'paused' WHERE "id" = $1`, [w.h.seed.a.listingId]);
      try {
        const res = await post("ownerA", "/api/v1/utm-links", listingBody(w.h.seed.a.listingId));
        fail(res, 409, "CONFLICT");
        expect(res.body.message).toMatch(/publicadas/);
      } finally {
        await w.q(`UPDATE "Listing" SET "status" = 'published' WHERE "id" = $1`, [
          w.h.seed.a.listingId,
        ]);
      }
    });

    it("422 con un destino, lugar o campania invalidos; 401 sin token", async () => {
      fail(await request(w.app).post("/api/v1/utm-links").send(home), 401, "UNAUTHORIZED");
      for (const body of [
        { ...home, placement: "facebook" },
        { ...home, destination: { kind: "post" } },
        { ...home, destination: { kind: "listing", listingId: "no-es-uuid" } },
        { ...home, campaign: "con espacios!" },
        {},
      ]) {
        fail(await post("ownerA", "/api/v1/utm-links", body), 422, "VALIDATION_ERROR");
      }
    });

    it("no tiene efectos secundarios: ni outbox ni auditoria", async () => {
      const before = await counts();
      await post("agentA", "/api/v1/utm-links", home);
      await post("agentA", "/api/v1/utm-links", listingBody(w.h.seed.a.listingId));
      expect(await counts()).toEqual(before);
    });
  });

  describe("GET /listings: leadCount y visits30d", () => {
    const items = async (user: Parameters<MetricsPanelWorld["get"]>[0] = "ownerA") => {
      const res = await w.get(user, "/api/v1/listings?pageSize=100");
      expect(res.status).toBe(200);
      return (res.body.data.items as unknown[]).map((item) => ListingListItemDtoSchema.parse(item));
    };
    const byId = async (id: string, user: Parameters<MetricsPanelWorld["get"]>[0] = "ownerA") =>
      (await items(user)).find((item) => item.id === id)!;

    it("sin dias resumidos visits30d sale en vivo del crudo (tiempo real, nunca null); leadCount cuenta los leads de la publicacion", async () => {
      await addLead("a", w.h.seed.a.listingId);
      await addLead("a", w.h.seed.a.listingId);
      const listing = w.h.seed.a.listingId;
      expect((await byId(listing)).visits30d).toBe(0);
      expect((await byId(listing)).leadCount).toBe(2);
      // Una visita de hoy (el reloj del mundo es el 14, 09:00 en Cordoba) suma en la respuesta siguiente, sin cron.
      await w.event("a", "2026-11-14T12:00:00Z", {
        eventType: "property_view",
        pageType: "property_detail",
        listingId: listing,
        visitor: "ana",
      });
      expect((await byId(listing)).visits30d).toBe(1);
    });

    it("MET-06: vivo == resumen; las visitas de la columna no cambian cuando el cron resume el dia, y B no suma", async () => {
      const listing = w.h.seed.a.listingId;
      for (const [at, visitor] of [
        ["2026-11-13T13:00:00Z", "a"],
        ["2026-11-13T14:00:00Z", "b"],
        ["2026-11-14T10:00:00Z", "c"],
      ] as const) {
        await w.event("a", at, {
          eventType: "property_view",
          pageType: "property_detail",
          listingId: listing,
          visitor,
        });
      }
      await w.event("b", "2026-11-13T13:00:00Z", {
        eventType: "property_view",
        pageType: "property_detail",
        listingId: w.h.seed.b.listingId,
        visitor: "z",
      });
      const live = (await byId(listing)).visits30d;
      expect(live).toBe(3);
      await w.summarize("2026-11-14T12:00:00Z"); // resume hasta el 13; el 14 sigue en vivo
      expect((await byId(listing)).visits30d).toBe(live);
      expect((await byId(w.h.seed.b.listingId, "ownerB")).visits30d).toBe(1);
    });

    it("suma las visitas de los ultimos 30 dias resumidos y deja afuera las anteriores", async () => {
      const listing = w.h.seed.a.listingId;
      await markSummarized("a", "2026-11-13");
      await addViews("a", listing, "2026-11-13", 4);
      await addViews("a", listing, "2026-10-16", 6); // primer dia de la ventana (14/11 - 29)
      await addViews("a", listing, "2026-10-15", 100); // un dia antes: afuera
      expect((await byId(listing)).visits30d).toBe(10);
    });

    it("una publicacion sin visitas ni leads vale 0 (hay resumenes) y la ventana usa el dia del tenant", async () => {
      await markSummarized("a", "2026-11-13");
      const propertyId = await w.w.createProperty("ownerA");
      const created = await post("ownerA", "/api/v1/listings", {
        propertyId,
        operation: "rent",
        priceAmount: 1000,
        priceCurrency: "USD",
        translations: [{ locale: "es", title: "Aviso sin actividad", description: "" }],
      });
      expect(created.status).toBe(201);
      const empty = await byId(created.body.data.id as string);
      expect(empty.leadCount).toBe(0);
      expect(empty.visits30d).toBe(0);
      // 02:00 UTC del 15/11 = 23:00 del 14 en Cordoba: el 14 todavia es "hoy"; el 15 no entra.
      await addViews("a", w.h.seed.a.listingId, "2026-11-15", 50);
      w.h.clock.set("2026-11-15T02:00:00Z");
      expect((await byId(w.h.seed.a.listingId)).visits30d).toBe(0);
    });

    it("una pagina entera sale de una sola agregacion (sin N+1) y cada fila lleva lo suyo", async () => {
      await markSummarized("a", "2026-11-13");
      const second = await post("ownerA", "/api/v1/listings", {
        propertyId: await w.w.createProperty("ownerA"),
        operation: "rent",
        priceAmount: 500,
        priceCurrency: "USD",
        translations: [{ locale: "es", title: "Segundo aviso", description: "" }],
      });
      const secondId = second.body.data.id as string;
      await addLead("a", w.h.seed.a.listingId);
      await addLead("a", secondId);
      await addLead("a", secondId);
      await addViews("a", w.h.seed.a.listingId, "2026-11-13", 3);
      await addViews("a", secondId, "2026-11-13", 9);
      const all = await items();
      expect(all.find((i) => i.id === w.h.seed.a.listingId)).toMatchObject({
        leadCount: 1,
        visits30d: 3,
      });
      expect(all.find((i) => i.id === secondId)).toMatchObject({ leadCount: 2, visits30d: 9 });
    });

    it("no cruza tenants: los leads y visitas de B no suman en A", async () => {
      await markSummarized("a", "2026-11-13");
      await markSummarized("b", "2026-11-13");
      await addLead("b", w.h.seed.b.listingId);
      await addLead("b", w.h.seed.b.listingId);
      await addViews("b", w.h.seed.b.listingId, "2026-11-13", 77);
      await addViews("a", w.h.seed.a.listingId, "2026-11-13", 1);
      const a = await byId(w.h.seed.a.listingId);
      expect(a).toMatchObject({ leadCount: 0, visits30d: 1 });
      const b = await byId(w.h.seed.b.listingId, "ownerB");
      expect(b).toMatchObject({ leadCount: 2, visits30d: 77 });
    });
  });
});
