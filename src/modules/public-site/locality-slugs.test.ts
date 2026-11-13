import { CATALOG_SLUG_REGEX } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import { assignPublicLocalitySlugs, type LocalityForSlug } from "./locality-slugs.js";

const loc = (
  n: number,
  slug: string,
  province = "entre-rios",
  department = "parana",
): LocalityForSlug => ({
  localityId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  slug,
  provinceSlug: province,
  departmentSlug: department,
});

describe("slug publico de localidad (unico por tenant)", () => {
  it("sin homonimas conserva el slug del catalogo", () => {
    const result = assignPublicLocalitySlugs([loc(1, "crespo"), loc(2, "diamante")]);
    expect([...result.values()].sort()).toEqual(["crespo", "diamante"]);
  });

  it("homonimas de provincias distintas se distinguen con la provincia", () => {
    const a = loc(1, "san-jose", "entre-rios", "colon");
    const b = loc(2, "san-jose", "santa-fe", "castellanos");
    const result = assignPublicLocalitySlugs([a, b]);
    expect(result.get(a.localityId)).toBe("san-jose-entre-rios");
    expect(result.get(b.localityId)).toBe("san-jose-santa-fe");
  });

  it("homonimas de la misma provincia agregan el departamento", () => {
    const a = loc(1, "san-jose", "entre-rios", "colon");
    const b = loc(2, "san-jose", "entre-rios", "uruguay");
    const result = assignPublicLocalitySlugs([a, b]);
    expect(result.get(a.localityId)).toBe("san-jose-entre-rios");
    expect(result.get(b.localityId)).toBe("san-jose-entre-rios-uruguay");
    expect(new Set(result.values()).size).toBe(2);
  });

  it("si tambien chocan por provincia y departamento, usa el comienzo del id", () => {
    const result = assignPublicLocalitySlugs([
      loc(1, "x", "p", "d"),
      loc(2, "x", "p", "d"),
      loc(3, "x", "p", "d"),
    ]);
    expect(new Set(result.values()).size).toBe(3);
    for (const slug of result.values()) expect(CATALOG_SLUG_REGEX.test(slug)).toBe(true);
  });

  it("un slug sin homonimas no puede ser tomado por el candidato de otra", () => {
    const plain = loc(1, "san-jose-entre-rios", "santa-fe", "x");
    const a = loc(2, "san-jose", "entre-rios", "colon");
    const b = loc(3, "san-jose", "santa-fe", "castellanos");
    const result = assignPublicLocalitySlugs([plain, a, b]);
    expect(new Set(result.values()).size).toBe(3);
    expect(result.get(plain.localityId)).toBe("san-jose-entre-rios");
  });

  it("no depende del orden de entrada", () => {
    const items = [
      loc(1, "san-jose", "entre-rios", "colon"),
      loc(2, "san-jose", "entre-rios", "uruguay"),
      loc(3, "crespo"),
    ];
    const forward = assignPublicLocalitySlugs(items);
    const backward = assignPublicLocalitySlugs([...items].reverse());
    expect([...forward.entries()].sort()).toEqual([...backward.entries()].sort());
  });
});
