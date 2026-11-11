import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { computeBackoffMs } from "./backoff.js";
import { enqueue, OutboxEnqueueError } from "./enqueue.js";
import { HandlerRegistry } from "./handlers.js";
import { IdempotencyKeySchema, OutboxPayloadSchema } from "./payload.js";
import { sanitizeError } from "./sanitize-error.js";

const ID = "6f1c1f0e-3b0c-4a53-9d37-0a8f6d3b1c11";

describe("computeBackoffMs", () => {
  const base = { baseMs: 1_000, maxMs: 60_000 };

  it("crece exponencialmente (sin jitter aleatorio: minimo y maximo del rango)", () => {
    const low = (n: number) => computeBackoffMs(n, { ...base, jitter: () => 0 });
    const high = (n: number) => computeBackoffMs(n, { ...base, jitter: () => 0.999999 });
    expect([1, 2, 3, 4].map(low)).toEqual([500, 1_000, 2_000, 4_000]);
    expect(high(1)).toBe(999);
    expect(high(3)).toBe(3_999);
  });

  it("respeta el tope", () => {
    expect(computeBackoffMs(20, { ...base, jitter: () => 0 })).toBe(30_000);
    expect(computeBackoffMs(1_000, { ...base, jitter: () => 0.999999 })).toBeLessThan(60_000);
  });

  it("el jitter por defecto queda dentro del rango", () => {
    for (let i = 0; i < 50; i += 1) {
      const value = computeBackoffMs(3, base);
      expect(value).toBeGreaterThanOrEqual(2_000);
      expect(value).toBeLessThan(4_000);
    }
  });

  it("rechaza parametros invalidos", () => {
    expect(() => computeBackoffMs(0, base)).toThrow(RangeError);
    expect(() => computeBackoffMs(1.5, base)).toThrow(RangeError);
    expect(() => computeBackoffMs(1, { baseMs: 0, maxMs: 10 })).toThrow(RangeError);
    expect(() => computeBackoffMs(1, { baseMs: 10, maxMs: 5 })).toThrow(RangeError);
  });
});

describe("OutboxPayloadSchema (solo IDs, sin PII)", () => {
  const ok = (payload: Record<string, unknown>) => OutboxPayloadSchema.safeParse(payload).success;

  it("acepta IDs, listas de IDs y etiquetas tecnicas", () => {
    expect(ok({})).toBe(true);
    expect(ok({ leadId: ID, template: "lead_new" })).toBe(true);
    expect(ok({ propertyIds: [ID, ID], event: "listing.published" })).toBe(true);
  });

  it.each([
    ["email", { email: "ana@example.com" }],
    ["contactEmail", { contactEmail: "ana@example.com" }],
    ["phone", { phone: "+54 351 555 0101" }],
    ["telefono", { telefono: "3515550101" }],
    ["name", { name: "Ana Perez" }],
    ["fullName", { fullName: "Ana Perez" }],
    ["body", { body: "Hola, quiero ver la casa" }],
    ["message", { message: "Hola" }],
    ["address", { address: "Calle Falsa 123" }],
    ["password", { password: "x" }],
    ["resetToken", { resetToken: "abc" }],
    ["subject", { subject: "Consulta" }],
  ])("rechaza la clave %s aunque su valor parezca inocuo", (_key, payload) => {
    expect(ok(payload)).toBe(false);
  });

  it.each(["tenantId", "tenantIds"])(
    "prohibe %s en el payload aunque tenga forma de ID: el tenant sale del contexto",
    (key) => {
      const value = key === "tenantId" ? ID : [ID];
      expect(ok({ [key]: value })).toBe(false);
      expect(ok({ leadId: ID, [key]: value })).toBe(false);
      const parsed = OutboxPayloadSchema.safeParse({ [key]: value });
      expect(parsed.success ? "" : parsed.error.issues[0]?.message).toMatch(/contexto/);
    },
  );

  it.each([
    "TenantId",
    "TENANTID",
    "tenant_id",
    "tenant",
    "tenants",
    "targetTenantId",
    "ownerTenantIds",
    "otherTENANTId",
    "tenantSlug",
  ])("rechaza cualquier clave que contenga `tenant` (insensible a mayusculas): %s", (key) => {
    expect(ok({ [key]: ID })).toBe(false);
    expect(ok({ [key]: [ID] })).toBe(false);
    expect(ok({ leadId: ID, [key]: ID })).toBe(false);
    const parsed = OutboxPayloadSchema.safeParse({ [key]: ID });
    expect(parsed.success ? "" : parsed.error.issues[0]?.message).toMatch(/contexto/);
  });

  it("rechaza claves fuera de la lista blanca y valores con forma incorrecta", () => {
    expect(ok({ foo: "bar" })).toBe(false);
    expect(ok({ leadId: "no-es-uuid" })).toBe(false);
    expect(ok({ leadId: "ana@example.com" })).toBe(false);
    expect(ok({ propertyIds: "x" })).toBe(false);
    expect(ok({ propertyIds: Array.from({ length: 101 }, () => ID) })).toBe(false);
    expect(ok({ template: "Hola Ana, tu consulta llego" })).toBe(false);
    expect(ok({ leadId: { nested: ID } })).toBe(false);
  });

  it("limita la cantidad de claves", () => {
    const many = Object.fromEntries(Array.from({ length: 21 }, (_, i) => [`item${i}Id`, ID]));
    expect(ok(many)).toBe(false);
  });

  it("el mensaje de error nombra la clave y nunca el valor", () => {
    const result = OutboxPayloadSchema.safeParse({ email: "secreto@example.com" });
    expect(result.success).toBe(false);
    expect(JSON.stringify(result.error?.issues)).not.toContain("secreto@example.com");
  });

  it("la clave de idempotencia no admite espacios ni arrobas", () => {
    expect(IdempotencyKeySchema.safeParse(`lead:${ID}:notify-tenant`).success).toBe(true);
    expect(IdempotencyKeySchema.safeParse("ana@example.com").success).toBe(false);
    expect(IdempotencyKeySchema.safeParse("con espacio").success).toBe(false);
    expect(IdempotencyKeySchema.safeParse("").success).toBe(false);
  });
});

describe("enqueue sin base", () => {
  it("falla si no hay contexto de transaccion", async () => {
    await expect(enqueue({ type: "revalidate", idempotencyKey: "k", payload: {} })).rejects.toThrow(
      /contexto/,
    );
  });
});

describe("OutboxEnqueueError", () => {
  it("es un error con nombre propio", () => {
    expect(new OutboxEnqueueError("x").name).toBe("OutboxEnqueueError");
  });
});

describe("sanitizeError", () => {
  it("no deja emails, telefonos, URLs ni cadenas opacas", () => {
    const text = sanitizeError(
      new Error(
        "fallo al enviar a ana.perez@example.com (+54 9 351 555-0101) via https://api.resend.com/emails?key=abc con AbCdEfGhIjKlMnOpQrStUvWxYz012345",
      ),
    );
    expect(text).not.toMatch(/ana\.perez|@example|555|resend\.com|AbCdEfGhIjKl/);
    expect(text).toContain("[redacted:email]");
    expect(text.startsWith("Error: ")).toBe(true);
  });

  it("incluye el codigo y trunca", () => {
    const error = Object.assign(new Error("x".repeat(1_000)), { code: "ECONNREFUSED" });
    const text = sanitizeError(error);
    expect(text.startsWith("Error [ECONNREFUSED]:")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(300);
  });

  it("tolera valores que no son Error", () => {
    expect(sanitizeError("ana@example.com")).toBe("NonError");
    expect(sanitizeError(null)).toBe("NonError");
  });

  // Se arman por partes para no disparar el escaner de secretos del repositorio.
  const join = (...p: string[]): string => p.join("");

  it.each([
    [
      "URL con credenciales",
      join("postgres://", "app", ":", "s3cret", "@localhost:5432/x"),
      "s3cret",
    ],
    ["clave con arroba", join("postgres://", "app", ":", "p@ss", "@host/x"), "p@ss"],
    ["clave de proveedor", join("sk_", "live_", "abcDEF1234567890abcdefGH"), "abcDEF"],
    [
      "token de Mercado Pago",
      join("APP_", "USR-", "1234567890123456-111111-abcdef0123456789abcdef0123456789-98765432"),
      "98765432",
    ],
    ["email codificado", "juan%40x.com", "juan"],
    ["contrasena en prosa", "password is hunter2", "hunter2"],
    ["uuid invalido de Postgres", 'invalid input syntax for type uuid: "juan.perez"', "juan.perez"],
  ])("lastError no conserva: %s", (_label, secret, leak) => {
    const text = sanitizeError(new Error(`fallo ${secret} al procesar`));
    expect(text).not.toContain(leak);
  });

  it("solo conserva name y code sanitizados", () => {
    const error = Object.assign(new Error("x"), {
      name: "Mal Nombre <ana@example.com>",
      code: "E 123\n; DROP",
    });
    const text = sanitizeError(error);
    expect(text).not.toMatch(/[<>@;\s]\w*@|DROP |\n/);
    expect(text.startsWith("MalNombreanaexample.com [E123DROP]")).toBe(true);
  });

  it("una entrada de 1 MB sin espacios no congela y respeta el tope", () => {
    for (const filler of ["a", "a-", "%", "1", "?"]) {
      const error = new Error(filler.repeat(1_000_000 / filler.length));
      sanitizeError(error); // calentamiento
      const started = performance.now();
      const text = sanitizeError(error);
      expect(performance.now() - started).toBeLessThan(50);
      expect(text.length).toBeLessThanOrEqual(300);
    }
  });
});

describe("sanitizeError · errores de base de datos (MEDIO-2)", () => {
  const pgError = (message: string, code: string, extra: Record<string, unknown> = {}): Error =>
    Object.assign(new Error(message), { name: "error", code, ...extra });

  it.each([
    ['malformed array literal: "{Juan}"', "22P02", "Juan"],
    ['time zone "Juan/Perez" not recognized', "22023", "Juan"],
    ['invalid hexadecimal digit: "J"', "22P02", '"J"'],
    ['duplicate key value violates unique constraint "x"', "23505", "duplicate key"],
  ])("un error SQLSTATE 22/23 no guarda el mensaje: %s", (message, code, leak) => {
    const text = sanitizeError(pgError(message, code, { table: "Lead", column: "email" }));
    expect(text).not.toContain(leak);
    expect(text).not.toContain(message);
    expect(text).toContain(`SQLSTATE ${code}`);
    expect(text).toContain("table=Lead");
    expect(text).toContain("column=email");
  });

  it("un SequelizeDatabaseError guarda solo SQLSTATE, constraint, tabla y columna", () => {
    const error = Object.assign(new Error('invalid input syntax for type uuid: "juan.perez"'), {
      name: "SequelizeUniqueConstraintError",
      parent: {
        code: "23505",
        constraint: "User_emailNorm_key",
        table: "User",
        column: "emailNorm",
        detail: "Key (emailNorm)=(juan.perez@example.com) already exists.",
      },
    });
    const text = sanitizeError(error);
    expect(text).toBe(
      "SequelizeUniqueConstraintError: database error SQLSTATE 23505 constraint=User_emailNorm_key table=User column=emailNorm",
    );
  });

  it("un Sequelize*Error sin SQLSTATE tampoco guarda el mensaje", () => {
    const error = Object.assign(new Error("Validation error: ana@example.com ya existe"), {
      name: "SequelizeValidationError",
    });
    const text = sanitizeError(error);
    expect(text).toBe("SequelizeValidationError: database error");
    expect(text).not.toContain("ana");
  });

  it("identificadores con forma sospechosa no se guardan", () => {
    const text = sanitizeError(pgError("x", "22P02", { table: "Lead; DROP", column: "a b" }));
    expect(text).not.toMatch(/DROP|a b/);
  });

  it("un error de otra clase SQLSTATE o sin SQLSTATE conserva el flujo normal (mensaje depurado)", () => {
    const connection = pgError("connect ECONNREFUSED", "08006");
    expect(sanitizeError(connection)).toContain("connect ECONNREFUSED");
    expect(sanitizeError(new Error("fallo comun"))).toBe("Error: fallo comun");
  });
});

describe("sanitizeError · JSON.parse y secretos con espacios", () => {
  it("lastError no repite el dato de un JSON.parse fallido", () => {
    for (const data of ["Juan Perez", "Calle Falsa 123"]) {
      let message = "";
      try {
        JSON.parse(data);
      } catch (error) {
        message = (error as Error).message;
      }
      const text = sanitizeError(new SyntaxError(message));
      expect(text).not.toMatch(/Juan|Perez|Calle|Falsa/);
    }
  });

  it("password=a b c no deja `b c`", () => {
    expect(sanitizeError(new Error("falla password=a b c"))).not.toContain("b c");
  });
});

describe("HandlerRegistry", () => {
  it("registra un handler por tipo y no admite duplicados", () => {
    const registry = new HandlerRegistry();
    const handler = async () => undefined;
    registry.register("email", handler);
    expect(registry.get("email")).toBe(handler);
    expect(registry.has("revalidate")).toBe(false);
    expect(() => registry.register("email", handler)).toThrow(/Ya hay un handler/);
  });
});

describe("el worker y el outbox no leen la hora del sistema", () => {
  const SRC = fileURLToPath(new URL("../..", import.meta.url));
  const FORBIDDEN = /\bnew Date\(\s*\)|\bDate\.now\(|\bperformance\.now\(/;

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir).flatMap((entry) => {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) return sourceFiles(full);
      return full.endsWith(".ts") && !full.endsWith(".test.ts") ? [full] : [];
    });
  }

  it.each(["worker", "shared/outbox"])("src/%s usa solo el Clock inyectado", (folder) => {
    const files = sourceFiles(join(SRC, folder));
    expect(files.length).toBeGreaterThan(0);
    for (const file of files) {
      const code = readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => !line.trim().startsWith("//") && !line.trim().startsWith("*"))
        .join("\n");
      expect(FORBIDDEN.test(code), `${file} lee la hora del sistema`).toBe(false);
    }
  });
});
