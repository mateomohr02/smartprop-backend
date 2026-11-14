import { ACTIVITY_BODY_MAX, LEAD_ACTIVITY_TYPES, VISIT_STATUSES } from "@smartprop/shared";
import { tenantIsolationPolicy } from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * CRM, segunda parte (M5-02; D6, docs/modelo-datos.md E04): `LeadActivity` (linea de tiempo del lead) y
 * `Visit` (agenda simple). Depende de `Lead` (migracion 018).
 *
 * Aislamiento (smartprop-aislamiento): tablas de tenant con `tenantId NOT NULL`, indices que empiezan por
 * `tenantId`, RLS `ENABLE` + `FORCE` con `tenantIsolationPolicy()` en esta misma migracion y FK COMPUESTAS
 * `(parentId, tenantId)`. SIN politica ni grant para `superadmin` ni `system`, nunca (D20, SEC-11).
 *
 * Privilegios del rol `app`:
 * - `LeadActivity`: SELECT, INSERT. Es APPEND-ONLY (todo cambio queda registrado: quien y cuando, D6). La
 *   anonimizacion del cuerpo a los 24 meses (RN-08) sumara su propia escritura en el hito de retencion.
 * - `Visit`: SELECT, INSERT, UPDATE (completar, cancelar o reprogramar).
 *
 * `LeadActivity.userId` es nulo cuando el autor es el visitante o el sistema; `ON DELETE SET NULL (userId)`
 * conserva la linea de tiempo si el usuario se elimina. `LeadActivity.data` es tecnico y NUNCA lleva datos
 * personales (ids, estados y etiquetas): la forma por tipo la valida el servicio con el schema de shared.
 */

const TENANT_TABLES = ["LeadActivity", "Visit"] as const;

const GRANTS: Record<(typeof TENANT_TABLES)[number], string> = {
  LeadActivity: "SELECT, INSERT",
  Visit: "SELECT, INSERT, UPDATE",
};

export const migration: Migration = {
  name: "019-crm-activities-visits",
  async up(run) {
    await run(`
      CREATE TABLE "LeadActivity" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "leadId" uuid NOT NULL,
        "type" text NOT NULL,
        "body" text,
        "data" jsonb,
        "userId" uuid,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "LeadActivity_id_tenantId_key" UNIQUE ("id", "tenantId"),
        CONSTRAINT "LeadActivity_lead_fkey" FOREIGN KEY ("leadId", "tenantId")
          REFERENCES "Lead" ("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "LeadActivity_user_fkey" FOREIGN KEY ("userId", "tenantId")
          REFERENCES "User" ("id", "tenantId") ON DELETE SET NULL ("userId"),
        CONSTRAINT "LeadActivity_type_check" CHECK ("type" IN (${sqlList(LEAD_ACTIVITY_TYPES)})),
        CONSTRAINT "LeadActivity_body_check"
          CHECK ("body" IS NULL OR char_length("body") BETWEEN 1 AND ${String(ACTIVITY_BODY_MAX)}),
        -- Una nota o una llamada sin texto no tiene sentido; un cambio de estado o de visita siempre trae su detalle.
        CONSTRAINT "LeadActivity_note_call_body_check" CHECK ("type" NOT IN ('note', 'call') OR "body" IS NOT NULL),
        CONSTRAINT "LeadActivity_data_check" CHECK ("data" IS NULL OR jsonb_typeof("data") = 'object'),
        CONSTRAINT "LeadActivity_data_required_check"
          CHECK ("type" NOT IN ('status_change', 'visit', 'email') OR "data" IS NOT NULL)
      );
      -- Linea de tiempo del lead (P5), mas antigua primero.
      CREATE INDEX "LeadActivity_tenantId_leadId_idx" ON "LeadActivity" ("tenantId", "leadId", "createdAt");

      CREATE TABLE "Visit" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "leadId" uuid NOT NULL,
        "listingId" uuid,
        "agentId" uuid,
        "status" text NOT NULL DEFAULT 'scheduled',
        "scheduledAt" timestamptz NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Visit_id_tenantId_key" UNIQUE ("id", "tenantId"),
        CONSTRAINT "Visit_lead_fkey" FOREIGN KEY ("leadId", "tenantId")
          REFERENCES "Lead" ("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "Visit_listing_fkey" FOREIGN KEY ("listingId", "tenantId")
          REFERENCES "Listing" ("id", "tenantId") ON DELETE SET NULL ("listingId"),
        CONSTRAINT "Visit_agent_fkey" FOREIGN KEY ("agentId", "tenantId")
          REFERENCES "User" ("id", "tenantId") ON DELETE SET NULL ("agentId"),
        CONSTRAINT "Visit_status_check" CHECK ("status" IN (${sqlList(VISIT_STATUSES)}))
      );
      -- Lista de proximas visitas (por fecha, filtrada por estado) y visitas de un lead.
      CREATE INDEX "Visit_tenantId_status_scheduledAt_idx" ON "Visit" ("tenantId", "status", "scheduledAt");
      CREATE INDEX "Visit_tenantId_scheduledAt_idx" ON "Visit" ("tenantId", "scheduledAt");
      CREATE INDEX "Visit_tenantId_leadId_idx" ON "Visit" ("tenantId", "leadId");
      CREATE INDEX "Visit_tenantId_agentId_idx" ON "Visit" ("tenantId", "agentId") WHERE "agentId" IS NOT NULL;
    `);

    for (const table of TENANT_TABLES) {
      await run(`GRANT ${GRANTS[table]} ON "${table}" TO app;`);
    }
    for (const table of TENANT_TABLES) {
      await run(tenantIsolationPolicy(table));
    }
  },

  async down(run) {
    for (const table of [...TENANT_TABLES].reverse()) {
      await run(`DROP TABLE IF EXISTS "${table}";`);
    }
  },
};
