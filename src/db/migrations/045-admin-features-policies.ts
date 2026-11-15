import { ROLE_EXPR, tenantIsolationCondition } from "../rls.js";
import type { Migration } from "../sql.js";

/**
 * Escritura de `TenantFeature` y lectura de planes por el superadmin (M9-02; D1.1, D11, D20). M8 (migracion 026) crea
 * `Plan`, `Subscription` y `TenantFeature` con el rol `app` solo de lectura sobre `TenantFeature` y deja la escritura
 * "para M9, con su propia migracion": esta.
 *
 * - Exige las tres tablas de M8: si falta alguna FALLA con un mensaje claro (las migraciones 026-029 de M8 corren antes por
 *   su numero; una base sin ellas esta mal migrada y el backoffice de planes no puede funcionar).
 * - Lectura del superadmin (solo SELECT): `Plan` es un catalogo global sin RLS (SELECT para `app`); `Subscription` y
 *   `TenantFeature` ya traen `superadmin_read` en la 026. Si alguna base la perdiera, se recrea aca.
 * - Escritura: `INSERT`, `UPDATE` y `DELETE` de `TenantFeature` solo con `app.role = 'superadmin'` (configuracion del tenant,
 *   sin datos personales). La politica `tenant_isolation` de la 026 (todos los comandos) pasa a `tenant_isolation_select`: un
 *   contexto de tenant sigue sin poder escribirla. El adaptador SQL ademas no pisa filas
 *   `source = 'plan'`.
 */
export const migration: Migration = {
  name: "045-admin-features-policies",
  async up(run) {
    await run(`
      DO $do$
      DECLARE
        missing text;
        t text;
      BEGIN
        SELECT string_agg(name, ', ') INTO missing
        FROM unnest(ARRAY['Plan', 'Subscription', 'TenantFeature']) AS name
        WHERE to_regclass(format('public.%I', name)) IS NULL;
        IF missing IS NOT NULL THEN
          RAISE EXCEPTION '045-admin-features-policies: faltan las tablas de planes de M8 (%): aplique las migraciones 026-029 antes', missing;
        END IF;

        FOREACH t IN ARRAY ARRAY['Subscription', 'TenantFeature'] LOOP
          IF NOT EXISTS (
            SELECT 1 FROM pg_policies
            WHERE schemaname = 'public' AND tablename = t AND policyname = 'superadmin_read'
          ) THEN
            EXECUTE format($f$CREATE POLICY superadmin_read ON %I FOR SELECT USING (${ROLE_EXPR} = 'superadmin')$f$, t);
          END IF;
        END LOOP;

        GRANT INSERT, UPDATE, DELETE ON "TenantFeature" TO app;
        -- La 026 dejo tenant_isolation para TODOS los comandos: con el privilegio nuevo un contexto de tenant podria
        -- escribir (activarse features). Se acota a SELECT; la escritura queda solo para el superadmin.
        DROP POLICY IF EXISTS tenant_isolation ON "TenantFeature";
        CREATE POLICY tenant_isolation_select ON "TenantFeature" FOR SELECT
          USING (${tenantIsolationCondition()});
        CREATE POLICY superadmin_insert ON "TenantFeature" FOR INSERT
          WITH CHECK (${ROLE_EXPR} = 'superadmin');
        CREATE POLICY superadmin_update ON "TenantFeature" FOR UPDATE
          USING (${ROLE_EXPR} = 'superadmin') WITH CHECK (${ROLE_EXPR} = 'superadmin');
        CREATE POLICY superadmin_delete ON "TenantFeature" FOR DELETE
          USING (${ROLE_EXPR} = 'superadmin');
      END
      $do$;
    `);
  },

  async down(run) {
    await run(`
      DROP POLICY IF EXISTS tenant_isolation_select ON "TenantFeature";
      CREATE POLICY tenant_isolation ON "TenantFeature"
        USING (${tenantIsolationCondition()}) WITH CHECK (${tenantIsolationCondition()});
      DROP POLICY IF EXISTS superadmin_delete ON "TenantFeature";
      DROP POLICY IF EXISTS superadmin_update ON "TenantFeature";
      DROP POLICY IF EXISTS superadmin_insert ON "TenantFeature";
      REVOKE INSERT, UPDATE, DELETE ON "TenantFeature" FROM app;
    `);
  },
};
