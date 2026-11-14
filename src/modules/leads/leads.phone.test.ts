import { PHONE_E164_REGEX, RawPhoneSchema } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import { normalizePhoneE164 } from "./leads.phone.js";

/** Normalizacion E.164 con `libphonenumber` (region AR): la base de la deduplicacion por telefono (FUN-03). */
describe("normalizePhoneE164", () => {
  it.each([
    ["+5493434123456", "+5493434123456"],
    ["0343 15 412 3456", "+5493434123456"], // celular con 0 y 15: forma canonica +549
    ["(0343) 15-412-3456", "+5493434123456"],
    ["011 15 5566 7788", "+5491155667788"],
    ["+54 9 11 5566-7788", "+5491155667788"],
    ["+55 48 99999 8888", "+5548999998888"], // Brasil
    ["+1 415 555 2671", "+14155552671"],
    ["03434123456", "+543434123456"], // fijo con 0
  ])("%s -> %s", (raw, expected) => {
    const compact = RawPhoneSchema.parse(raw);
    expect(normalizePhoneE164(compact)).toBe(expected);
    expect(PHONE_E164_REGEX.test(expected)).toBe(true);
  });

  it("las dos formas de escribir el mismo celular dan el mismo numero (dedupe)", () => {
    expect(normalizePhoneE164("0343154123456")).toBe(normalizePhoneE164("+5493434123456"));
  });

  it.each(["12345678", "+0123456789", "1234567", "+54 11 1", "00000000"])(
    "%s no puede ser un telefono -> null",
    (raw) => {
      expect(normalizePhoneE164(raw.replace(/[^+\d]/g, ""))).toBeNull();
    },
  );

  it("nunca lanza ante texto raro", () => {
    for (const raw of ["", "+", "abc", "++54", "+54".repeat(20)]) {
      expect(() => normalizePhoneE164(raw)).not.toThrow();
    }
  });
});
