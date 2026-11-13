import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { CLOUDINARY_ID_REGEX } from "@smartprop/shared";
import { MEDIA_SCOPES, resolveMediaConfig } from "./media.config.js";
import {
  changeBreaksCover,
  coverIsValid,
  deletionBreaksCover,
  describeUploadProblem,
  isOwnMediaId,
  mediaFolder,
} from "./media.rules.js";

const tenant = randomUUID();
const otherTenant = randomUUID();
const property = randomUUID();
const otherProperty = randomUUID();
const own = (file: string) => `${mediaFolder(tenant, property)}/${file}`;

describe("mediaFolder / isOwnMediaId (el prefijo se reconstruye desde la sesion)", () => {
  it("la carpeta es smartprop/<tenant>/properties/<inmueble>", () => {
    expect(mediaFolder(tenant, property)).toBe(`smartprop/${tenant}/properties/${property}`);
  });

  it("acepta un archivo de la carpeta propia (y su forma pasa el regex del contrato)", () => {
    for (const file of ["abc123", "A_b-9", "x".repeat(128)]) {
      expect(isOwnMediaId(tenant, property, own(file))).toBe(true);
      expect(CLOUDINARY_ID_REGEX.test(own(file))).toBe(true);
    }
  });

  it.each([
    ["otro tenant", `${mediaFolder(otherTenant, property)}/abc`],
    ["otro inmueble", `${mediaFolder(tenant, otherProperty)}/abc`],
    ["sin carpeta", "abc"],
    ["raiz sola", `smartprop/${tenant}/abc`],
    ["carpeta propia sin archivo", `${mediaFolder(tenant, property)}/`],
    ["subcarpeta", own("sub/abc")],
    ["traversal ..", `${mediaFolder(tenant, property)}/../abc`],
    [
      "traversal entre carpetas",
      `smartprop/${tenant}/properties/${property}/../${otherProperty}/abc`,
    ],
    ["segmento de puntos", own("..")],
    ["punto simple", own(".")],
    ["archivo con punto", own("a.b")],
    ["doble barra", `${mediaFolder(tenant, property)}//abc`],
    ["barra inicial", `/${own("abc")}`],
    ["caracter de control", own("a\nb")],
    ["porcentaje codificado", own("%2e%2e")],
    ["prefijo parcial del inmueble", `${mediaFolder(tenant, property)}x/abc`],
    ["archivo demasiado largo", own("x".repeat(129))],
    ["mayusculas del uuid cambiadas", own("abc").replace(tenant, tenant.toUpperCase())],
  ])("rechaza %s", (_label, id) => {
    expect(isOwnMediaId(tenant, property, id)).toBe(false);
  });
});

describe("describeUploadProblem (lo que dice Cloudinary, no el cliente)", () => {
  const ok = { publicId: "a/b", resourceType: "image" as const, format: "jpg", bytes: 1000 };

  it("acepta jpg/jpeg/png/webp para imagen y plano, y mp4 para video", () => {
    for (const format of ["jpg", "jpeg", "png", "webp"]) {
      expect(describeUploadProblem("image", { ...ok, format })).toBeNull();
      expect(describeUploadProblem("floorplan", { ...ok, format })).toBeNull();
    }
    expect(
      describeUploadProblem("video", { ...ok, resourceType: "video", format: "mp4" }),
    ).toBeNull();
  });

  it("rechaza formatos que no corresponden al tipo (gif, svg, mp4 como imagen, jpg como video)", () => {
    for (const format of ["gif", "svg", "mp4", "pdf", ""]) {
      expect(describeUploadProblem("image", { ...ok, format })).toMatch(/formato/i);
    }
    expect(describeUploadProblem("video", { ...ok, format: "jpg" })).toMatch(/formato/i);
  });

  it("rechaza archivos que superan el limite del tipo (10 MB imagen, 100 MB video) y vacios", () => {
    expect(describeUploadProblem("image", { ...ok, bytes: 10 * 1024 * 1024 })).toBeNull();
    expect(describeUploadProblem("image", { ...ok, bytes: 10 * 1024 * 1024 + 1 })).toMatch(/10 MB/);
    expect(
      describeUploadProblem("video", { ...ok, format: "mp4", bytes: 100 * 1024 * 1024 + 1 }),
    ).toMatch(/100 MB/);
    expect(describeUploadProblem("image", { ...ok, bytes: 0 })).toMatch(/vacío/);
  });
});

describe("deletionBreaksCover (regla de portada de L02)", () => {
  const m = (
    id: string,
    position: number,
    alt: Record<string, string> = { es: "texto" },
    type: "image" | "video" | "floorplan" = "image",
  ) => ({
    id,
    type,
    position,
    altByLocale: alt,
  });

  it("borrar la unica imagen rompe la portada", () => {
    expect(deletionBreaksCover([m("a", 0)], "a")).toBe(true);
  });

  it("borrar la portada con otra imagen con texto alternativo no la rompe", () => {
    expect(deletionBreaksCover([m("a", 0), m("b", 1)], "a")).toBe(false);
  });

  it("borrar la portada cuando la siguiente imagen no tiene texto alternativo (es) la rompe", () => {
    expect(deletionBreaksCover([m("a", 0), m("b", 1, {})], "a")).toBe(true);
    expect(deletionBreaksCover([m("a", 0), m("b", 1, { pt: "texto" })], "a")).toBe(true);
  });

  it("videos y planos no son portada: con solo un video detras, borrar la imagen rompe la portada", () => {
    expect(
      deletionBreaksCover(
        [m("a", 0), m("v", 1, { es: "x" }, "video"), m("p", 2, { es: "x" }, "floorplan")],
        "a",
      ),
    ).toBe(true);
  });

  it("borrar un medio que NO es la portada nunca la rompe (aunque la portada actual sea invalida)", () => {
    expect(deletionBreaksCover([m("a", 0, {}), m("b", 1)], "b")).toBe(false);
    expect(deletionBreaksCover([m("a", 0), m("v", 1, {}, "video")], "v")).toBe(false);
  });

  it("la portada es la primera imagen por posicion, no por orden de la lista", () => {
    expect(deletionBreaksCover([m("b", 1), m("a", 0)], "a")).toBe(false);
    expect(deletionBreaksCover([m("b", 1), m("a", 0)], "b")).toBe(false);
  });
});

describe("resolveMediaConfig", () => {
  it("el tope nunca supera el maximo del contrato (60) y los scopes de rate limit son distintos", () => {
    expect(resolveMediaConfig().maxPerProperty).toBe(60);
    expect(resolveMediaConfig({ maxPerProperty: 500 }).maxPerProperty).toBe(60);
    expect(resolveMediaConfig({ maxPerProperty: 30 }).maxPerProperty).toBe(30);
    expect(new Set(Object.values(MEDIA_SCOPES)).size).toBe(5);
  });
});

describe("changeBreaksCover (regla de portada para order y PUT media/:mediaId)", () => {
  const m = (id: string, position: number, alt: Record<string, string> = { es: "texto" }) => ({
    id,
    type: "image" as const,
    position,
    altByLocale: alt,
  });

  it("coverIsValid: hay primera imagen con texto alternativo (es) no vacio", () => {
    expect(coverIsValid([m("a", 0)])).toBe(true);
    expect(coverIsValid([])).toBe(false);
    expect(coverIsValid([m("a", 0, {})])).toBe(false);
    expect(coverIsValid([m("a", 0, { es: "  " })])).toBe(false);
  });

  it("reordenar: poner primera una imagen sin texto rompe la portada; con texto, no", () => {
    const before = [m("a", 0), m("b", 1, {})];
    expect(changeBreaksCover(before, [m("b", 0, {}), m("a", 1)])).toBe(true);
    expect(changeBreaksCover(before, [m("a", 0), m("b", 1, {})])).toBe(false);
    expect(changeBreaksCover([m("a", 0), m("b", 1)], [m("b", 0), m("a", 1)])).toBe(false);
  });

  it("editar el texto: vaciar el de la portada la rompe; vaciar el de otra imagen, no", () => {
    expect(changeBreaksCover([m("a", 0)], [m("a", 0, {})])).toBe(true);
    expect(changeBreaksCover([m("a", 0), m("b", 1)], [m("a", 0), m("b", 1, {})])).toBe(false);
  });

  it("si la portada ya estaba mal, el cambio no se bloquea (no la empeora)", () => {
    expect(changeBreaksCover([m("a", 0, {})], [m("a", 0, {})])).toBe(false);
  });
});
