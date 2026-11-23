import { FINANCING_DETAIL_MAX, METRIC_EVENT_TYPES } from "@smartprop/shared";
import { METRIC_EVENT_TABLE } from "../metric-partitions.js";
import { tenantIsolationPolicy } from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * D32, D33 y D34 (expand: ninguna columna ni valor existente deja de valer; la API anterior sigue funcionando).
 *
 * D32 · financiacion: `Listing.financingAvailable` (falso por defecto) y `Listing.financingDetail` (texto plano,
 * <= `FINANCING_DETAIL_MAX`). Sin financiacion no hay detalle (CHECK): la API lo guarda como `NULL`.
 *
 * D33 · visitas: `MetricEvent.entry` (booleano, solo en `page_view`; `NULL` = entrada, que es lo que valen los eventos
 * anteriores a D33: no hay forma de distinguirlos) y `MetricSummary.visits`: las entradas del grupo (`count` son los
 * `page_view`). Los resumenes ya guardados quedan con `visits = count` en los `page_view` (D33.3: antes cada pagina vista
 * era una visita) y 0 en el resto de los tipos de evento. `entries` (visitas con atribucion) no cambia.
 *
 * D34 · apariciones: `search_impression` entra a los tipos de evento (el CHECK de la 020/023/025 se reemplaza; la API NO
 * guarda ese evento crudo, lo suma al contador) y `ListingImpressionDay` guarda cuantas veces aparecio cada publicacion
 * en una pagina de resultados, por dia del calendario de `Tenant.timezone`. Es un agregado sin datos del visitante: ni
 * hash, ni IP, ni dispositivo. Permanente como `MetricSummary` (no es crudo: no entra en la retencion de 30 dias).
 * Aislamiento (smartprop-aislamiento): `tenantId NOT NULL`, la clave primaria empieza por `tenantId` (es el indice
 * `(tenantId, listingId, day)`), RLS `ENABLE` + `FORCE` con `tenantIsolationPolicy()`, sin politica ni grant para
 * `superadmin` ni `system` (D20). `app`: SELECT, INSERT y UPDATE (el UPSERT incremental); nunca borra.
 */

const WITHOUT_IMPRESSION = METRIC_EVENT_TYPES.filter((type) => type !== "search_impression");

async function setEventTypeCheck(
  run: (sql: string) => Promise<unknown>,
  types: readonly string[],
): Promise<void> {
  await run(`
    ALTER TABLE "${METRIC_EVENT_TABLE}" DROP CONSTRAINT IF EXISTS "MetricEvent_eventType_check";
    ALTER TABLE "${METRIC_EVENT_TABLE}"
      ADD CONSTRAINT "MetricEvent_eventType_check" CHECK ("eventType" IN (${sqlList(types)}));
    ALTER TABLE "MetricSummary" DROP CONSTRAINT IF EXISTS "MetricSummary_eventType_check";
    ALTER TABLE "MetricSummary"
      ADD CONSTRAINT "MetricSummary_eventType_check" CHECK ("eventType" IN (${sqlList(types)}));
  `);
}

export const migration: Migration = {
  name: "053-financing-visits-impressions",
  async up(run) {
    // D32
    await run(`
      ALTER TABLE "Listing" ADD COLUMN "financingAvailable" boolean NOT NULL DEFAULT false;
      ALTER TABLE "Listing" ADD COLUMN "financingDetail" text;
      ALTER TABLE "Listing" ADD CONSTRAINT "Listing_financingDetail_check"
        CHECK ("financingDetail" IS NULL OR char_length("financingDetail") <= ${String(FINANCING_DETAIL_MAX)});
      ALTER TABLE "Listing" ADD CONSTRAINT "Listing_financing_consistency_check"
        CHECK ("financingAvailable" OR "financingDetail" IS NULL);
    `);

    // D33
    await run(`
      ALTER TABLE "${METRIC_EVENT_TABLE}" ADD COLUMN "entry" boolean;
      ALTER TABLE "${METRIC_EVENT_TABLE}" ADD CONSTRAINT "MetricEvent_entry_check"
        CHECK ("entry" IS NULL OR "eventType" = 'page_view');
      ALTER TABLE "MetricSummary" ADD COLUMN "visits" integer NOT NULL DEFAULT 0;
      UPDATE "MetricSummary" SET "visits" = "count" WHERE "eventType" = 'page_view';
      ALTER TABLE "MetricSummary" ADD CONSTRAINT "MetricSummary_visits_check"
        CHECK ("visits" >= 0 AND "visits" <= "count" AND ("eventType" = 'page_view' OR "visits" = 0));
    `);

    // D34
    await setEventTypeCheck(run, METRIC_EVENT_TYPES);
    await run(`
      CREATE TABLE "ListingImpressionDay" (
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "listingId" uuid NOT NULL,
        "day" date NOT NULL,
        "count" integer NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("tenantId", "listingId", "day"),
        CONSTRAINT "ListingImpressionDay_listing_fkey" FOREIGN KEY ("listingId", "tenantId")
          REFERENCES "Listing" ("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "ListingImpressionDay_count_check" CHECK ("count" >= 1)
      );
      -- Lectura por rango de dias de TODAS las publicaciones del tenant (resumenes futuros).
      CREATE INDEX "ListingImpressionDay_tenant_day_idx" ON "ListingImpressionDay" ("tenantId", "day");
      GRANT SELECT, INSERT, UPDATE ON "ListingImpressionDay" TO app;
    `);
    await run(tenantIsolationPolicy("ListingImpressionDay"));
  },

  async down(run) {
    await run(`DROP TABLE IF EXISTS "ListingImpressionDay";`);
    await run(`
      DELETE FROM "MetricSummary" WHERE "eventType" = 'search_impression';
      DELETE FROM "${METRIC_EVENT_TABLE}" WHERE "eventType" = 'search_impression';
    `);
    await setEventTypeCheck(run, WITHOUT_IMPRESSION);
    await run(`
      ALTER TABLE "MetricSummary" DROP CONSTRAINT IF EXISTS "MetricSummary_visits_check";
      ALTER TABLE "MetricSummary" DROP COLUMN IF EXISTS "visits";
      ALTER TABLE "${METRIC_EVENT_TABLE}" DROP CONSTRAINT IF EXISTS "MetricEvent_entry_check";
      ALTER TABLE "${METRIC_EVENT_TABLE}" DROP COLUMN IF EXISTS "entry";
      ALTER TABLE "Listing" DROP CONSTRAINT IF EXISTS "Listing_financing_consistency_check";
      ALTER TABLE "Listing" DROP CONSTRAINT IF EXISTS "Listing_financingDetail_check";
      ALTER TABLE "Listing" DROP COLUMN IF EXISTS "financingDetail";
      ALTER TABLE "Listing" DROP COLUMN IF EXISTS "financingAvailable";
    `);
  },
};
