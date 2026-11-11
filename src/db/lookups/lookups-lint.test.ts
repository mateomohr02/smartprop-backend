import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it, vi } from "vitest";

const API_ROOT = fileURLToPath(new URL("../../../", import.meta.url));
const SRC_ROOT = join(API_ROOT, "src");

const RULES = ["no-restricted-imports", "no-restricted-syntax"];

async function lint(relativePath: string, code: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: API_ROOT });
  const [result] = await eslint.lintText(code, { filePath: `${API_ROOT}${relativePath}` });
  return (result?.messages ?? [])
    .filter((message) => message.ruleId !== null && RULES.includes(message.ruleId))
    .map((message) => message.message);
}

const FORMS: Record<string, string> = {
  "import estatico": `import { createLookups } from "../../db/lookups/index.js";\nvoid createLookups;\n`,
  "import dinamico": `async function f() { return import("../../db/lookups/index.js"); }\nvoid f;\n`,
  require: `const mod = require("../../db/lookups/index.js");\nvoid mod;\n`,
  "re-export": `export { createLookups } from "../../db/lookups/index.js";\n`,
  "export *": `export * from "../../db/lookups/index.js";\n`,
};

// La primera carga de ESLint puede tardar varios segundos cuando turbo corre todo en paralelo.
vi.setConfig({ testTimeout: 30_000 });

describe("regla de lint: las funciones de busqueda previa al tenant (D20 ampliada)", () => {
  describe.each(Object.entries(FORMS))("%s", (_name, code) => {
    it.each([
      "src/modules/leads/leads.service.ts",
      "src/modules/properties/services/list.service.ts",
      "src/shared/middlewares/errorHandler.ts",
      "src/db/models/user.model.ts",
      "src/shared/tenancy/middleware.ts",
      "src/app.ts",
    ])("%s no puede usar src/db/lookups", async (path) => {
      const messages = await lint(path, code);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("modules/auth");
    });

    it.each([
      "src/modules/auth/services/login.service.ts",
      "src/modules/auth/auth.router.ts",
      "src/shared/middlewares/validateSiteSignature.ts",
      "src/shared/middlewares/validateSiteSignature.test.ts",
      "src/db/lookups/index.ts",
    ])("%s si puede", async (path) => {
      expect(await lint(path, code)).toEqual([]);
    });
  });

  it("tampoco con otras formas de ruta", async () => {
    for (const source of ["../db/lookups", "../../db/lookups/index", "@/db/lookups/index.js"]) {
      const messages = await lint(
        "src/modules/leads/x.ts",
        `import { createLookups } from "${source}";\nvoid createLookups;\n`,
      );
      expect(messages, source).toHaveLength(1);
    }
  });

  it("un import comun no dispara la regla", async () => {
    expect(
      await lint("src/modules/leads/x.ts", `import { Op } from "sequelize";\nvoid Op;\n`),
    ).toEqual([]);
  });
});

describe("regla de lint (L5): sin SQL crudo fuera de la capa de datos", () => {
  const RAW = `export async function f(sequelize: { query(sql: string): Promise<unknown> }) { return sequelize.query("SELECT 1"); }\n`;

  it.each([
    "src/modules/leads/leads.service.ts",
    "src/modules/auth/services/login.service.ts",
    "src/shared/middlewares/validateSiteSignature.ts",
    "src/app.ts",
  ])("%s no puede llamar a .query(...)", async (path) => {
    const messages = await lint(path, RAW);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("SQL crudo");
  });

  it.each([
    "src/db/lookups/index.ts",
    "src/db/models/index.ts",
    "src/shared/tenancy/with-context.ts",
    "src/modules/leads/leads.service.test.ts",
  ])("%s si puede", async (path) => {
    expect(await lint(path, RAW)).toEqual([]);
  });

  it("req.query (propiedad, no llamada) no dispara la regla", async () => {
    expect(
      await lint(
        "src/modules/leads/x.ts",
        `export const page = (req: { query: { page?: string } }) => req.query.page;\n`,
      ),
    ).toEqual([]);
  });
});

describe("las funciones de busqueda no se nombran fuera de su lugar", () => {
  const ALLOWED = [
    /^src\/modules\/auth\//,
    /^src\/shared\/middlewares\/validateSiteSignature/,
    /^src\/db\/lookups\//,
    // Las migraciones definen las funciones.
    /^src\/db\/migrations\//,
  ];

  function sourceFiles(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) return sourceFiles(full);
      return /\.ts$/.test(entry.name) && !/\.test\.ts$/.test(entry.name) ? [full] : [];
    });
  }

  it("auth_lookup_* y site_lookup_* solo aparecen en modules/auth, validateSiteSignature, db/lookups y migraciones", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(SRC_ROOT)) {
      const path = relative(API_ROOT, file).split(sep).join("/");
      if (ALLOWED.some((pattern) => pattern.test(path))) continue;
      if (/auth_lookup_|site_lookup_/.test(readFileSync(file, "utf8"))) offenders.push(path);
    }
    expect(offenders).toEqual([]);
  });

  it("el escaneo encuentra las funciones donde si deben estar (no es un test vacio)", () => {
    const owner = readFileSync(join(SRC_ROOT, "db/lookups/index.ts"), "utf8");
    expect(owner).toMatch(/auth_lookup_user_by_email/);
    expect(owner).toMatch(/site_lookup_key/);
    expect(sourceFiles(SRC_ROOT).length).toBeGreaterThan(10);
  });
});
