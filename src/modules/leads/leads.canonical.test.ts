import { describe, expect, it } from "vitest";
import { canonicalEmailKey, canonicalPhoneKey } from "./leads.canonical.js";

describe("canonicalEmailKey", () => {
  it.each([
    ["Persona@Example.com", "persona@example.com"],
    ["persona+etiqueta@example.com", "persona@example.com"],
    ["persona+a+b@example.com", "persona@example.com"],
    ["per.sona@example.com", "per.sona@example.com"],
    ["Per.So.Na+x@gmail.com", "persona@gmail.com"],
    ["persona@googlemail.com", "persona@gmail.com"],
    ["  persona@GMAIL.com ", "persona@gmail.com"],
    ["+raro@example.com", "+raro@example.com"],
    ["sin-arroba", "sin-arroba"],
  ])("%s -> %s", (input, expected) => {
    expect(canonicalEmailKey(input)).toBe(expected);
  });

  it("no mezcla personas distintas", () => {
    expect(canonicalEmailKey("a@gmail.com")).not.toBe(canonicalEmailKey("b@gmail.com"));
    expect(canonicalEmailKey("a@example.com")).not.toBe(canonicalEmailKey("a@example.org"));
  });
});

describe("canonicalPhoneKey", () => {
  it("variantes del mismo celular dan la misma clave E.164", () => {
    const keys = ["0343154123456", "+5493434123456", "+54 9 343 412 3456"].map((raw) =>
      canonicalPhoneKey(raw.replace(/[^+\d]/g, "")),
    );
    expect(new Set(keys).size).toBe(1);
    expect(keys[0]).toBe("+5493434123456");
  });
  it("si no se puede normalizar, el texto tal cual", () => {
    expect(canonicalPhoneKey("12345678")).toBe("12345678");
  });
});
