import { describe, expect, it } from "vitest";
import { LISTING_TABLE_COLUMNS } from "@smartprop/shared";
import {
  buildListingFilter,
  buildListingSearch,
  listingDictionary,
  type ListingSearchPlan,
} from "./listing.repository.js";
import { buildPropertyFilter, PROPERTY_SORT_COLUMNS } from "./property.repository.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const EVIL = `x'; DROP TABLE "Listing"; --`;
const TYPE = "22222222-2222-4222-8222-222222222222";
const LOCALITY = "33333333-3333-4333-8333-333333333333";
const AGENT = "44444444-4444-4444-8444-444444444444";

const plan = (overrides: Partial<ListingSearchPlan> = {}): ListingSearchPlan => ({
  sorts: [{ field: "updatedAt", dir: "desc" }],
  filters: {},
  timeZone: "America/Argentina/Cordoba",
  now: new Date("2026-11-23T15:00:00Z"),
  visits: { from: "2026-10-25", to: "2026-11-23", open: [] },
  limit: 20,
  offset: 0,
  ...overrides,
});

describe("buildListingFilter", () => {
  it("siempre restringe por el tenant ($1) y sin filtros no agrega nada mas", () => {
    const { where, bind } = buildListingFilter(TENANT, plan());
    expect(where).toBe(`l."tenantId" = $1::uuid`);
    expect(bind).toEqual([TENANT]);
  });

  it("los filtros y el texto viajan como parametros: nada del usuario se interpola en el SQL", () => {
    const { where, bind } = buildListingFilter(
      TENANT,
      plan({
        q: EVIL,
        status: "published",
        operation: "rent",
        propertyTypeId: TYPE,
        localityId: LOCALITY,
        agentId: AGENT,
        sorts: [{ field: "price", dir: "asc" }],
      }),
    );
    expect(where).not.toContain("DROP");
    expect(where).not.toContain("published");
    expect(bind).toEqual([TENANT, "published", "rent", TYPE, LOCALITY, AGENT, EVIL]);
  });
});

describe("D40 · diccionario SQL de la tabla de publicaciones", () => {
  it("cubre exactamente las columnas de la lista blanca de shared (ni una de mas ni una de menos)", () => {
    const dictionary = listingDictionary(plan(), (value, cast) => `$0::${cast}${String(value)}`);
    expect(Object.keys(dictionary).sort()).toEqual(Object.keys(LISTING_TABLE_COLUMNS).sort());
  });

  it("los agregados solo agregan su union si la columna se usa; sin ellos la consulta no cambia", () => {
    const none = buildListingSearch(TENANT, plan());
    expect(none.rowsSql).not.toContain(`"Lead"`);
    expect(none.rowsSql).not.toContain(`"MetricSummary"`);
    const leads = buildListingSearch(
      TENANT,
      plan({ filters: { leadCount: { op: "between", min: 2 } } }),
    );
    expect(leads.countSql).toContain(`FROM "Lead"`);
    expect(leads.countSql).toContain(`COALESCE(lc."n", 0) >= $2::bigint`);
    expect(leads.countBind).toEqual([TENANT, 2]);
  });

  it("ordenar por visitas agrega la union solo a la pagina; el conteo no la lleva y no tiene parametros sin usar", () => {
    const built = buildListingSearch(
      TENANT,
      plan({ sorts: [{ field: "visits30d", dir: "desc" }] }),
    );
    expect(built.rowsSql).toContain(`"MetricSummary"`);
    expect(built.rowsSql).toContain(`COALESCE(vw."n", 0) DESC NULLS LAST`);
    expect(built.countSql).not.toContain(`"MetricSummary"`);
    expect(built.countBind).toEqual([TENANT]);
    expect(built.rowsBind).toEqual([TENANT, "2026-10-25", "2026-11-23"]);
  });

  it("filtrar por visitas lleva la union en el conteo y en la pagina, con los mismos parametros", () => {
    const built = buildListingSearch(
      TENANT,
      plan({ filters: { visits30d: { op: "between", min: 5, max: 9 } } }),
    );
    expect(built.countSql).toContain(`"MetricSummary"`);
    expect(built.rowsSql).toContain(`"MetricSummary"`);
    // El conteo y la pagina comparten la lista de parametros: ninguno queda sin usar.
    expect(built.rowsBind).toEqual(built.countBind);
  });

  it("dias en el mercado y fechas usan la zona del tenant como parametro (nunca interpolada)", () => {
    const built = buildListingSearch(
      TENANT,
      plan({
        filters: {
          daysOnMarket: { op: "between", min: 3 },
          createdAt: { op: "between", min: "2026-11-01", max: "2026-11-15" },
        },
        timeZone: `America/Argentina/Cordoba`,
      }),
    );
    expect(built.countSql).toContain("AT TIME ZONE $");
    expect(built.countSql).not.toContain("Cordoba");
    expect(built.countBind).toContain("America/Argentina/Cordoba");
  });

  it("un texto 'contains' se escapa (% _ \\) y viaja como parametro con ESCAPE", () => {
    const built = buildListingSearch(
      TENANT,
      plan({
        filters: { title: { op: "contains", value: `50%_off\\x'; DROP TABLE "Listing"; --` } },
      }),
    );
    expect(built.countSql).toContain(`ESCAPE '\\'`);
    expect(built.countSql).not.toContain("DROP");
    expect(built.countBind[1]).toBe(`50\\%\\_off\\\\x'; DROP TABLE "Listing"; --`);
  });

  it("un campo que no esta en el diccionario no se interpola: lanza", () => {
    expect(() =>
      buildListingSearch(
        TENANT,
        plan({ sorts: [{ field: `updatedAt"; DROP TABLE "Listing"; --` as never, dir: "asc" }] }),
      ),
    ).toThrow(/sin diccionario SQL/);
    expect(() =>
      buildListingSearch(
        TENANT,
        plan({ filters: { [`x" OR 1=1 --`]: { op: "contains", value: "a" } } as never }),
      ),
    ).toThrow(/sin diccionario SQL/);
  });

  it("el orden por varios campos cierra siempre con el desempate fijo por id", () => {
    const built = buildListingSearch(
      TENANT,
      plan({
        sorts: [
          { field: "status", dir: "asc" },
          { field: "price", dir: "desc" },
        ],
      }),
    );
    expect(built.rowsSql).toContain(
      `ORDER BY l."status" ASC NULLS LAST, l."priceAmount" DESC NULLS LAST, l."id"`,
    );
  });
});

describe("buildPropertyFilter", () => {
  it("restringe por tenant y parametriza todo", () => {
    const { where, bind } = buildPropertyFilter(TENANT, {
      q: EVIL,
      propertyTypeId: TYPE,
      localityId: LOCALITY,
      sort: "createdAt",
      order: "desc",
      limit: 10,
      offset: 0,
    });
    expect(where.startsWith(`p."tenantId" = $1::uuid`)).toBe(true);
    expect(where).not.toContain("DROP");
    expect(bind).toEqual([TENANT, TYPE, LOCALITY, EVIL]);
    expect(Object.keys(PROPERTY_SORT_COLUMNS).sort()).toEqual(["createdAt", "updatedAt"]);
  });
});
