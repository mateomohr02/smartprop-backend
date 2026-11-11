import base from "@smartprop/config/eslint";

/**
 * D20 ampliada: las funciones SECURITY DEFINER de busqueda previa al tenant (`src/db/lookups`) solo las
 * usa el modulo `auth` y `validateSiteSignature`. Cualquier otro import es un error de lint.
 */
const LOOKUP_IMPORT_MESSAGE =
  "src/db/lookups solo puede importarse desde modules/auth/** y shared/middlewares/validateSiteSignature* (D20 ampliada)";

export default [
  ...base,
  {
    files: ["src/**/*.ts"],
    ignores: [
      "src/modules/auth/**",
      "src/shared/middlewares/validateSiteSignature*",
      "src/db/lookups/**",
      // Las pruebas pueden importarlas para verificarlas.
      "src/**/*.test.ts",
    ],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [{ group: ["**/lookups", "**/lookups/**"], message: LOOKUP_IMPORT_MESSAGE }] },
      ],
    },
  },
];
