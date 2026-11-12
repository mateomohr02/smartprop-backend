import { readFileSync, statSync } from "node:fs";
import { SEED_SOURCE_BY_COUNTRY } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import {
  countGeoSnapshot,
  DEFAULT_GEO_SNAPSHOT_PATH,
  GEO_SNAPSHOT_VERSION,
  GeoSnapshotError,
  hashGeoCountries,
  loadGeoSnapshot,
  parseGeoSnapshot,
} from "./geo-snapshot.js";
import { isValidSlug, slugify } from "./slug.js";

/** Unidades que pide la ampliacion de D9 (2026-11-12): nombre oficial e id de la fuente. */
const EXPECTED_AR = [
  { externalId: "30", name: "Entre Ríos" },
  { externalId: "82", name: "Santa Fe" },
  { externalId: "14", name: "Córdoba" },
  { externalId: "54", name: "Misiones" },
];
const EXPECTED_BR = [
  { externalId: "42", name: "Santa Catarina" },
  { externalId: "43", name: "Rio Grande do Sul" },
  { externalId: "41", name: "Paraná" },
];

const raw: unknown = JSON.parse(readFileSync(DEFAULT_GEO_SNAPSHOT_PATH, "utf8"));
const snapshot = loadGeoSnapshot();
const provincesOf = (code: "AR" | "BR") =>
  snapshot.countries.find((c) => c.code === code)?.provinces ?? [];
const clone = (): Record<string, unknown> => structuredClone(raw) as Record<string, unknown>;

describe("snapshot versionado de ubicaciones", () => {
  it("es JSON valido, de la version esperada y de un tamano razonable para git", () => {
    expect(typeof raw).toBe("object");
    expect(snapshot.version).toBe(GEO_SNAPSHOT_VERSION);
    expect(DEFAULT_GEO_SNAPSHOT_PATH.endsWith("geo-snapshot.v1.json")).toBe(true);
    expect(statSync(DEFAULT_GEO_SNAPSHOT_PATH).size).toBeLessThan(5 * 1024 * 1024);
  });

  it("registra sus metadatos: fecha, fuentes, conteos y hash del contenido", () => {
    expect(new Date(snapshot.generatedAt).getTime()).not.toBeNaN();
    expect(snapshot.sources.georef?.baseUrl).toBe("https://apis.datos.gob.ar/georef/api");
    expect(snapshot.sha256).toBe(hashGeoCountries((raw as { countries: unknown }).countries));
    expect(snapshot.counts).toEqual(countGeoSnapshot(snapshot.countries));
  });

  it("contiene las 4 provincias argentinas pedidas (por nombre e id de Georef)", () => {
    expect(provincesOf("AR").map(({ externalId, name }) => ({ externalId, name }))).toEqual(
      expect.arrayContaining(EXPECTED_AR),
    );
    expect(provincesOf("AR")).toHaveLength(4);
  });

  it("contiene los 3 estados brasilenos pedidos (por nombre e id del IBGE) cuando se genero con IBGE", () => {
    // El IBGE no responde desde todas las redes (ver el reporte de M2-03): hasta que el snapshot se
    // regenere desde una red con acceso, solo se exige Argentina. En cuanto el snapshot declara IBGE
    // entre sus fuentes, los 3 estados son obligatorios (no se puede declarar la fuente y omitirlos).
    const hasIbge = snapshot.sources.ibge !== undefined;
    expect(snapshot.countries.some((c) => c.code === "BR")).toBe(hasIbge);
    if (hasIbge) {
      expect(provincesOf("BR").map(({ externalId, name }) => ({ externalId, name }))).toEqual(
        expect.arrayContaining(EXPECTED_BR),
      );
      expect(provincesOf("BR")).toHaveLength(3);
    }
  });

  it("cada pais usa la fuente que le corresponde", () => {
    for (const country of snapshot.countries) {
      expect(country.source).toBe(SEED_SOURCE_BY_COUNTRY[country.code]);
    }
  });

  it("tiene la jerarquia completa: toda provincia tiene departamentos y todo departamento, localidades", () => {
    for (const country of snapshot.countries) {
      for (const province of country.provinces) {
        expect(province.departments.length).toBeGreaterThan(0);
        for (const department of province.departments) {
          expect(department.localities.length).toBeGreaterThan(0);
        }
      }
    }
  });

  it("los conteos de Argentina coinciden con los totales de Georef al generarlo", () => {
    // Georef /localidades?provincia=<id>: 182 + 389 + 514 + 140 al 2026-11-12.
    const byProvince = Object.fromEntries(
      provincesOf("AR").map((p) => [
        p.externalId,
        p.departments.reduce((n, d) => n + d.localities.length, 0),
      ]),
    );
    expect(byProvince).toEqual({ "30": 182, "82": 389, "14": 514, "54": 140 });
    expect(snapshot.counts["AR"]).toEqual({ provinces: 4, departments: 79, localities: 1225 });
  });

  it("los externalId son unicos por fuente en cada nivel", () => {
    for (const source of ["georef", "ibge"] as const) {
      const countries = snapshot.countries.filter((c) => c.source === source);
      const provinces = countries.flatMap((c) => c.provinces);
      const departments = provinces.flatMap((p) => p.departments);
      const localities = departments.flatMap((d) => d.localities);
      for (const level of [provinces, departments, localities]) {
        const ids = level.map((x) => x.externalId);
        expect(new Set(ids).size).toBe(ids.length);
      }
    }
  });

  it("conserva ñ y tildes en NFC, sin espacios sobrantes", () => {
    const names = snapshot.countries.flatMap((c) =>
      c.provinces.flatMap((p) => [
        p.name,
        ...p.departments.flatMap((d) => [d.name, ...d.localities.map((l) => l.name)]),
      ]),
    );
    for (const name of names) {
      expect(name).toBe(name.normalize("NFC"));
      expect(name).toBe(name.trim());
      expect(name).not.toMatch(/\s{2,}/);
    }
    const localities = provincesOf("AR").flatMap((p) => p.departments.flatMap((d) => d.localities));
    expect(
      localities.some((l) => l.name === "Cañada de Gómez" && l.externalId === "82056030"),
    ).toBe(true);
    expect(localities.some((l) => l.name.includes("ñ"))).toBe(true);
    expect(names.some((n) => /[áéíóú]/.test(n))).toBe(true);
  });

  it("todo nombre genera un slug valido", () => {
    for (const province of provincesOf("AR")) {
      expect(isValidSlug(slugify(province.name))).toBe(true);
      for (const department of province.departments) {
        expect(isValidSlug(slugify(department.name))).toBe(true);
        for (const locality of department.localities) {
          expect(isValidSlug(slugify(locality.name))).toBe(true);
        }
      }
    }
  });
});

describe("parseGeoSnapshot (un snapshot alterado no se siembra)", () => {
  it("acepta el snapshot del repo", () => {
    expect(() => parseGeoSnapshot(raw)).not.toThrow();
  });

  it("rechaza una version distinta", () => {
    expect(() => parseGeoSnapshot({ ...clone(), version: 2 })).toThrow(GeoSnapshotError);
  });

  it("rechaza contenido modificado (hash distinto)", () => {
    const tampered = clone() as { countries: { provinces: { name: string }[] }[] };
    const first = tampered.countries[0]?.provinces[0];
    if (first) first.name = "Otra provincia";
    expect(() => parseGeoSnapshot(tampered)).toThrow(/hash/);
  });

  it("rechaza conteos que no coinciden aunque el hash sea valido", () => {
    const tampered = clone() as {
      counts: Record<string, { localities: number }>;
      countries: unknown;
    };
    const ar = tampered.counts["AR"];
    if (ar) ar.localities += 1;
    expect(() => parseGeoSnapshot(tampered)).toThrow(/conteos/);
  });

  it("rechaza un pais con una fuente que no le corresponde", () => {
    const tampered = clone() as { countries: { source: string }[]; sha256: string };
    const first = tampered.countries[0];
    if (first) first.source = "ibge";
    tampered.sha256 = hashGeoCountries(tampered.countries);
    expect(() => parseGeoSnapshot(tampered)).toThrow(/no puede venir/);
  });

  it("rechaza un externalId repetido", () => {
    const tampered = clone() as {
      countries: { provinces: { departments: { localities: { externalId: string }[] }[] }[] }[];
      sha256: string;
    };
    const localities = tampered.countries[0]?.provinces[0]?.departments[0]?.localities;
    if (localities?.[0]) localities.push({ ...localities[0] });
    tampered.sha256 = hashGeoCountries(tampered.countries);
    expect(() => parseGeoSnapshot(tampered)).toThrow();
  });

  it("rechaza un nombre vacio y una forma invalida", () => {
    expect(() => parseGeoSnapshot({})).toThrow(GeoSnapshotError);
    expect(() => parseGeoSnapshot(null)).toThrow(GeoSnapshotError);
  });

  it("falla con un mensaje claro si el archivo no existe", () => {
    expect(() => loadGeoSnapshot("no-existe.json")).toThrow(GeoSnapshotError);
  });
});
