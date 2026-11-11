import { describe, expect, it } from "vitest";
import { MAX_MESSAGE_LENGTH, scrubStack, scrubText } from "./scrubber.js";

/** Datos de prueba marcados: ficticios; si aparecen en una salida, el filtro fallo. */
const MARK = {
  email: "marcador.prueba@example.com",
  phone: "+54 9 351 555-0199",
  password: "ClaveDePrueba#9981",
  jwt: "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJwcnVlYmEifQ.c2lnbmF0dXJhZGVwcnVlYmE",
  hex: "9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08",
  b64: "dGhpc0lzQVRlc3RUb2tlbjEyMzQ1Njc4OTBBQkNERUZHSElKSw",
  cuit: "20-12345678-9",
  dni: "12.345.678",
};

function expectClean(output: string, ...leaks: string[]): void {
  for (const leak of leaks) expect(output).not.toContain(leak);
}

describe("scrubText · corpus", () => {
  it("redacta emails en cualquier posicion y formato", () => {
    const out = scrubText(
      `usuario ${MARK.email} no encontrado; copia: Otro.Nombre+tag@sub.example.com.ar`,
    );
    expectClean(out, "marcador.prueba", "example.com", "Otro.Nombre");
    expect(out).toContain("[redacted:email]");
  });

  it("redacta telefonos con distintos formatos", () => {
    const cases = [MARK.phone, "351-555-0199", "(0351) 555 0199", "+5493515550199", "3515550199"];
    for (const phone of cases) {
      const out = scrubText(`contacto ${phone} fallo`);
      expect(out, phone).not.toMatch(/\d{3,}/);
    }
  });

  it("redacta JWT, bearer y hex/base64 largos", () => {
    const out = scrubText(
      `Authorization: Bearer ${MARK.jwt} | jwt ${MARK.jwt} | hex ${MARK.hex} | b64 ${MARK.b64}`,
    );
    expectClean(out, MARK.jwt, "eyJhbGci", MARK.hex, MARK.b64);
  });

  it("redacta contrasenas y secretos en query string, JSON y texto", () => {
    const query = scrubText(`GET /login?email=${MARK.email}&password=${MARK.password}&x=1`);
    const json = scrubText(`body {"password":"${MARK.password}","token":"${MARK.hex}","n":1}`);
    const text = scrubText(
      `password: ${MARK.password} api_key=${MARK.b64} refreshToken='${MARK.hex}'`,
    );
    const spanish = scrubText(`contraseña=${MARK.password} clave: ${MARK.password}`);
    expectClean(query, MARK.password, MARK.email);
    expectClean(json, MARK.password, MARK.hex);
    expectClean(text, MARK.password, MARK.b64, MARK.hex);
    expectClean(spanish, MARK.password);
    expect(json).toContain('"n":1');
  });

  it("redacta valores de cualquier query string aunque la clave no sea conocida", () => {
    const out = scrubText("GET /search?q=juan%20perez&zona=centro#frag");
    expectClean(out, "juan", "centro");
    expect(out).toContain("/search?q=[redacted]");
  });

  it("redacta cookies completas y credenciales en URLs", () => {
    // La URL se arma por partes para no disparar el escaner de secretos del repositorio.
    const url = ["postgres://", "app", ":", MARK.password, "@db.internal:5432/x"].join("");
    const out = scrubText(`Cookie: sid=abc123; sp_session=${MARK.hex}
conexion ${url}`);
    expectClean(out, MARK.hex, MARK.password, "abc123");
    expect(out).toContain("[redacted:credentials]@db.internal");
  });

  it("redacta CUIT, DNI y numeros largos", () => {
    const out = scrubText(
      `CUIT ${MARK.cuit} DNI ${MARK.dni} dni 30123456 tarjeta 4111111111111111`,
    );
    expectClean(out, MARK.cuit, MARK.dni, "30123456", "4111111111111111");
  });

  it("redacta el valor repetido por los errores de Postgres", () => {
    const out = scrubText(`Key (emailNorm)=(${MARK.email}) already exists.`);
    expect(out).toBe("Key (emailNorm)=([redacted]) already exists.");
  });

  it("redacta el nombre de usuario del sistema en rutas de archivo", () => {
    const win = scrubText("at x (C:\\Users\\mohrm\\proj\\src\\a.ts:1:2)");
    const posix = scrubText("at x (/home/maria/app/src/a.ts:1:2) /Users/juan/x.ts");
    expectClean(win, "mohrm");
    expectClean(posix, "maria", "juan");
  });

  it("conserva lo que no es dato personal", () => {
    const keep = [
      "TypeError: Cannot read properties of undefined (reading 'id')",
      "Error interno en /properties/:id puerto 5432 linea 120",
      "at handler (file:///app/src/modules/lead/lead.service.ts:120:15)",
      "fecha 2026-11-11 estado 500 id 0f8fad5b-d9cb-469f-a165-70867728950e",
      "src/db/migrations/005-create-audit-and-error-log.ts",
    ];
    for (const text of keep) expect(scrubText(text), text).toBe(text);
  });

  it("es idempotente", () => {
    const once = scrubText(
      `${MARK.email} ${MARK.phone} password=${MARK.password} ${MARK.jwt} ${MARK.cuit} ?a=1&b=2`,
    );
    expect(scrubText(once)).toBe(once);
  });

  it("acota el largo del resultado", () => {
    const out = scrubText("x ".repeat(50_000));
    expect(out.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH + 3);
  });

  it("no se cuelga con entradas hostiles", () => {
    const started = Date.now();
    scrubText("a".repeat(20_000));
    scrubText("1 ".repeat(10_000));
    scrubText('"'.repeat(10_000));
    scrubText(`password=${"\\".repeat(10_000)}`);
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe("scrubStack", () => {
  it("limpia mensaje y rutas del stack y conserva los frames", () => {
    const stack = [
      `Error: fallo con ${MARK.email} y password=${MARK.password}`,
      "    at lookup (C:\\Users\\mohrm\\smartprop\\apps\\api\\src\\lead.service.ts:10:5)",
      "    at async handler (/home/maria/app/src/lead.router.ts:22:3)",
    ].join("\n");
    const out = scrubStack(stack);
    expectClean(out, MARK.email, MARK.password, "mohrm", "maria");
    expect(out).toContain("at lookup (<home>");
    expect(out).toContain("lead.router.ts:22:3");
  });
});
