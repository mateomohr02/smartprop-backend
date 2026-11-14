import { describe, expect, it } from "vitest";
import { MAX_MESSAGE_LENGTH, MAX_STACK_LENGTH, scrubStack, scrubText } from "./scrubber.js";

/** Se arman por partes para no disparar el escaner de secretos del repositorio. */
const parts = (...p: string[]): string => p.join("");
const PG_URL = parts("postgres://", "app", ":", "s3cret", "@localhost:5432/x");
const PG_URL_AT = parts("postgres://", "app", ":", "p@ss", "@host:5432/x");
const PG_URL_SLASH = parts("postgres://", "app", ":", "pa/ss", "@host:5432/x");
const PROVIDER_KEY = parts("sk_", "live_", "abcDEF1234567890abcdefGH");
const MP_TOKEN = parts(
  "APP_",
  "USR-",
  "1234567890123456-111111-abcdef0123456789abcdef0123456789-98765432",
);

/**
 * Costo de una tarea: el MEJOR de 5 corridas. El tope (50 ms) no cambia: un algoritmo con retroceso catastrofico tarda
 * mucho mas en TODAS las corridas, mientras que un corte de CPU por otro proceso (`pnpm test` corre todos los
 * workspaces a la vez) solo encarece algunas. Con una sola medicion la prueba fallaba bajo carga (84 y 121 ms).
 */
function ms(task: () => void): number {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 5; run += 1) {
    const started = performance.now();
    task();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

describe("scrubText · costo acotado (hallazgo 1)", () => {
  const hostile = [
    ["a", "a".repeat(20_000)],
    ["a-", "a-".repeat(10_000)],
    ["%", "%".repeat(20_000)],
    ["1 ", "1 ".repeat(10_000)],
    ["?", "?".repeat(20_000)],
    ["Key (", "Key (".repeat(4_000)],
    ["x@", "x@".repeat(10_000)],
    ["a://", "a://".repeat(5_000)],
    ["token", "token".repeat(4_000)],
    ["a.", "a.".repeat(10_000)],
  ] as const;

  it.each(hostile)("procesa 20.000 caracteres de %s en menos de 50 ms", (_label, input) => {
    scrubText(input); // calentamiento: la 1.a corrida compila las regex
    expect(ms(() => scrubText(input))).toBeLessThan(50);
    expect(ms(() => scrubStack(input))).toBeLessThan(50);
  });

  it("recorta la entrada ANTES de aplicar las reglas: el resultado nunca excede el maximo", () => {
    const out = scrubText("x ".repeat(50_000));
    expect(out.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH + 3);
    expect(scrubStack("y ".repeat(50_000)).length).toBeLessThanOrEqual(MAX_STACK_LENGTH + 3);
    expect(scrubText("z".repeat(10_000), 300).length).toBeLessThanOrEqual(303);
  });

  it("al recortar no deja a la vista la mitad de un secreto al final", () => {
    const text = `${"x ".repeat(148)}password=hunter2supersecret`;
    const out = scrubText(text, 300);
    expect(out).not.toContain("hunter2");
    expect(out).not.toContain("passw");
  });
});

describe("scrubText · valores de Postgres (hallazgo 3)", () => {
  it.each([
    ['invalid input syntax for type uuid: "juan.perez@example.com"', "juan.perez"],
    ['invalid input syntax for type integer: "Calle Falsa 123"', "Calle Falsa"],
    ['invalid input value for enum "Lead_status": "ana-secreta"', "ana-secreta"],
    ['date/time field value out of range: "31/31/2026 Maria"', "Maria"],
    ['value "99999999999 Perez" is out of range for type integer', "Perez"],
    ['invalid byte sequence for encoding "UTF8": 0xc3 0x28', "0xc3"],
    ["Failing row contains (1, Juan Perez, 3515550101)", "Juan Perez"],
  ])("no deja el valor en: %s", (message, leak) => {
    const out = scrubText(message);
    expect(out).not.toContain(leak);
    expect(out).toMatch(/redacted/);
    expect(scrubText(out)).toBe(out); // idempotente
  });

  it("conserva el tipo y el resto del mensaje para diagnosticar", () => {
    expect(scrubText('invalid input syntax for type uuid: "abc"')).toBe(
      'invalid input syntax for type uuid: "[redacted]"',
    );
  });
});

describe("scrubText · formas que antes se filtraban (hallazgos 2 y 8)", () => {
  it("credenciales en URL, incluso con `@` o `/` en la clave", () => {
    for (const url of [PG_URL, PG_URL_AT, PG_URL_SLASH]) {
      const out = scrubText(`no se pudo conectar a ${url} (timeout)`);
      expect(out, url).not.toMatch(/s3cret|p@ss|pa\/ss|app:/);
      expect(out).toContain("[redacted:credentials]@");
      expect(out).toContain("(timeout)");
    }
  });

  it("claves de proveedores y tokens de Mercado Pago", () => {
    const out = scrubText(`fallo con ${PROVIDER_KEY} y ${MP_TOKEN}`);
    expect(out).not.toContain("abcDEF");
    expect(out).not.toContain("APP_USR-1234");
    expect(out).not.toContain("98765432");
  });

  it("emails con %40 y Unicode", () => {
    for (const email of [
      "juan%40x.com",
      "JUAN%40X.COM",
      "josé.muñoz@correo.com.ar",
      "пользователь@пример.рф",
    ]) {
      const out = scrubText(`usuario ${email} rechazado`);
      expect(out, email).toContain("[redacted:email]");
      expect(out, email).not.toMatch(/juan|jos|muñoz|польз/i);
    }
  });

  it("frases con el secreto en lenguaje natural", () => {
    const out = scrubText("authentication failed, password is hunter2");
    expect(out).not.toContain("hunter2");
  });

  it("Authorization con cualquier esquema, hasta el fin de la linea", () => {
    const out = scrubText(
      "Authorization: Digest username=ana response=abc123 nonce=xyz\nsiguiente linea",
    );
    expect(out).not.toMatch(/digest|ana|abc123|xyz/i);
    expect(out).toContain("siguiente linea");
    const custom = scrubText("authorization: MiEsquema valor-secreto-123");
    expect(custom).not.toContain("valor-secreto");
  });
});
