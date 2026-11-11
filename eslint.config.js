import base from "@smartprop/config/eslint";

/**
 * D20 ampliada: las funciones SECURITY DEFINER de busqueda previa al tenant (`src/db/lookups`) solo las
 * usa el modulo `auth` y `validateSiteSignature`. Cualquier otro import (estatico, dinamico, require o
 * re-export) es un error de lint.
 *
 * L5: tampoco se hace SQL crudo (`.query(...)`) fuera de `src/db/**` y `src/shared/tenancy/**`: una
 * consulta cruda no pasa por el guard del ORM ni usa la transaccion del contexto. Las consultas van por
 * modelos o por helpers de `src/db`.
 */
const LOOKUP_IMPORT_MESSAGE =
  "src/db/lookups solo puede importarse desde modules/auth/** y shared/middlewares/validateSiteSignature* (D20 ampliada)";

const LOOKUP_SYNTAX = [
  {
    selector: "ImportExpression[source.value=/lookups/]",
    message: LOOKUP_IMPORT_MESSAGE,
  },
  {
    selector: "CallExpression[callee.name='require'][arguments.0.value=/lookups/]",
    message: LOOKUP_IMPORT_MESSAGE,
  },
];

const RAW_QUERY_SYNTAX = {
  selector: "CallExpression[callee.property.name='query']",
  message:
    "SQL crudo (.query) solo en src/db/** y src/shared/tenancy/**: use los modelos o un helper de src/db (guard y transaccion del contexto)",
};

const LOOKUP_OWNERS = ["src/modules/auth/**", "src/shared/middlewares/validateSiteSignature*"];
const DB_PATHS = ["src/db/**", "src/shared/tenancy/**"];
// Las pruebas pueden importarlas y consultar para verificar.
const TESTS = ["src/**/*.test.ts"];

export default [
  ...base,
  {
    files: ["src/**/*.ts"],
    ignores: [...LOOKUP_OWNERS, "src/db/lookups/**", ...TESTS],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ group: ["**/lookups", "**/lookups/**"], message: LOOKUP_IMPORT_MESSAGE }] },
      ],
    },
  },
  {
    // Fuera de auth y de la capa de datos: ni lookups ni SQL crudo.
    files: ["src/**/*.ts"],
    ignores: [...LOOKUP_OWNERS, ...DB_PATHS, ...TESTS],
    rules: { "no-restricted-syntax": ["error", ...LOOKUP_SYNTAX, RAW_QUERY_SYNTAX] },
  },
  {
    // Capa de datos: puede consultar, pero no importar lookups.
    files: DB_PATHS.map((path) => `${path.replace("/**", "")}/**/*.ts`),
    ignores: ["src/db/lookups/**", ...TESTS],
    rules: { "no-restricted-syntax": ["error", ...LOOKUP_SYNTAX] },
  },
  {
    // Dueños de lookups: pueden importarlas, pero sin SQL crudo.
    files: LOOKUP_OWNERS.map(
      (path) => `${path}${path.endsWith("*") && !path.endsWith("**") ? ".ts" : ""}`,
    ),
    ignores: TESTS,
    rules: { "no-restricted-syntax": ["error", RAW_QUERY_SYNTAX] },
  },
];
