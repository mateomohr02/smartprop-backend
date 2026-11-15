import { ROLE_EXPR } from "../rls.js";
import type { Migration } from "../sql.js";

/**
 * Escritura de `TenantFeature` por el superadmin (M9-02; D1.1, D11, D20). M8 (migracion 026) crea `TenantFeature`
 * con el rol `app` solo de lectura y deja la escritura "para M9, con su propia migracion": esta.
 *
 * - El superadmin reemplaza la lista de add-ons y features a medida de un tenant (`PUT /admin/tenants/:id/features`):
 *   `INSERT`, `UPDATE` y `DELETE` de esas filas (configuracion del tenant, sin datos personales). Un contexto de
 *   tenant sigue sin poder escribirla: las politicas nuevas exigen `app.role = 'superadmin'`.
 * - La tabla la crea M8 (26). Las ramas de M8 y M9 se integran en orden distinto al de sus numeros, asi que la
 *   migracion no falla si `TenantFeature` todavia no existe en esta base: no hace nada. Integrada M8 en la rama
 *   principal, todas las bases la tienen antes que esta (orden por numero) y las politicas se crean.
 */
export const migration: Migration = {
  name: "033-admin-features-policies",
  async up(run) {
    await run(`
      DO $do$
      BEGIN
        IF to_regclass('public."TenantFeature"') IS NOT NULL THEN
          GRANT INSERT, UPDATE, DELETE ON "TenantFeature" TO app;
          CREATE POLICY superadmin_insert ON "TenantFeature" FOR INSERT
            WITH CHECK (${ROLE_EXPR} = 'superadmin');
          CREATE POLICY superadmin_update ON "TenantFeature" FOR UPDATE
            USING (${ROLE_EXPR} = 'superadmin') WITH CHECK (${ROLE_EXPR} = 'superadmin');
          CREATE POLICY superadmin_delete ON "TenantFeature" FOR DELETE
            USING (${ROLE_EXPR} = 'superadmin');
        END IF;
      END
      $do$;
    `);
  },

  async down(run) {
    await run(`
      DO $do$
      BEGIN
        IF to_regclass('public."TenantFeature"') IS NOT NULL THEN
          DROP POLICY IF EXISTS superadmin_delete ON "TenantFeature";
          DROP POLICY IF EXISTS superadmin_update ON "TenantFeature";
          DROP POLICY IF EXISTS superadmin_insert ON "TenantFeature";
          REVOKE INSERT, UPDATE, DELETE ON "TenantFeature" FROM app;
        END IF;
      END
      $do$;
    `);
  },
};
