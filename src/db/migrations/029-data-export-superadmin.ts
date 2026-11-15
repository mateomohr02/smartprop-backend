import { AUDIT_TENANT_EXPR, ROLE_EXPR } from "../rls.js";
import type { Migration } from "../sql.js";

/**
 * El superadmin solicita la exportacion de un tenant (M8-04, D24; ampliacion acotada de D20).
 *
 * El superadmin nunca fija `app.tenant_id`: para actuar sobre un tenant usa `app.audit_tenant_id` (solo habilita INSERT).
 * Esta migracion lo extiende a DOS inserciones, ninguna con lectura ni modificacion de datos del tenant:
 *  - `DataExport`: el pedido (metadatos tecnicos), con `tenantId = app.audit_tenant_id`.
 *  - `OutboxJob`: el job `export` que lo procesa, SOLO del tipo `export`, con `tenantId = app.audit_tenant_id`.
 * Sin `app.audit_tenant_id` (o con otro tenant) la base rechaza el INSERT. El job lo ejecuta el worker en el contexto del
 * tenant (RLS) y el contenido del archivo solo sale por la descarga firmada: el superadmin no lo lee por API ni por SQL.
 * Datos personales (Contact, Lead...) siguen sin ninguna politica de superadmin (SEC-11).
 */

export const migration: Migration = {
  name: "029-data-export-superadmin",
  async up(run) {
    await run(`
      CREATE POLICY superadmin_audit_insert ON "DataExport" FOR INSERT
        WITH CHECK (${ROLE_EXPR} = 'superadmin' AND "tenantId" = ${AUDIT_TENANT_EXPR});
      CREATE POLICY superadmin_export_insert ON "OutboxJob" FOR INSERT
        WITH CHECK (
          ${ROLE_EXPR} = 'superadmin' AND "type" = 'export' AND "tenantId" = ${AUDIT_TENANT_EXPR}
        );
    `);
  },
  async down(run) {
    await run(`
      DROP POLICY IF EXISTS superadmin_export_insert ON "OutboxJob";
      DROP POLICY IF EXISTS superadmin_audit_insert ON "DataExport";
    `);
  },
};
