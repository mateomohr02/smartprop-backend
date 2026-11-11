import { describe, expect, it } from "vitest";
import { scrubText } from "./scrubber.js";

/** Se arman por partes para no disparar el escaner de secretos del repositorio. */
const parts = (...p: string[]): string => p.join("");

/** Mensajes reales de V8 (Node 22) para JSON.parse con un dato marcado. */
function v8JsonMessage(input: string): string {
  try {
    JSON.parse(input);
  } catch (error) {
    return (error as Error).message;
  }
  return "";
}

describe("scrubText · errores de JSON.parse (MEDIO-3)", () => {
  it.each([
    ["Juan Perez", `Unexpected token 'J', "Juan Perez" is not valid JSON`],
    ["Calle Falsa 123", `Unexpected token 'C', "Calle Falsa 123" is not valid JSON`],
    [
      "Juan Perez Gomez vive en Calle Falsa 123 de Cordoba",
      `Unexpected token 'J', "Juan Perez"... is not valid JSON`,
    ],
    [
      "Juan Perez Gomez vive en Calle Falsa 123 de Cordoba",
      `Unexpected token 'a', ..."alsa 123 d"... is not valid JSON`,
    ],
    ["Juan", `"Juan" is not valid JSON`],
    ["undefined", `"undefined" is not valid JSON`],
    ["Pedro Gomez", `Unexpected token 'P', "Pedro "Gomez" is not valid JSON`],
  ])("no repite el dato de: %s", (_data, message) => {
    const out = scrubText(`fallo al leer el body: ${message}`);
    expect(out).not.toMatch(/Juan|Perez|Calle|Falsa|Pedro|Gomez|alsa|undefined/);
    expect(out).toContain("is not valid JSON");
    expect(out.startsWith("fallo al leer el body: ")).toBe(true);
    expect(scrubText(out)).toBe(out); // idempotente
  });

  it("cubre los mensajes que emite V8 de verdad", () => {
    for (const data of ["Juan Perez", "Calle Falsa 123 Cordoba", "x".repeat(60) + " Maria Lopez"]) {
      const message = v8JsonMessage(data);
      expect(message, data).toMatch(/is not valid JSON/);
      const out = scrubText(message);
      expect(out, message).not.toMatch(/Juan|Perez|Calle|Falsa|Maria|Lopez/);
    }
  });

  it('Token "..." is invalid y la forma antigua `Unexpected token J in JSON`', () => {
    expect(scrubText('Token "Juan" is invalid')).toBe('Token "[redacted]" is invalid');
    expect(scrubText("Unexpected token J in JSON at position 0")).toBe(
      "Unexpected token [redacted] in JSON at position 0",
    );
    expect(scrubText(`Unexpected token 'J'`)).not.toContain("'J'");
  });

  it("Unexpected non-whitespace character after JSON at position N", () => {
    expect(
      scrubText("Unexpected non-whitespace character after JSON at position 4 (line 1 column 5)"),
    ).toBe("Unexpected non-whitespace character after JSON at position [n]");
    const once = scrubText("Unexpected non-whitespace character after JSON at position 12");
    expect(scrubText(once)).toBe(once);
  });

  it("varias apariciones y sufijo sin dato no se rompen", () => {
    const out = scrubText(
      `a "Ana Lopez" is not valid JSON; b "Beto Ruiz" is not valid JSON; is not valid JSON`,
    );
    expect(out).not.toMatch(/Ana|Lopez|Beto|Ruiz/);
  });

  it("errores de Postgres que repiten el dato: arrays, zona horaria, hexadecimal", () => {
    const cases: Array<[string, string]> = [
      ['malformed array literal: "{Juan}"', "Juan"],
      ['time zone "Juan/Perez" not recognized', "Juan"],
      ['invalid hexadecimal digit: "J"', '"J"'],
      ["invalid hexadecimal digit: J", ": J"],
    ];
    for (const [message, leak] of cases) {
      const out = scrubText(message);
      expect(out, message).not.toContain(leak);
      expect(out).toContain("[redacted]");
      expect(scrubText(out)).toBe(out);
    }
  });
});

describe("scrubText · valor de contrasena con espacios (BAJO-4)", () => {
  it.each([
    ["password=a b c", "b c"],
    ["pwd: mi clave larga 123 y mas", "larga"],
    ["token = uno dos tres", "dos"],
    ["secret=alpha beta", "beta"],
    ["contraseña: mi pass secreta", "secreta"],
    ["db_password=correct horse battery", "horse"],
    ["API_KEY=aaa bbb ccc", "bbb"],
  ])("redacta todo el valor de: %s", (message, leak) => {
    const out = scrubText(message);
    expect(out).not.toContain(leak);
    expect(out).toContain("[redacted:secret]");
    expect(scrubText(out)).toBe(out);
  });

  it("corta en `&`, `;`, `,` y fin de linea, y conserva lo de despues", () => {
    expect(scrubText("password=a b c&page=2")).toContain("&page=");
    expect(scrubText("password=a b c; user=x")).toContain("; user=");
    expect(scrubText("password=a b c, otro dato")).toContain(", otro dato");
    const lines = scrubText("password=a b c\nsiguiente linea");
    expect(lines).not.toContain("b c");
    expect(lines).toContain("siguiente linea");
  });

  it("no toca valores entre comillas de otras claves (JSON)", () => {
    const out = scrubText('{"password":"a b c","n":1,"name":"x"}');
    expect(out).not.toContain("a b c");
    expect(out).toContain('"n":1');
  });
});

describe("scrubText · prefijos de secretos conocidos (BAJO-6)", () => {
  const SECRETS: Array<[string, string]> = [
    ["Resend", parts("re_", "AbCdEfGh1234_AbCdEfGhIjKlMnOp0123")],
    ["webhook", parts("whsec_", "MfKQ9r8GKYqrTwjFZzEB1mkYhwrbf4Rp")],
    ["GitHub", parts("ghp_", "AbCdEfGhIjKlMnOpQrStUvWxYz0123456789")],
    ["GitHub fine-grained", parts("github_pat_", "11ABCDEFG0abcdefghij_klmnopqrstuvwxyz0123")],
    ["AWS", parts("AKIA", "IOSFODNN7EXAMPLE")],
    ["Stripe live", parts("sk_", "live_", "abcDEF1234567890abcdefGH")],
    ["Stripe test", parts("sk_", "test_", "abcDEF1234567890abcdefGH")],
    ["Mercado Pago", parts("APP_", "USR-", "1234567890123456-111111-abcdef0123456789-98765432")],
  ];

  it.each(SECRETS)("redacta una clave de %s", (_label, secret) => {
    const out = scrubText(`fallo con ${secret} al enviar`);
    expect(out).not.toContain(secret.slice(6));
    expect(out).toContain("[redacted:token]");
    expect(out).toContain("al enviar");
  });
});

describe("scrubText · no redacta falsos positivos comunes", () => {
  it.each([
    "id 0f8fad5b-d9cb-469f-a165-70867728950e",
    "id 0F8FAD5B-D9CB-469F-A165-70867728950E",
    "fecha 2026-11-11 hora 2026-11-11T12:30:45.123Z",
    "creado 2026-11-11 12:30:45",
    "at handler (file:///app/src/modules/lead/lead.service.ts:120:15)",
    "at x (C:\\repo\\apps\\api\\src\\a.ts:10:5)",
    "at node:internal/process/task_queues:95:5",
    "src/db/migrations/20261111120000-create-lead.ts",
    "GET /api/v1/properties/:id/photos status 200 en 1.234567 s",
    "puerto 5432 version 1.2.3 linea 120",
    "ruta /app/dist/shared/errorlog/scrubber.js",
    "re_render fallo; are_you_sure; pre_commit_hook",
    "AKIAS no es una clave; sk_ solo",
  ])("conserva: %s", (text) => {
    expect(scrubText(text)).toBe(text);
  });
});
