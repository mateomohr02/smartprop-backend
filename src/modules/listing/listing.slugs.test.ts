import { SLUG_MAX } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import { allocateSlug, slugCandidates } from "./listing.slugs.js";

describe("slugCandidates", () => {
  it("el primero es el slug base y los siguientes llevan sufijo numerico desde -2", () => {
    expect(slugCandidates("Casa con Pileta", 1, 4)).toEqual([
      "casa-con-pileta",
      "casa-con-pileta-2",
      "casa-con-pileta-3",
      "casa-con-pileta-4",
    ]);
    expect(slugCandidates("Casa con Pileta", 5, 2)).toEqual([
      "casa-con-pileta-5",
      "casa-con-pileta-6",
    ]);
  });

  it("el sufijo cabe siempre dentro de SLUG_MAX y no deja guiones colgando", () => {
    const long = `${"a".repeat(SLUG_MAX - 1)} b`;
    for (const candidate of slugCandidates(long, 1, 120)) {
      expect(candidate.length).toBeLessThanOrEqual(SLUG_MAX);
      expect(candidate).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    }
    expect(new Set(slugCandidates(long, 1, 120)).size).toBe(120);
  });

  it("un titulo sin letras ni numeros no genera slug", () => {
    expect(() => slugCandidates("¡¡¡", 1, 1)).toThrow();
  });
});

describe("allocateSlug", () => {
  const taken = (used: string[]) => (candidates: string[]) =>
    Promise.resolve(new Set(candidates.filter((c) => used.includes(c))));

  it("devuelve el base si esta libre", async () => {
    expect(await allocateSlug("Casa Linda", taken([]))).toBe("casa-linda");
  });

  it("devuelve el primer sufijo libre, aunque haya huecos", async () => {
    expect(
      await allocateSlug("Casa Linda", taken(["casa-linda", "casa-linda-2", "casa-linda-4"])),
    ).toBe("casa-linda-3");
  });

  it("sigue buscando en tandas cuando hay muchos choques", async () => {
    const used = ["casa", ...Array.from({ length: 60 }, (_, i) => `casa-${String(i + 2)}`)];
    let queries = 0;
    const slug = await allocateSlug("Casa", (candidates) => {
      queries += 1;
      return Promise.resolve(new Set(candidates.filter((c) => used.includes(c))));
    });
    expect(slug).toBe("casa-62");
    expect(queries).toBeGreaterThan(1);
  });
});
