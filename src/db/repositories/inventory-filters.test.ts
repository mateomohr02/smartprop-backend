import { describe, expect, it } from "vitest";
import { buildListingFilter, LISTING_SORT_COLUMNS } from "./listing.repository.js";
import { buildPropertyFilter, PROPERTY_SORT_COLUMNS } from "./property.repository.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const EVIL = `x'; DROP TABLE "Listing"; --`;
const TYPE = "22222222-2222-4222-8222-222222222222";
const LOCALITY = "33333333-3333-4333-8333-333333333333";
const AGENT = "44444444-4444-4444-8444-444444444444";

describe("buildListingFilter", () => {
  it("siempre restringe por el tenant ($1) y sin filtros no agrega nada mas", () => {
    const { where, bind } = buildListingFilter(TENANT, {
      sort: "updatedAt",
      order: "desc",
      limit: 20,
      offset: 0,
    });
    expect(where).toBe(`l."tenantId" = $1::uuid`);
    expect(bind).toEqual([TENANT]);
  });

  it("los filtros y el texto viajan como parametros: nada del usuario se interpola en el SQL", () => {
    const { where, bind } = buildListingFilter(TENANT, {
      q: EVIL,
      status: "published",
      operation: "rent",
      propertyTypeId: TYPE,
      localityId: LOCALITY,
      agentId: AGENT,
      sort: "price",
      order: "asc",
      limit: 20,
      offset: 0,
    });
    expect(where).not.toContain("DROP");
    expect(where).not.toContain("published");
    expect(bind).toEqual([TENANT, "published", "rent", TYPE, LOCALITY, AGENT, EVIL]);
  });

  it("el orden solo admite columnas de una lista fija", () => {
    expect(Object.keys(LISTING_SORT_COLUMNS).sort()).toEqual([
      "createdAt",
      "price",
      "publishedAt",
      "updatedAt",
    ]);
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
