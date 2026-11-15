import {
  CHECKLIST_ITEM_STATUSES,
  DEPLOYMENT_STATUSES,
  ONBOARDING_CHECKLIST_ITEMS,
  RELEASE_BRANCHES,
} from "@smartprop/shared";
import { ROLE_EXPR, tenantIsolationCondition } from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * Onboarding y despliegue (M9-02; D15, L09, L10, D20). Tres tablas de tenant que el backoffice LEE (y de las
 * que escribe solo lo que se indica); no llevan datos personales (ni el email del dueno: SEC-15).
 *
 * - `OnboardingRun`: una corrida de `onboard` por tenant (`UNIQUE (tenantId)`), con el progreso por paso en `steps`
 *   (idempotencia, FUN-12) y el resultado del smoke test de onboarding en `smoke` (columna opcional que el script puede
 *   ignorar). SIN columna de estado: el estado de la corrida se DEDUCE de `steps` (`summarizeOnboarding`). LA ESCRIBE EL SCRIPT de platform
 *   con el rol `migrator` (no la API). El superadmin la lee y la actualiza solo para reintentar pasos fallidos.
 * - `OnboardingChecklistItem`: la checklist guiada de DNS, email y Search Console (RT-18). Un `(tenantId, item)` por
 *   fila; lo que no tiene fila esta pendiente. Solo el superadmin la escribe.
 * - `Deployment`: un despliegue de una version (commit) de la plantilla en el sitio de un tenant. LO ESCRIBE EL SCRIPT
 *   de platform (rol `migrator`); la API solo lo lee para el backoffice (lista y ultimo por tenant).
 *
 * Aislamiento: `tenantId NOT NULL`, indices que empiezan por `tenantId` y RLS `ENABLE` + `FORCE` en esta migracion.
 * El contexto de tenant solo puede LEER su fila (`tenant_isolation_select`, sin politica de escritura); el superadmin,
 * con `app.role = 'superadmin'`, lee y escribe lo minimo. `system` no accede. Sin funciones `SECURITY DEFINER`.
 */
const WAVES = "(0, 1)";

export const migration: Migration = {
  name: "032-onboarding-deployment",
  async up(run) {
    await run(`
      CREATE TABLE "OnboardingRun" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "steps" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "smoke" jsonb,
        "runs" integer NOT NULL DEFAULT 1,
        "startedAt" timestamptz NOT NULL DEFAULT now(),
        "finishedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "OnboardingRun_tenantId_key" UNIQUE ("tenantId"),
        CONSTRAINT "OnboardingRun_steps_check" CHECK (jsonb_typeof("steps") = 'object'),
        CONSTRAINT "OnboardingRun_smoke_check" CHECK ("smoke" IS NULL OR jsonb_typeof("smoke") = 'object'),
        CONSTRAINT "OnboardingRun_runs_check" CHECK ("runs" >= 1)
      );
      GRANT SELECT, UPDATE ON "OnboardingRun" TO app;

      CREATE TABLE "OnboardingChecklistItem" (
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "item" text NOT NULL,
        "status" text NOT NULL DEFAULT 'pending',
        "note" text,
        "completedAt" timestamptz,
        "completedBy" uuid,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("tenantId", "item"),
        CONSTRAINT "OnboardingChecklistItem_item_check" CHECK ("item" IN (${sqlList(ONBOARDING_CHECKLIST_ITEMS)})),
        CONSTRAINT "OnboardingChecklistItem_status_check" CHECK ("status" IN (${sqlList(CHECKLIST_ITEM_STATUSES)})),
        CONSTRAINT "OnboardingChecklistItem_note_check" CHECK ("note" IS NULL OR char_length("note") <= 500),
        -- Un item pendiente no esta completado; uno resuelto tiene fecha.
        CONSTRAINT "OnboardingChecklistItem_completed_check" CHECK (
          ("status" = 'pending') = ("completedAt" IS NULL)
        )
      );
      GRANT SELECT, INSERT, UPDATE ON "OnboardingChecklistItem" TO app;

      CREATE TABLE "Deployment" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "version" text NOT NULL,
        "branch" text NOT NULL,
        "wave" integer NOT NULL,
        "status" text NOT NULL DEFAULT 'pending',
        "startedAt" timestamptz NOT NULL DEFAULT now(),
        "finishedAt" timestamptz,
        "smoke" jsonb,
        "rolledBackTo" text,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        -- Un despliegue por (tenant, version): el script lo escribe y lo retoma por esa clave.
        CONSTRAINT "Deployment_tenantId_version_key" UNIQUE ("tenantId", "version"),
        CONSTRAINT "Deployment_version_check" CHECK ("version" ~ '^[0-9a-f]{7,40}$'),
        CONSTRAINT "Deployment_rolledBackTo_check" CHECK ("rolledBackTo" IS NULL OR "rolledBackTo" ~ '^[0-9a-f]{7,40}$'),
        CONSTRAINT "Deployment_branch_check" CHECK ("branch" IN (${sqlList(RELEASE_BRANCHES)})),
        CONSTRAINT "Deployment_wave_check" CHECK ("wave" IN ${WAVES}),
        -- La rama sale de la tanda: 0 (piloto) = main; 1 (resto) = release.
        CONSTRAINT "Deployment_branch_wave_check" CHECK (("wave" = 0) = ("branch" = 'main')),
        CONSTRAINT "Deployment_status_check" CHECK ("status" IN (${sqlList(DEPLOYMENT_STATUSES)})),
        CONSTRAINT "Deployment_smoke_check" CHECK ("smoke" IS NULL OR jsonb_typeof("smoke") = 'object'),
        -- Un despliegue terminado tiene fecha de fin; uno en curso no.
        CONSTRAINT "Deployment_finished_check" CHECK (
          ("status" IN ('succeeded', 'failed', 'rolled_back')) = ("finishedAt" IS NOT NULL)
        ),
        CONSTRAINT "Deployment_rolledBackTo_status_check" CHECK ("rolledBackTo" IS NULL OR "status" = 'rolled_back')
      );
      CREATE INDEX "Deployment_tenantId_startedAt_idx" ON "Deployment" ("tenantId", "startedAt" DESC);
      GRANT SELECT ON "Deployment" TO app;
    `);

    for (const table of ["OnboardingRun", "OnboardingChecklistItem", "Deployment"]) {
      await run(`
        ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;
        ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;
        CREATE POLICY tenant_isolation_select ON "${table}" FOR SELECT
          USING (${tenantIsolationCondition()});
        CREATE POLICY superadmin_read ON "${table}" FOR SELECT
          USING (${ROLE_EXPR} = 'superadmin');
      `);
    }
    await run(`
      CREATE POLICY superadmin_update ON "OnboardingRun" FOR UPDATE
        USING (${ROLE_EXPR} = 'superadmin') WITH CHECK (${ROLE_EXPR} = 'superadmin');
      CREATE POLICY superadmin_insert ON "OnboardingChecklistItem" FOR INSERT
        WITH CHECK (${ROLE_EXPR} = 'superadmin');
      CREATE POLICY superadmin_update ON "OnboardingChecklistItem" FOR UPDATE
        USING (${ROLE_EXPR} = 'superadmin') WITH CHECK (${ROLE_EXPR} = 'superadmin');
    `);
  },

  async down(run) {
    await run(`
      DROP TABLE IF EXISTS "Deployment";
      DROP TABLE IF EXISTS "OnboardingChecklistItem";
      DROP TABLE IF EXISTS "OnboardingRun";
    `);
  },
};
