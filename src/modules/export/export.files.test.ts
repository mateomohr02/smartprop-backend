import { describe, expect, it } from "vitest";
import { readZip } from "../../../test-utils/zip.js";
import { csvCell, toCsv, toZip } from "./export.files.js";

describe("csvCell", () => {
  it("texto simple, numeros, booleanos, nulos y fechas", () => {
    expect(csvCell("hola")).toBe("hola");
    expect(csvCell(12)).toBe("12");
    expect(csvCell(-3)).toBe("-3");
    expect(csvCell(true)).toBe("true");
    expect(csvCell(null)).toBe("");
    expect(csvCell(undefined)).toBe("");
    expect(csvCell(new Date("2026-11-11T12:00:00Z"))).toBe("2026-11-11T12:00:00.000Z");
  });

  it("encomilla comas, comillas y saltos de linea (RFC 4180)", () => {
    expect(csvCell("a,b")).toBe('"a,b"');
    expect(csvCell('di "hola"')).toBe('"di ""hola"""');
    expect(csvCell("dos\nlineas")).toBe('"dos\nlineas"');
    expect(csvCell("cr\rlf")).toBe('"cr\rlf"');
  });

  it.each(["=1+1", "+cmd", "-2+3", "@SUM(A1)", "\tcelda", "\rcelda", '=HYPERLINK("x")'])(
    "un texto que empieza como formula (%j) no se ejecuta: prefijo '",
    (text) => {
      expect(csvCell(text).replace(/^"/, "").startsWith("'")).toBe(true);
    },
  );

  it("quita caracteres nulos y no toca un texto que solo contiene el signo en el medio", () => {
    expect(csvCell("a\u0000b")).toBe("ab");
    expect(csvCell("a=b")).toBe("a=b");
    expect(csvCell("5-3")).toBe("5-3");
  });
});

describe("toCsv", () => {
  it("encabezado, CRLF y BOM UTF-8", () => {
    const csv = toCsv(
      ["a", "b"],
      [
        [1, "x,y"],
        [null, "z"],
      ],
    ).toString("utf8");
    expect(csv).toBe('﻿a,b\r\n1,"x,y"\r\n,z\r\n');
  });
});

describe("toZip", () => {
  it("un ZIP stored valido: nombres, contenido y CRC se leen de vuelta", () => {
    const zip = toZip([
      { name: "a.csv", data: Buffer.from("uno") },
      { name: "b.csv", data: Buffer.from("áéí ñ — dos") },
    ]);
    const files = readZip(zip);
    expect(Object.keys(files)).toEqual(["a.csv", "b.csv"]);
    expect(files["a.csv"]!.toString()).toBe("uno");
    expect(files["b.csv"]!.toString()).toBe("áéí ñ — dos");
  });

  it("es reproducible (marca de fecha fija) y un ZIP vacio es valido", () => {
    const entries = [{ name: "x.csv", data: Buffer.from("x") }];
    expect(toZip(entries).equals(toZip(entries))).toBe(true);
    expect(readZip(toZip([]))).toEqual({});
  });

  it.each(["../x.csv", "a/b.csv", "", ".oculto", "con espacio.csv", "x".repeat(70)])(
    "rechaza el nombre %j (sin rutas ni caracteres raros)",
    (name) => {
      expect(() => toZip([{ name, data: Buffer.from("x") }])).toThrow();
    },
  );

  it("el lector detecta un CRC alterado", () => {
    const zip = toZip([{ name: "a.csv", data: Buffer.from("contenido") }]);
    const at = zip.indexOf(Buffer.from("contenido"));
    zip.writeUInt8(zip.readUInt8(at) ^ 0xff, at);
    expect(() => readZip(zip)).toThrow(/CRC/);
  });
});
