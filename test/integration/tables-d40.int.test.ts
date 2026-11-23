import {
  ApiErrorResponseSchema,
  LeadListDtoSchema,
  ListingListItemDtoSchema,
  METRICS_FEATURES,
  UnmetDemandDtoSchema,
  apiSuccessSchema,
  paginatedSchema,
} from "@smartprop/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  startMetricsPanelWorld,
  type MetricsPanelWorld,
} from "../../test-utils/metrics-panel-world.js";
import { FakeTurnstileVerifier } from "../../src/integrations/turnstile/index.js";

const CORDOBA = "America/Argentina/Cordoba"; // UTC-3, sin horario de verano
const NOW = "2026-11-23T15:00:00Z"; // 12:00 del 23 en Cordoba
const ListingPage = apiSuccessSchema(paginatedSchema(ListingListItemDtoSchema));
const LeadPage = apiSuccessSchema(LeadListDtoSchema);
const UnmetPage = apiSuccessSchema(UnmetDemandDtoSchema);

/**
 * D40 · orden y filtros por columna en la API (publicaciones, leads, demanda insatisfecha). Postgres real con RLS y dos
 * tenants. Lo que se prueba: el orden y el filtro valen sobre TODO el conjunto (no solo la pagina), los agregados
 * (`leadCount`, `visits30d`) se resuelven en SQL con la misma regla de tiempo real del panel, la paginacion y el total
 * son coherentes con los filtros, y nada cruza tenants ni se arma SQL con datos del cliente.
 */
describe("D40 · tablas del panel con filtros y orden por columna (API)", () => {
  let w: MetricsPanelWorld;
  /** Publicaciones de A por etiqueta. */
  const L: Record<"casa" | "depto" | "loft" | "cabana", string> = {
    casa: "",
    depto: "",
    loft: "",
    cabana: "",
  };
  let listingB: string;
  let agentB: string;

  beforeAll(async () => {
    w = await startMetricsPanelWorld({
      partitions: { from: "2026-10-01", to: "2026-11-30" },
      security: { leads: { turnstile: new FakeTurnstileVerifier() } },
    });
    // La siembra deja UNA publicacion de A (con lead, visita y nota): se quita para que el escenario sea exactamente el de la prueba.
    await w.q(`DELETE FROM "Visit"`);
    await w.q(`DELETE FROM "Lead"`);
    await w.q(`DELETE FROM "PostListing"`);
    // Solo se elimina un borrador (trigger): la prueba apaga los triggers del inventario para sembrar el escenario.
    await w.q(`ALTER TABLE "Listing" DISABLE TRIGGER USER`);
    await w.q(`ALTER TABLE "ListingStatusHistory" DISABLE TRIGGER USER`);
    await w.q(`DELETE FROM "ListingStatusHistory" WHERE "listingId" = $1`, [w.h.seed.a.listingId]);
    await w.q(`DELETE FROM "ListingTranslation" WHERE "listingId" = $1`, [w.h.seed.a.listingId]);
    await w.q(`DELETE FROM "Listing" WHERE "id" = $1`, [w.h.seed.a.listingId]);
    await w.q(`ALTER TABLE "Listing" ENABLE TRIGGER USER`);
    await w.q(`ALTER TABLE "ListingStatusHistory" ENABLE TRIGGER USER`);
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });

  const idToLabel = (): Record<string, string> =>
    Object.fromEntries(Object.entries(L).map(([label, id]) => [id, label]));

  beforeEach(async () => {
    await w.clearMetrics();
    await w.q(`DELETE FROM "Lead"`);
    await w.q(`DELETE FROM "Contact"`);
    await w.setTimezone("a", CORDOBA);
    await w.setTimezone("b", CORDOBA);
    w.features.clear();
    w.h.clock.set(NOW);
    listingB = w.h.seed.b.listingId;
    agentB = w.h.seed.b.agentId;
    // Las publicaciones de A se crean una sola vez (la base se comparte entre las pruebas del archivo).
    if (L.casa) return;
    const make = async (
      label: keyof typeof L,
      title: string,
      overrides: Record<string, unknown>,
      localityId?: string,
    ): Promise<void> => {
      const property = await w.w.createProperty("ownerA", localityId ? { localityId } : {});
      L[label] = await w.w.createListing("ownerA", property, {
        translations: [
          {
            locale: "es",
            title,
            description:
              "Hermosa propiedad con patio, pileta y cochera cubierta, ubicada en una zona tranquila y bien comunicada.",
          },
        ],
        ...overrides,
      });
    };
    await make("casa", "Casa 50% con patio", {
      priceAmount: 14_500_000,
      priceCurrency: "USD",
      isFeatured: true,
      agentId: w.w.userId.agentA,
    });
    await make("depto", "Departamento céntrico", {
      priceAmount: 9_000_000,
      priceCurrency: "USD",
      operation: "rent",
    });
    await make(
      "loft",
      "Loft moderno",
      { priceAmount: 20_000_000, priceCurrency: "USD" },
      w.w.geo.otherLocalityId,
    );
    await make("cabana", "Cabaña_del_lago", { priceAmount: 5_000_000, priceCurrency: "ARS" });
    // Estados: casa y loft publicadas, cabana publicada y pausada, depto en borrador.
    const publish = async (id: string, at: string): Promise<void> => {
      await w.q(
        `UPDATE "Listing" SET "status" = 'published', "publishedAt" = $2::timestamptz WHERE "id" = $1`,
        [id, at],
      );
    };
    await publish(L.casa, "2026-11-01T12:00:00Z");
    await publish(L.loft, "2026-11-10T12:00:00Z");
    await publish(L.cabana, "2026-11-15T12:00:00Z");
    await w.q(`UPDATE "Listing" SET "status" = 'paused' WHERE "id" = $1`, [L.cabana]);
  });

  const listings = async (query: string, user: "ownerA" | "ownerB" = "ownerA") => {
    const res = await w.get(user, `/api/v1/listings?${query}`);
    expect(res.status, res.text).toBe(200);
    return ListingPage.parse(res.body).data;
  };
  const labels = async (query: string): Promise<string[]> => {
    const map = idToLabel();
    return (await listings(query)).items.map((item) => map[item.id] ?? `OTRO:${item.id}`);
  };
  const rejected = async (path: string, query: string) => {
    const res = await w.get("ownerA", `${path}?${query}`);
    expect(res.status, res.text).toBe(422);
    return ApiErrorResponseSchema.parse(res.body);
  };

  describe("publicaciones (GET /listings)", () => {
    it("ordena por una columna sobre TODO el conjunto, no solo la pagina (pagina por pagina)", async () => {
      expect(await labels("sort=price:asc&pageSize=2&page=1")).toEqual(["cabana", "depto"]);
      expect(await labels("sort=price:asc&pageSize=2&page=2")).toEqual(["casa", "loft"]);
      expect(await labels("sort=price:desc&pageSize=1&page=1")).toEqual(["loft"]);
    });

    it("el parametro anterior `sort=createdAt&order=asc` sigue valiendo (expand/contract)", async () => {
      const asc = await labels("sort=updatedAt&order=asc");
      const desc = await labels("sort=updatedAt&order=desc");
      expect(asc).toHaveLength(4);
      expect(asc).toEqual([...desc].reverse());
    });

    it("ordena por varias columnas: estado y, dentro de cada estado, precio descendente", async () => {
      expect(await labels("sort=status:asc,price:desc")).toEqual([
        "depto",
        "cabana",
        "loft",
        "casa",
      ]);
    });

    it("filtra por estado (in), operacion y agente (UUID)", async () => {
      expect((await labels("f.status=in:published")).sort()).toEqual(["casa", "loft"]);
      expect((await labels("f.status=in:published,paused")).sort()).toEqual([
        "cabana",
        "casa",
        "loft",
      ]);
      expect(await labels("f.operation=in:rent")).toEqual(["depto"]);
      expect(await labels(`f.agent=in:${w.w.userId.agentA}`)).toEqual(["casa"]);
      expect(await labels("f.isFeatured=eq:true")).toEqual(["casa"]);
      expect((await labels("f.isFeatured=eq:false")).sort()).toEqual(["cabana", "depto", "loft"]);
    });

    it("el precio filtrado exige moneda (422) y con moneda es un rango en la unidad minima", async () => {
      const error = await rejected("/api/v1/listings", "f.price=between:1000000,");
      expect(JSON.stringify(error)).toContain("moneda");
      expect((await labels("f.currency=in:USD&f.price=between:10000000,15000000")).sort()).toEqual([
        "casa",
      ]);
      expect(await labels("f.currency=in:USD&f.price=between:,9000000")).toEqual(["depto"]);
      expect(await labels("f.currency=in:ARS&f.price=between:1,")).toEqual(["cabana"]);
    });

    it("texto 'contiene' sin acentos ni mayusculas; % y _ son texto literal, no comodines", async () => {
      expect(await labels("f.title=contains:CENTRICO")).toEqual(["depto"]);
      expect(await labels("f.title=contains:cabana")).toEqual(["cabana"]);
      // `%` literal: solo la que lo tiene en el titulo (no todas).
      expect(await labels(`f.title=contains:${encodeURIComponent("50%")}`)).toEqual(["casa"]);
      // `_` literal: no es "cualquier caracter" (con comodin 'lof_' matchearia 'loft').
      expect(await labels(`f.title=contains:${encodeURIComponent("lof_")}`)).toEqual([]);
      expect(await labels(`f.title=contains:${encodeURIComponent("a_d")}`)).toEqual(["cabana"]);
      // Una barra invertida no escapa nada ni rompe la consulta.
      expect(await labels(`f.title=contains:${encodeURIComponent("\\")}`)).toEqual([]);
    });

    it("fechas en la zona del tenant, ambos dias inclusive", async () => {
      // casa publicada el 1/11 09:00 Cordoba; loft el 10/11; cabana el 15/11.
      expect((await labels("f.publishedAt=between:2026-11-01,2026-11-10")).sort()).toEqual([
        "casa",
        "loft",
      ]);
      expect(await labels("f.publishedAt=between:2026-11-11,")).toEqual(["cabana"]);
      // Medianoche local: el corte de dia es el de Cordoba, no el de UTC.
      await w.q(`UPDATE "Listing" SET "publishedAt" = '2026-11-12T02:30:00Z' WHERE "id" = $1`, [
        L.cabana,
      ]);
      try {
        expect(await labels("f.publishedAt=between:2026-11-11,2026-11-11")).toEqual(["cabana"]);
        expect(await labels("f.publishedAt=between:2026-11-12,2026-11-12")).toEqual([]);
      } finally {
        await w.q(`UPDATE "Listing" SET "publishedAt" = '2026-11-15T12:00:00Z' WHERE "id" = $1`, [
          L.cabana,
        ]);
      }
    });

    it("dias en el mercado se calcula en SQL como en el DTO y se filtra y ordena", async () => {
      // Hoy (23/11, Cordoba): casa 22 dias (desde el 1/11), loft 13 (10/11), cabana 8 (15/11); el borrador no tiene.
      const all = await listings("pageSize=50");
      const byLabel = Object.fromEntries(all.items.map((i) => [idToLabel()[i.id], i.daysOnMarket]));
      expect(byLabel).toMatchObject({ casa: 22, loft: 13, cabana: 8, depto: null });
      expect((await labels("f.daysOnMarket=between:13,")).sort()).toEqual(["casa", "loft"]);
      expect(await labels("sort=daysOnMarket:asc&pageSize=1")).toEqual(["cabana"]);
      expect(await labels("sort=daysOnMarket:desc&pageSize=1")).toEqual(["casa"]);
    });

    it("leadCount: ordena y filtra sobre todo el conjunto (no solo la pagina), por subconsulta", async () => {
      let n = 0;
      const lead = async (listingId: string, tenant: "a" | "b" = "a"): Promise<void> => {
        n += 1;
        const contactId = (
          await w.q<{ id: string }>(
            `INSERT INTO "Contact" ("tenantId","name","emailNorm") VALUES ($1,$2,$3) RETURNING "id"`,
            [w.tenantId[tenant], `C${String(n)}`, `x${String(n)}@example.com`],
          )
        )[0]!.id;
        await w.q(
          `INSERT INTO "Lead" ("tenantId","contactId","listingId","source") VALUES ($1,$2,$3,'form')`,
          [w.tenantId[tenant], contactId, listingId],
        );
      };
      await lead(L.loft);
      await lead(L.loft);
      await lead(L.loft);
      await lead(L.casa);
      // Un lead de B sobre SU publicacion nunca suma a las de A.
      await lead(listingB, "b");
      expect(await labels("sort=leadCount:desc&pageSize=1&page=1")).toEqual(["loft"]);
      expect(await labels("sort=leadCount:desc&pageSize=1&page=2")).toEqual(["casa"]);
      expect(await labels("f.leadCount=between:2,")).toEqual(["loft"]);
      expect((await labels("f.leadCount=between:1,1")).sort()).toEqual(["casa"]);
      expect((await labels("f.leadCount=between:0,0")).sort()).toEqual(["cabana", "depto"]);
      const page = await listings("f.leadCount=between:0,0&pageSize=1");
      expect(page.total).toBe(2);
      expect(page.totalPages).toBe(2);
    });

    it("visits30d: dias resumidos + dia abierto en vivo, ordenando y filtrando todo el conjunto (paridad con el resumen)", async () => {
      const view = (id: string, at: string, visitor: string) =>
        w.event("a", at, {
          eventType: "property_view",
          pageType: "listing",
          listingId: id,
          visitor,
        });
      // Casa: 3 vistas el 21/11 (se resumen) y 2 hoy (en vivo). Loft: 1 hoy. Fuera de la ventana de 30 dias: no cuenta.
      for (const v of ["v1", "v2", "v3"]) await view(L.casa, "2026-11-21T15:00:00Z", v);
      for (const v of ["v4", "v5"]) await view(L.casa, "2026-11-23T14:00:00Z", v);
      await view(L.loft, "2026-11-23T14:30:00Z", "v6");
      await view(L.loft, "2026-10-20T15:00:00Z", "v7");
      const live = async () => (await labels("sort=visits30d:desc&pageSize=50")).slice(0, 2);
      expect(await live()).toEqual(["casa", "loft"]);
      const stats = async (): Promise<Record<string, number | null | undefined>> =>
        Object.fromEntries(
          (await listings("pageSize=50")).items.map((i) => [idToLabel()[i.id], i.visits30d]),
        );
      const before = await stats();
      expect(before).toMatchObject({ casa: 5, loft: 1, depto: 0, cabana: 0 });

      // El filtro y el orden usan la misma cuenta que la columna de la pagina.
      expect(await labels("f.visits30d=between:2,")).toEqual(["casa"]);
      expect(await labels("f.visits30d=between:1,1")).toEqual(["loft"]);
      expect(await labels("sort=visits30d:desc&pageSize=1&page=2")).toEqual(["loft"]);

      // Al resumirse el dia 21 el numero no cambia (MET-06): mismo SQL compartido.
      await w.summarize(NOW, ["a"]);
      w.h.clock.set(NOW);
      expect(await stats()).toEqual(before);
      expect(await labels("f.visits30d=between:2,")).toEqual(["casa"]);
      expect(await labels("sort=visits30d:desc&pageSize=2")).toEqual(["casa", "loft"]);
    });

    it("el total y las paginas son coherentes con los filtros", async () => {
      const page = await listings("f.status=in:published&pageSize=1&page=2");
      expect(page).toMatchObject({ total: 2, totalPages: 2, page: 2, pageSize: 1 });
      expect(page.items).toHaveLength(1);
      const empty = await listings("f.title=contains:zzzz");
      expect(empty).toMatchObject({ total: 0, totalPages: 0, items: [] });
    });

    it("los parametros anteriores se combinan con AND con los filtros por columna", async () => {
      expect(await labels("status=published&f.operation=in:rent")).toEqual([]);
      expect((await labels("status=published&f.operation=in:sale")).sort()).toEqual([
        "casa",
        "loft",
      ]);
      expect(await labels(`localityId=${w.w.geo.otherLocalityId}&f.status=in:published`)).toEqual([
        "loft",
      ]);
    });

    it("columnas, operadores y valores fuera de la lista blanca se rechazan (422) y no llegan a la base", async () => {
      const bad = [
        `sort=${encodeURIComponent('title"; DROP TABLE "Listing"; --')}:asc`,
        "sort=password:asc",
        "sort=agent:asc", // agent no es ordenable
        "sort=price:sideways",
        "sort=price:asc,price:desc",
        "sort=price:asc,title:asc,status:asc,createdAt:asc",
        `f.${encodeURIComponent('title" OR 1=1 --')}=contains:a`,
        "f.password=contains:a",
        "f.status=in:published,hacked",
        "f.status=contains:published",
        "f.leadCount=between:5,1",
        "f.leadCount=between:a,b",
        "f.publishedAt=between:2026-13-45,",
        "f.agent=in:no-es-un-uuid",
        "f.isFeatured=eq:maybe",
      ];
      for (const query of bad) await rejected("/api/v1/listings", query);
      expect(await w.q(`SELECT 1 FROM "Listing" LIMIT 1`)).toHaveLength(1);
    });
  });

  describe("aislamiento: orden y filtros nunca cruzan tenants (SEC-01)", () => {
    it("ninguna combinacion de orden y filtros devuelve publicaciones de B al usuario de A, ni cuenta sus filas", async () => {
      const queries = [
        "sort=price:asc",
        "sort=leadCount:desc",
        "sort=visits30d:desc",
        "f.status=in:draft,published,paused,closed",
        "f.operation=in:sale,rent,temporary",
        "f.title=contains:a",
        "f.leadCount=between:0,",
        "f.visits30d=between:0,",
        "f.daysOnMarket=between:0,",
        "f.createdAt=between:2020-01-01,2030-01-01",
      ];
      for (const query of queries) {
        const page = await listings(`${query}&pageSize=100`);
        expect(
          page.items.some((item) => item.id === listingB),
          query,
        ).toBe(false);
        expect(page.total, query).toBe(page.items.length);
        expect(page.total, query).toBeLessThanOrEqual(4);
      }
    });

    it("f.agent y f.locality con el UUID de OTRO tenant no filtran datos ajenos ni revelan que existe: 200 con 0 filas", async () => {
      const foreignAgent = await listings(`f.agent=in:${agentB}`);
      expect(foreignAgent).toMatchObject({ total: 0, items: [] });
      // Indistinguible de un UUID inexistente.
      const missing = await listings("f.agent=in:00000000-0000-4000-8000-00000000dead");
      expect(missing).toEqual(foreignAgent);
      // Mezclar un UUID propio y uno ajeno devuelve solo lo propio.
      const mixed = await listings(`f.agent=in:${agentB},${w.w.userId.agentA}`);
      expect(mixed.items.map((i) => i.id)).toEqual([L.casa]);
      // El usuario de B ve lo suyo, no lo de A.
      const asB = await listings("sort=price:asc&pageSize=100", "ownerB");
      expect(asB.items.map((i) => i.id)).toEqual([listingB]);
      expect((await listings(`f.agent=in:${w.w.userId.agentA}`, "ownerB")).items).toEqual([]);
    });
  });

  describe("leads (GET /leads)", () => {
    const lead = async (input: {
      tenant?: "a" | "b";
      status?: string;
      source?: string;
      channel?: string | null;
      platform?: string | null;
      campaign?: string | null;
      listingId?: string | null;
      assignedUserId?: string | null;
      createdAt?: string;
      firstResponseAt?: string | null;
      lostReason?: string | null;
    }): Promise<string> => {
      const tenant = input.tenant ?? "a";
      const email = `l${String(Math.random()).slice(2, 10)}@example.com`;
      const contactId = (
        await w.q<{ id: string }>(
          `INSERT INTO "Contact" ("tenantId","name","emailNorm") VALUES ($1,'Contacto Prueba',$2) RETURNING "id"`,
          [w.tenantId[tenant], email],
        )
      )[0]!.id;
      return (
        await w.q<{ id: string }>(
          `INSERT INTO "Lead" ("tenantId","contactId","listingId","assignedUserId","status","lostReason","source","channel",
             "platform","campaign","createdAt","updatedAt","firstResponseAt")
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,COALESCE($11::timestamptz, now()),COALESCE($11::timestamptz, now()),$12)
           RETURNING "id"`,
          [
            w.tenantId[tenant],
            contactId,
            input.listingId ?? null,
            input.assignedUserId ?? null,
            input.status ?? "new",
            input.lostReason ?? (input.status === "lost" ? "price" : null),
            input.source ?? "form",
            input.channel ?? null,
            input.platform ?? null,
            input.campaign ?? null,
            input.createdAt ?? null,
            input.firstResponseAt ?? null,
          ],
        )
      )[0]!.id;
    };
    const leadsOf = async (query: string, user: "ownerA" | "agentA" | "ownerB" = "ownerA") => {
      const res = await w.get(user, `/api/v1/leads?${query}`);
      expect(res.status, res.text).toBe(200);
      return LeadPage.parse(res.body).data;
    };

    it("ordena por varias columnas sobre todo el conjunto y filtra por enum, texto, fecha y UUID", async () => {
      const a1 = await lead({
        status: "new",
        source: "form",
        channel: "paid_social",
        platform: "instagram",
        campaign: "Verano 50%",
        listingId: L.casa,
        assignedUserId: w.w.userId.agentA,
        createdAt: "2026-11-01T12:00:00Z",
      });
      const a2 = await lead({
        status: "contacted",
        source: "manual_whatsapp",
        channel: "direct",
        campaign: "verano_otono",
        listingId: L.loft,
        createdAt: "2026-11-10T12:00:00Z",
        firstResponseAt: "2026-11-10T13:00:00Z",
      });
      const a3 = await lead({
        status: "lost",
        source: "manual_phone",
        createdAt: "2026-11-20T12:00:00Z",
      });
      const ids = async (query: string, user?: "ownerA" | "agentA"): Promise<string[]> =>
        (await leadsOf(query, user)).items.map((item) => item.id);

      expect(await ids("sort=createdAt:asc")).toEqual([a1, a2, a3]);
      expect(await ids("sort=createdAt:desc&pageSize=1&page=2")).toEqual([a2]);
      expect(await ids("sort=status:asc,createdAt:desc")).toEqual([a2, a3, a1]);
      expect(await ids("sort=firstResponseAt:asc&pageSize=1")).toEqual([a2]);
      expect(await ids("f.status=in:new,lost")).toEqual([a3, a1]);
      expect(await ids("f.source=in:manual_whatsapp")).toEqual([a2]);
      expect(await ids("f.channel=in:paid_social,direct")).toEqual([a2, a1]);
      expect(await ids("f.platform=in:instagram")).toEqual([a1]);
      expect(await ids("f.lostReason=in:price")).toEqual([a3]);
      expect(await ids(`f.assignedUser=in:${w.w.userId.agentA}`)).toEqual([a1]);
      expect(await ids(`f.listing=in:${L.loft}`)).toEqual([a2]);
      // Campana: `%` y `_` literales.
      expect(await ids(`f.campaign=contains:${encodeURIComponent("50%")}`)).toEqual([a1]);
      expect(await ids(`f.campaign=contains:${encodeURIComponent("o_o")}`)).toEqual([a2]);
      // Con comodin, `ver_no` matchearia "verano": el `_` es literal.
      expect(await ids(`f.campaign=contains:${encodeURIComponent("ver_no")}`)).toEqual([]);
      expect(await ids(`f.campaign=contains:${encodeURIComponent("VERANO")}`)).toEqual([a2, a1]);
      // Fechas: dias del tenant, ambos inclusive; se combinan con `from`/`to`.
      expect(await ids("f.createdAt=between:2026-11-10,2026-11-20")).toEqual([a3, a2]);
      expect(await ids("f.createdAt=between:2026-11-02,&from=2026-11-15")).toEqual([a3]);
      expect(await ids("f.firstResponseAt=between:2026-11-01,2026-11-30")).toEqual([a2]);
      // Total coherente.
      expect(await leadsOf("f.status=in:new,lost&pageSize=1")).toMatchObject({
        total: 2,
        totalPages: 2,
      });
    });

    it("los parametros anteriores (status, source, channel, assignee, unseen...) se combinan con AND", async () => {
      const x = await lead({ status: "new", source: "form", assignedUserId: w.w.userId.agentA });
      await lead({ status: "new", source: "manual_whatsapp", assignedUserId: w.w.userId.agentA });
      const ids = (await leadsOf(`status=new&f.source=in:form&assignee=${w.w.userId.agentA}`))
        .items;
      expect(ids.map((i) => i.id)).toEqual([x]);
      expect((await leadsOf("assignee=unassigned&f.status=in:new")).total).toBe(0);
    });

    it("el agente ve los mismos leads que el dueno (D10: todos los roles) y el orden aplica igual", async () => {
      await lead({ status: "new", createdAt: "2026-11-01T12:00:00Z" });
      await lead({ status: "new", createdAt: "2026-11-02T12:00:00Z" });
      const owner = await leadsOf("sort=createdAt:asc");
      const agent = await leadsOf("sort=createdAt:asc", "agentA");
      expect(agent.items.map((i) => i.id)).toEqual(owner.items.map((i) => i.id));
    });

    it("aislamiento: f.assignedUser y f.listing con UUID de otro tenant no devuelven nada ni revelan existencia; nunca filas de B", async () => {
      const mine = await lead({ listingId: L.casa, assignedUserId: w.w.userId.agentA });
      const theirs = await lead({
        tenant: "b",
        listingId: listingB,
        assignedUserId: agentB,
        status: "contacted",
      });
      const foreignAgent = await leadsOf(`f.assignedUser=in:${agentB}`);
      expect(foreignAgent).toMatchObject({ total: 0, items: [] });
      expect(await leadsOf("f.assignedUser=in:00000000-0000-4000-8000-00000000dead")).toEqual(
        foreignAgent,
      );
      expect(await leadsOf(`f.listing=in:${listingB}`)).toMatchObject({ total: 0, items: [] });
      const everything = await leadsOf(
        "sort=createdAt:desc&f.status=in:new,contacted,lost&pageSize=100",
      );
      expect(everything.items.map((i) => i.id)).toEqual([mine]);
      expect(everything.items.some((i) => i.id === theirs)).toBe(false);
      // B ve solo lo suyo.
      expect((await leadsOf("sort=createdAt:asc", "ownerB")).items.map((i) => i.id)).toEqual([
        theirs,
      ]);
    });

    it("columnas fuera de la lista blanca (incluidas las personales del contacto) se rechazan con 422", async () => {
      for (const query of [
        "sort=name:asc",
        "sort=email:asc",
        "sort=phone:asc",
        "f.email=contains:a",
        "f.name=contains:a",
        "f.phone=contains:1",
        "sort=assignedUser:asc",
        `sort=${encodeURIComponent('createdAt desc; DROP TABLE "Lead"')}`,
        "f.status=in:new,hacked",
        "f.createdAt=between:2026-11-30,2026-11-01",
      ]) {
        await rejected("/api/v1/leads", query);
      }
    });
  });

  describe("demanda insatisfecha (GET /metrics/searches/unmet)", () => {
    const unmet = async (query: string) => {
      const res = await w.get(
        "ownerA",
        `/api/v1/metrics/searches/unmet?from=2026-11-20&to=2026-11-23&${query}`,
      );
      expect(res.status, res.text).toBe(200);
      return UnmetPage.parse(res.body).data;
    };
    const seedSearches = async (): Promise<void> => {
      const at = "2026-11-23T14:00:00Z";
      for (let i = 0; i < 3; i++)
        await w.search("a", at, { operation: "sale", visitor: `s${String(i)}` });
      await w.search("a", at, { operation: "rent", visitor: "r1" });
      for (let i = 0; i < 2; i++) {
        await w.search("a", at, { operation: "sale", bedrooms: 2, visitor: `b${String(i)}` });
      }
      await w.search("a", at, { operation: "sale", resultCount: 5, visitor: "con-resultados" });
      // B tiene su propia demanda: nunca aparece en A.
      for (let i = 0; i < 9; i++)
        await w.search("b", at, { operation: "rent", visitor: `x${String(i)}` });
    };

    it("sin `search.unmet.full` solo el top por defecto: el orden y los filtros por columna no aplican", async () => {
      await seedSearches();
      const base = await unmet("");
      expect(base.isLimited).toBe(true);
      const sorted = await unmet("sort=searches:asc&f.operation=in:rent");
      expect(sorted.items).toEqual(base.items);
    });

    it("con el plan completo ordena y filtra todos los grupos (agregados `searches` y `zeroResults`)", async () => {
      await seedSearches();
      w.features.add(METRICS_FEATURES.unmetFull);
      const byZero = await unmet("");
      expect(byZero.items.map((i) => [i.operation, i.bedrooms, i.zeroResults])).toEqual([
        ["sale", "any", 3],
        ["sale", "2", 2],
        ["rent", "any", 1],
      ]);
      const asc = await unmet("sort=zeroResults:asc");
      expect(asc.items.map((i) => i.zeroResults)).toEqual([1, 2, 3]);
      const page = await unmet("sort=zeroResults:asc&pageSize=1&page=2");
      expect(page.items.map((i) => i.zeroResults)).toEqual([2]);
      expect(page.total).toBe(3);
      expect((await unmet("f.operation=in:rent")).items.map((i) => i.zeroResults)).toEqual([1]);
      expect((await unmet("f.zeroResults=between:2,")).items.map((i) => i.zeroResults)).toEqual([
        3, 2,
      ]);
      expect((await unmet("f.searches=between:,1")).items.map((i) => i.operation)).toEqual([
        "rent",
      ]);
      expect(await unmet("f.zeroResults=between:2,&f.operation=in:rent")).toMatchObject({
        total: 0,
        items: [],
      });
      expect(
        (await unmet("sort=operation:desc,zeroResults:desc")).items.map((i) => i.operation),
      ).toEqual(["sale", "sale", "rent"]);
    });

    it("rechaza columnas fuera de la lista blanca", async () => {
      w.features.add(METRICS_FEATURES.unmetFull);
      for (const query of [
        "sort=bedrooms:asc",
        "f.bedrooms=in:2",
        `sort=${encodeURIComponent('x"--')}:asc`,
      ]) {
        const res = await w.get(
          "ownerA",
          `/api/v1/metrics/searches/unmet?from=2026-11-20&to=2026-11-23&${query}`,
        );
        expect(res.status, query).toBe(422);
      }
    });
  });
});
