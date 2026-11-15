import {
  LISTING_OPERATIONS,
  LOCALES,
  OPERATION_URL_VALUES,
  UtmLinkResponseDataSchema,
  appendUtmParams,
  buildUtmParams,
} from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import { PUBLIC_OPERATION_SEGMENT, publicListingPath } from "./metrics.utm-link.js";

describe("ruta publica de una publicacion (espejo de la tabla de rutas del sitio)", () => {
  it("cubre todos los idiomas y operaciones, sin segmentos vacios ni repetidos dentro de un idioma", () => {
    for (const locale of LOCALES) {
      const segments = LISTING_OPERATIONS.map((op) => PUBLIC_OPERATION_SEGMENT[locale][op]);
      expect(segments.every((segment) => /^[a-z]+(?:-[a-z]+)*$/.test(segment))).toBe(true);
      expect(new Set(segments).size).toBe(LISTING_OPERATIONS.length);
    }
  });

  it("el espanol coincide con OPERATION_URL_VALUES de shared (la unica parte que shared define)", () => {
    expect(PUBLIC_OPERATION_SEGMENT.es).toEqual(OPERATION_URL_VALUES);
  });

  it("/<operacion>/<slug> sin prefijo de idioma (es el idioma principal)", () => {
    expect(publicListingPath("sale", "casa-con-pileta", "es")).toBe("/venta/casa-con-pileta");
    expect(publicListingPath("rent", "depto-centro", "es")).toBe("/alquiler/depto-centro");
    expect(publicListingPath("temporary", "cabana", "pt")).toBe("/temporada/cabana");
    expect(publicListingPath("temporary", "cabin", "en")).toBe("/short-term/cabin");
  });

  it("con los UTM del generador arma una URL valida para el contrato", () => {
    const url = appendUtmParams(
      `https://inmo.example.com${publicListingPath("sale", "casa", "es")}`,
      buildUtmParams("whatsapp_status", "loteo-norte"),
    );
    expect(url).toBe(
      "https://inmo.example.com/venta/casa?utm_source=whatsapp&utm_medium=messaging&utm_campaign=loteo-norte&utm_content=status",
    );
    expect(UtmLinkResponseDataSchema.parse({ url }).url).toBe(url);
  });
});
