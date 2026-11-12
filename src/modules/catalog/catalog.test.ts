import {
  CreateNeighborhoodSchema,
  LocationSearchQuerySchema,
  LocationSearchResultDtoSchema,
  NeighborhoodDtoSchema,
} from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import {
  buildLocationSearchSql,
  type LocationSearchPlan,
} from "../../db/repositories/catalog.repository.js";
import { MAX_SLUG_LENGTH } from "../../db/seeds/slug.js";
import { CodedError } from "../../shared/http/errors.js";
import { DEFAULT_CATALOG_CONFIG, resolveCatalogConfig } from "./catalog.config.js";
import { toLocationSearchResultDto, toNeighborhoodDto, toSimilarity } from "./catalog.mapper.js";
import { assertWithinPendingQuota, baseSlug, pickFreeSlug } from "./catalog.rules.js";

const plan = (overrides: Partial<LocationSearchPlan> = {}): LocationSearchPlan => ({
  term: "cordoba",
  limit: 10,
  similarityThreshold: 0.3,
  wordSimilarityThreshold: 0.6,
  ...overrides,
});

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";

describe("normalizacion de q (schema de shared que usa la ruta)", () => {
  const parse = (q: string) => LocationSearchQuerySchema.safeParse({ q });

  it("recorta los bordes y colapsa espacios internos", () => {
    const parsed = parse("  Concepcion   del \t Uruguay ");
    expect(parsed.success && parsed.data.q).toBe("Concepcion del Uruguay");
  });

  it("rechaza 1 caracter, vacio, mas de 80 y caracteres de control; acepta 2 y 80", () => {
    expect(parse("a").success).toBe(false);
    expect(parse("   ").success).toBe(false);
    expect(parse("a".repeat(81)).success).toBe(false);
    expect(parse("ab\u0000c").success).toBe(false);
    expect(parse("ab").success).toBe(true);
    expect(parse("a".repeat(80)).success).toBe(true);
  });

  it("limit por defecto 10 y maximo 50", () => {
    const base = { q: "pa" };
    expect(LocationSearchQuerySchema.parse(base).limit).toBe(10);
    expect(LocationSearchQuerySchema.safeParse({ ...base, limit: "51" }).success).toBe(false);
    expect(LocationSearchQuerySchema.parse({ ...base, limit: "50" }).limit).toBe(50);
  });
});

describe("buildLocationSearchSql", () => {
  it("nunca interpola el termino: viaja como parametro $1 y no aparece en el SQL", () => {
    const hostile = `'; DROP TABLE "Neighborhood"; --`;
    const { sql, bind } = buildLocationSearchSql(plan({ term: hostile }));
    expect(sql).not.toContain("DROP TABLE");
    expect(sql).not.toContain(hostile);
    expect(bind[0]).toBe(hostile);
    expect(bind[1]).toBe(10);
  });

  it("sin kind consulta los cinco niveles; con kind solo el pedido", () => {
    const all = buildLocationSearchSql(plan()).sql;
    for (const table of ["Country", "Province", "Department", "Locality", "Neighborhood"]) {
      expect(all).toContain(`FROM "${table}"`);
    }
    const only = buildLocationSearchSql(plan({ kinds: ["locality"] })).sql;
    expect(only).toContain(`FROM "Locality"`);
    expect(only).not.toContain(`FROM "Province"`);
    expect(only).not.toContain(`FROM "Neighborhood"`);
  });

  it("los filtros son parametros, en el orden en que se agregan", () => {
    const { sql, bind } = buildLocationSearchSql(
      plan({ countryCode: "AR", provinceId: UUID_A, excludeIds: [UUID_B] }),
    );
    expect(bind).toEqual(["cordoba", 10, "AR", UUID_A, [UUID_B]]);
    expect(sql).toContain("c.code = $3::text");
    expect(sql).toContain("p.id = $4::uuid");
    expect(sql).toContain("id <> ALL($5::uuid[])");
  });

  it("localityId solo vale para barrios y con provinceId no se busca el pais", () => {
    expect(() => buildLocationSearchSql(plan({ localityId: UUID_A }))).toThrow(/solo aplica/);
    const { sql, bind } = buildLocationSearchSql(
      plan({ kinds: ["neighborhood"], localityId: UUID_A }),
    );
    expect(bind).toEqual(["cordoba", 10, UUID_A]);
    expect(sql).toContain("l.id = $3::uuid");
    expect(buildLocationSearchSql(plan({ kinds: ["country"], provinceId: UUID_A })).sql).toBe("");
  });

  it("los barrios resuelven alias al destino y devuelven el nombre viejo en matchedAlias", () => {
    const { sql } = buildLocationSearchSql(plan({ kinds: ["neighborhood"] }));
    expect(sql).toContain(`COALESCE(n."aliasOfId", n.id)`);
    expect(sql).toContain(`AS "matchedAlias"`);
    expect(sql).toContain("LIMIT $2::int");
  });
});

describe("mapeo a DTO", () => {
  it("toSimilarity redondea a 4 decimales y acota a 0-1", () => {
    expect(toSimilarity(0.66666667)).toBe(0.6667);
    expect(toSimilarity(1.0000001)).toBe(1);
    expect(toSimilarity(-0.2)).toBe(0);
  });

  it("el resultado cumple el contrato y solo trae matchedAlias cuando hubo alias", () => {
    const base = {
      kind: "neighborhood" as const,
      id: UUID_A,
      name: "Centro",
      path: ["Centro", "Paraná", "Paraná", "Entre Ríos", "Argentina"],
      reviewStatus: "approved" as const,
      score: 0.8333333,
    };
    const plain = toLocationSearchResultDto({ ...base, matchedAlias: null });
    expect("matchedAlias" in plain).toBe(false);
    expect(LocationSearchResultDtoSchema.parse(plain).similarity).toBe(0.8333);
    const aliased = toLocationSearchResultDto({ ...base, matchedAlias: "Zona Vieja" });
    expect(LocationSearchResultDtoSchema.parse(aliased).matchedAlias).toBe("Zona Vieja");
  });

  it("el barrio marca isOwn por el tenant de la sesion y no expone createdByTenantId", () => {
    const row = {
      id: UUID_A,
      name: "Villa Nueva",
      slug: "villa-nueva",
      localityId: UUID_B,
      localityName: "Paraná",
      reviewStatus: "pending_review" as const,
      createdByTenantId: UUID_A,
    };
    const own = toNeighborhoodDto(row, UUID_A);
    const other = toNeighborhoodDto(row, UUID_B);
    expect(own.isOwn).toBe(true);
    expect(other.isOwn).toBe(false);
    expect(JSON.stringify(own)).not.toContain("createdByTenantId");
    expect(NeighborhoodDtoSchema.parse(own)).toEqual(own);
  });
});

describe("slug del barrio", () => {
  it("baseSlug quita tildes y simbolos, y usa un respaldo si no queda nada", () => {
    expect(baseSlug("Villa Ñandú")).toBe("villa-nandu");
    expect(baseSlug("  Los   Pinos!! ")).toBe("los-pinos");
    expect(baseSlug("¿¿??")).toBe("barrio");
  });

  it("pickFreeSlug agrega -2, -3... al primer slug libre", () => {
    expect(pickFreeSlug("los-pinos", [])).toBe("los-pinos");
    expect(pickFreeSlug("los-pinos", ["los-pinos"])).toBe("los-pinos-2");
    expect(pickFreeSlug("los-pinos", ["los-pinos", "los-pinos-2", "los-pinos-4"])).toBe(
      "los-pinos-3",
    );
  });

  it("respeta el maximo de 120 caracteres con el sufijo", () => {
    const base = "a".repeat(MAX_SLUG_LENGTH);
    const slug = pickFreeSlug(base, [base]);
    expect(slug).toHaveLength(MAX_SLUG_LENGTH);
    expect(slug.endsWith("-2")).toBe(true);
  });
});

describe("cuota de barrios pendientes", () => {
  it("permite hasta max - 1 pendientes y rechaza al llegar al tope con 409 CONFLICT", () => {
    expect(() => assertWithinPendingQuota(49, 50)).not.toThrow();
    expect(() => assertWithinPendingQuota(0, 1)).not.toThrow();
    for (const pending of [50, 51]) {
      try {
        assertWithinPendingQuota(pending, 50);
        expect.unreachable("debia rechazar");
      } catch (error) {
        expect(error).toBeInstanceOf(CodedError);
        expect(error).toMatchObject({ statusCode: 409, code: "CONFLICT" });
      }
    }
  });
});

describe("configuracion", () => {
  it("los defaults son los del brief y se pueden sobreescribir parcialmente", () => {
    expect(DEFAULT_CATALOG_CONFIG).toMatchObject({
      maxPendingPerTenant: 50,
      createPerTenantPerHour: 20,
      similarityThreshold: 0.3,
    });
    expect(resolveCatalogConfig({ maxPendingPerTenant: 3 })).toEqual({
      ...DEFAULT_CATALOG_CONFIG,
      maxPendingPerTenant: 3,
    });
  });

  it("el alta valida el nombre con el schema de shared (2 a 80, sin control)", () => {
    const body = (name: string) => CreateNeighborhoodSchema.safeParse({ localityId: UUID_A, name });
    expect(body("Ab").success).toBe(true);
    expect(body("A").success).toBe(false);
    expect(body("a".repeat(81)).success).toBe(false);
    expect(body("Bar\nrio").success).toBe(false);
  });
});
