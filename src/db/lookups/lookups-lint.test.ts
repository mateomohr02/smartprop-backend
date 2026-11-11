import { fileURLToPath } from "node:url";
import { ESLint } from "eslint";
import { describe, expect, it } from "vitest";

const API_ROOT = fileURLToPath(new URL("../../../", import.meta.url));

async function lint(relativePath: string, code: string): Promise<string[]> {
  const eslint = new ESLint({ cwd: API_ROOT });
  const [result] = await eslint.lintText(code, { filePath: `${API_ROOT}${relativePath}` });
  return (result?.messages ?? [])
    .filter((message) => message.ruleId === "no-restricted-imports")
    .map((message) => message.message);
}

const IMPORT_FROM_MODULE = `import { createLookups } from "../../db/lookups/index.js";\nvoid createLookups;\n`;

describe("regla de lint: las funciones de busqueda previa al tenant (D20 ampliada)", () => {
  it.each([
    "src/modules/leads/leads.service.ts",
    "src/modules/properties/services/list.service.ts",
    "src/shared/middlewares/errorHandler.ts",
    "src/app.ts",
  ])("%s no puede importar src/db/lookups", async (path) => {
    const messages = await lint(path, IMPORT_FROM_MODULE);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("modules/auth");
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

  it.each([
    "src/modules/auth/services/login.service.ts",
    "src/modules/auth/auth.router.ts",
    "src/shared/middlewares/validateSiteSignature.ts",
    "src/shared/middlewares/validateSiteSignature.test.ts",
  ])("%s si puede importarlo", async (path) => {
    expect(await lint(path, IMPORT_FROM_MODULE)).toEqual([]);
  });

  it("un import comun no dispara la regla", async () => {
    expect(
      await lint("src/modules/leads/x.ts", `import { Op } from "sequelize";\nvoid Op;\n`),
    ).toEqual([]);
  });
});
