import { describe, expect, it } from "vitest";
import {
  AMENITY_DEFAULTS,
  CATALOG_DEFAULTS,
  PROPERTY_TYPE_DEFAULTS,
  ROOM_TYPE_DEFAULTS,
} from "./data/catalog-defaults.js";
import { isValidSlug, MAX_SLUG_LENGTH, SlugAllocator, slugify } from "./slug.js";

describe("slugify", () => {
  it.each([
    ["Entre Ríos", "entre-rios"],
    ["Cañada de Gómez", "canada-de-gomez"],
    ["São Miguel do Oeste", "sao-miguel-do-oeste"],
    ["Maçaranduba", "macaranduba"],
    ["Foz do Iguaçu", "foz-do-iguacu"],
    ["Ñuñorco", "nunorco"],
    ["Bialet Massé", "bialet-masse"],
    ["  Villa   Gobernador Gálvez ", "villa-gobernador-galvez"],
    [
      "Tierra del Fuego, Antártida e Islas del Atlántico Sur",
      "tierra-del-fuego-antartida-e-islas-del-atlantico-sur",
    ],
    ["PH", "ph"],
  ])("%s -> %s", (name, slug) => {
    expect(slugify(name)).toBe(slug);
    expect(isValidSlug(slug)).toBe(true);
  });

  it("acepta un nombre escrito en NFD igual que en NFC", () => {
    expect(slugify("Cañada".normalize("NFD"))).toBe(slugify("Cañada".normalize("NFC")));
  });

  it("devuelve vacio si no queda ningun caracter utilizable", () => {
    expect(slugify("¿?!")).toBe("");
  });

  it("respeta el largo maximo sin dejar un guion al final", () => {
    const slug = slugify(`${"a".repeat(118)} bbbbbb`);
    expect(slug.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(slug.endsWith("-")).toBe(false);
    expect(isValidSlug(slug)).toBe(true);
  });
});

describe("SlugAllocator", () => {
  it("usa el slug del nombre cuando esta libre", () => {
    const allocator = new SlugAllocator();
    expect(allocator.allocate("Rosario", "82084270")).toBe("rosario");
  });

  it("desambigua homonimos con el externalId (sin depender del orden)", () => {
    const allocator = new SlugAllocator();
    expect(allocator.allocate("Concordia", "30015060")).toBe("concordia");
    expect(allocator.allocate("Concordia", "3001506005")).toBe("concordia-3001506005");
  });

  it("no reutiliza un slug ya ocupado por una fila existente", () => {
    const allocator = new SlugAllocator(["cordoba"]);
    expect(allocator.allocate("Córdoba", "14014010")).toBe("cordoba-14014010");
  });

  it("recorta la base para que base + id entren en el maximo", () => {
    const allocator = new SlugAllocator();
    const longName = "x".repeat(150);
    const first = allocator.allocate(longName, "1");
    const second = allocator.allocate(longName, "22");
    expect(first.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(second.length).toBeLessThanOrEqual(MAX_SLUG_LENGTH);
    expect(second.endsWith("-22")).toBe(true);
    expect(new Set([first, second]).size).toBe(2);
    expect(isValidSlug(second)).toBe(true);
  });

  it("cae a un contador si ni con el id queda libre", () => {
    const allocator = new SlugAllocator(["casa", "casa-1"]);
    expect(allocator.allocate("Casa", "1")).toBe("casa-1-2");
  });

  it("un nombre sin caracteres usa el externalId", () => {
    expect(new SlugAllocator().allocate("???", "4200051")).toBe("4200051");
    expect(new SlugAllocator().allocate("???", "???")).toBe("sin-nombre");
  });
});

describe("catalog-defaults", () => {
  it("tiene las listas pedidas con slugs validos y unicos por catalogo", () => {
    for (const items of Object.values(CATALOG_DEFAULTS)) {
      expect(items.length).toBeGreaterThan(5);
      const slugs = items.map((i) => i.slug);
      expect(new Set(slugs).size).toBe(slugs.length);
      for (const item of items) {
        expect(isValidSlug(item.slug)).toBe(true);
        expect(item.name.trim()).not.toBe("");
      }
    }
  });

  it("incluye los elementos basicos pedidos", () => {
    const names = (items: readonly { name: string }[]) => items.map((i) => i.name);
    expect(names(PROPERTY_TYPE_DEFAULTS)).toEqual(
      expect.arrayContaining([
        "Casa",
        "Departamento",
        "PH",
        "Terreno",
        "Galpón",
        "Campo",
        "Cochera",
      ]),
    );
    expect(names(AMENITY_DEFAULTS)).toEqual(
      expect.arrayContaining(["Pileta", "Quincho", "Parrilla", "Balcón", "Ascensor", "Seguridad"]),
    );
    expect(names(ROOM_TYPE_DEFAULTS)).toEqual(
      expect.arrayContaining([
        "Dormitorio",
        "Baño",
        "Cocina",
        "Living",
        "Comedor",
        "Lavadero",
        "Garaje",
        "Patio",
      ]),
    );
  });
});
