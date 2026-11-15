import {
  DEVICE_TYPES,
  LISTING_LOCALES,
  LISTING_OPERATIONS,
  METRIC_EVENT_TYPES,
  METRIC_PAGE_TYPES,
  METRIC_REJECTION_LAYER,
  METRIC_REJECTION_REASONS,
  PRICE_CURRENCIES,
  SEARCH_BEDROOMS_BUCKETS,
  SECTION_TYPES,
  TRAFFIC_CHANNELS,
  TRAFFIC_PLATFORMS,
} from "@smartprop/shared";
import { tenantIsolationPolicy } from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * Resumen de metricas (M6-03; docs/modelo-datos.md E05 y 4.4, D3, L06, D18, D20).
 *
 * - `MetricSummary`: el agregado diario PERMANENTE por tenant, dia (del calendario de `Tenant.timezone`) y todas las
 *   dimensiones de D3. Clave unica con `NULLS NOT DISTINCT` (Postgres 15+): una dimension nula es un valor mas y el
 *   `UPSERT` del cron es idempotente (MET-06). `app`: SELECT, INSERT, UPDATE (nunca se borra).
 * - `SearchSummary`: la demanda por combinacion en rangos (operacion, tipo, localidad, barrio, dormitorios, rango de
 *   precio) y dia, con las busquedas y las que dieron 0 resultados. Mismos privilegios. Sin FK al catalogo: una
 *   fusion de barrios no debe romper un resumen permanente; el alias se resuelve al leer (`aliasOfId`).
 * - `MetricSummaryDay`: el MARCADOR de dia resumido (uno por tenant y dia): la ventana UTC `[windowStart, windowEnd)`
 *   que el resumen cubrio, la zona con que se corto y los totales del dia (visitantes unicos del dia). Es lo que hace
 *   al cron idempotente y lo unico que autoriza a borrar el crudo (MET-07: el crudo solo se borra si una ventana de un
 *   dia ya resumido lo cubre). Las ventanas de un tenant son contiguas aunque cambie su zona horaria.
 *
 * Retencion del crudo (DECISION NUEVA DE DISEÑO, PENDIENTE DE APROBACION DEL HUMANO): `MetricEvent` era append-only (`app` solo SELECT e INSERT)
 * y su retencion era "DROP de la particion", pero el worker no tiene credencial de DDL (decision del humano en M6-02),
 * asi que no puede borrar una particion. Esta migracion le da a `app` `DELETE` sobre `MetricEvent` (y sus particiones;
 * las nuevas lo heredan por `metricPartitionStatements`). RLS sigue acotando el `DELETE` al tenant del contexto, y
 * solo el job de retencion lo usa, solo sobre dias de mas de 30 dias con resumen. `UPDATE` sigue sin concederse. Una
 * alternativa mas estricta (borrar la particion con el rol de migraciones al desplegar, una vez que todos los tenants
 * tengan su resumen) queda como mejora; ver el informe de M6-03.
 *
 * `MetricRejection`: se amplian los motivos con los rechazos del formulario de leads (honeypot, Turnstile y limites de
 * velocidad, L03). Sin numero de capa. PEDIDO para contracts: llevarlos al enum compartido.
 *
 * Aislamiento (smartprop-aislamiento): tablas de tenant con `tenantId NOT NULL`, indices que empiezan por `tenantId`,
 * RLS `ENABLE` + `FORCE` con `tenantIsolationPolicy()`. SIN politica ni grant para `superadmin` ni `system` (D20): el
 * job nocturno solo LISTA tenants con `system` y trabaja cada uno en su transaccion.
 */

/** Motivos de rechazo del formulario de leads (L03): sin capa de D3. Debe coincidir con `metrics.rejections.ts`. */
const LEAD_REJECTION_REASONS = ["lead_honeypot", "lead_turnstile", "lead_rate_limited"] as const;

function layerCheck(): string {
  const branches = [
    ...METRIC_REJECTION_REASONS.map((reason) => {
      const layer = METRIC_REJECTION_LAYER[reason];
      return `WHEN '${reason}' THEN "layer" ${layer === null ? "IS NULL" : `= ${layer}`}`;
    }),
    ...LEAD_REJECTION_REASONS.map((reason) => `WHEN '${reason}' THEN "layer" IS NULL`),
  ];
  return `CASE "reason" ${branches.join(" ")} ELSE false END`;
}

export const migration: Migration = {
  name: "023-metric-summary",
  async up(run) {
    await run(`
      CREATE TABLE "MetricSummary" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "day" date NOT NULL,
        "eventType" text NOT NULL,
        "pageType" text,
        "section" text,
        "entityId" uuid,
        "channel" text,
        "platform" text,
        "campaign" text,
        "device" text,
        "locale" text,
        "country" text,
        "region" text,
        "count" integer NOT NULL,
        "uniqueVisitors" integer NOT NULL,
        "entries" integer NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "MetricSummary_eventType_check" CHECK ("eventType" IN (${sqlList(METRIC_EVENT_TYPES)})),
        CONSTRAINT "MetricSummary_pageType_check"
          CHECK ("pageType" IS NULL OR "pageType" IN (${sqlList(METRIC_PAGE_TYPES)})),
        CONSTRAINT "MetricSummary_section_check"
          CHECK ("section" IS NULL OR "section" IN (${sqlList(SECTION_TYPES)})),
        CONSTRAINT "MetricSummary_channel_check"
          CHECK ("channel" IS NULL OR "channel" IN (${sqlList(TRAFFIC_CHANNELS)})),
        CONSTRAINT "MetricSummary_platform_check"
          CHECK ("platform" IS NULL OR "platform" IN (${sqlList(TRAFFIC_PLATFORMS)})),
        CONSTRAINT "MetricSummary_campaign_check"
          CHECK ("campaign" IS NULL OR "campaign" ~ '^[A-Za-z0-9_.~ -]{1,100}$'),
        CONSTRAINT "MetricSummary_device_check"
          CHECK ("device" IS NULL OR "device" IN (${sqlList(DEVICE_TYPES)})),
        CONSTRAINT "MetricSummary_locale_check"
          CHECK ("locale" IS NULL OR "locale" IN (${sqlList(LISTING_LOCALES)})),
        CONSTRAINT "MetricSummary_country_check" CHECK ("country" IS NULL OR "country" ~ '^[A-Z]{2}$'),
        CONSTRAINT "MetricSummary_region_check"
          CHECK ("region" IS NULL OR "region" ~ '^[A-Z0-9]{1,3}$'),
        CONSTRAINT "MetricSummary_counts_check" CHECK (
          "count" >= 0 AND "uniqueVisitors" >= 0 AND "entries" >= 0
          AND "uniqueVisitors" <= "count" AND "entries" <= "count"
        ),
        -- La clave del UPSERT del cron: dia + todas las dimensiones (nulas incluidas). Empieza por tenantId.
        CONSTRAINT "MetricSummary_key" UNIQUE NULLS NOT DISTINCT (
          "tenantId", "day", "eventType", "pageType", "section", "entityId", "channel", "platform",
          "campaign", "device", "locale", "country", "region"
        )
      );
      GRANT SELECT, INSERT, UPDATE ON "MetricSummary" TO app;
    `);
    await run(tenantIsolationPolicy("MetricSummary"));

    await run(`
      CREATE TABLE "SearchSummary" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "day" date NOT NULL,
        "operation" text,
        "propertyTypeId" uuid,
        "localityId" uuid,
        "neighborhoodId" uuid,
        "bedroomsBucket" text NOT NULL,
        "currency" text,
        "priceMin" bigint,
        "priceMax" bigint,
        "searches" integer NOT NULL,
        "zeroResults" integer NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "SearchSummary_operation_check"
          CHECK ("operation" IS NULL OR "operation" IN (${sqlList(LISTING_OPERATIONS)})),
        CONSTRAINT "SearchSummary_bedrooms_check" CHECK ("bedroomsBucket" IN (${sqlList(SEARCH_BEDROOMS_BUCKETS)})),
        CONSTRAINT "SearchSummary_currency_check"
          CHECK ("currency" IS NULL OR "currency" IN (${sqlList(PRICE_CURRENCIES)})),
        CONSTRAINT "SearchSummary_price_check" CHECK (
          ("currency" IS NULL AND "priceMin" IS NULL AND "priceMax" IS NULL)
          OR ("currency" IS NOT NULL AND "priceMin" IS NOT NULL AND "priceMin" >= 0
              AND ("priceMax" IS NULL OR "priceMax" > "priceMin"))
        ),
        CONSTRAINT "SearchSummary_counts_check"
          CHECK ("searches" >= 1 AND "zeroResults" >= 0 AND "zeroResults" <= "searches"),
        CONSTRAINT "SearchSummary_location_check" CHECK ("neighborhoodId" IS NULL OR "localityId" IS NOT NULL),
        CONSTRAINT "SearchSummary_key" UNIQUE NULLS NOT DISTINCT (
          "tenantId", "day", "operation", "propertyTypeId", "localityId", "neighborhoodId", "bedroomsBucket",
          "currency", "priceMin", "priceMax"
        )
      );
      GRANT SELECT, INSERT, UPDATE ON "SearchSummary" TO app;
    `);
    await run(tenantIsolationPolicy("SearchSummary"));

    await run(`
      CREATE TABLE "MetricSummaryDay" (
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "day" date NOT NULL,
        "timezone" text NOT NULL,
        "windowStart" timestamptz NOT NULL,
        "windowEnd" timestamptz NOT NULL,
        "events" integer NOT NULL,
        "searches" integer NOT NULL,
        "uniqueVisitors" integer NOT NULL,
        "summarizedAt" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("tenantId", "day"),
        CONSTRAINT "MetricSummaryDay_window_check" CHECK ("windowEnd" >= "windowStart"),
        CONSTRAINT "MetricSummaryDay_counts_check" CHECK ("events" >= 0 AND "searches" >= 0 AND "uniqueVisitors" >= 0)
      );
      -- La retencion busca "una ventana de un dia resumido que cubra este evento".
      CREATE INDEX "MetricSummaryDay_window_idx" ON "MetricSummaryDay" ("tenantId", "windowStart", "windowEnd");
      GRANT SELECT, INSERT, UPDATE ON "MetricSummaryDay" TO app;
    `);
    await run(tenantIsolationPolicy("MetricSummaryDay"));

    // Consultas del resumen: un tenant y una ventana de tiempo.
    await run(`
      CREATE INDEX "MetricEvent_tenant_occurred_idx" ON "MetricEvent" ("tenantId", "occurredAt");
      GRANT DELETE ON "MetricEvent" TO app;
      DO $grant$
      DECLARE part regclass;
      BEGIN
        FOR part IN SELECT inhrelid::regclass FROM pg_inherits WHERE inhparent = '"MetricEvent"'::regclass LOOP
          EXECUTE format('GRANT DELETE ON %s TO app', part);
        END LOOP;
      END
      $grant$;
    `);

    // Motivos de rechazo del formulario de leads.
    await run(`
      ALTER TABLE "MetricRejection" DROP CONSTRAINT "MetricRejection_reason_check";
      ALTER TABLE "MetricRejection" DROP CONSTRAINT "MetricRejection_layer_check";
      ALTER TABLE "MetricRejection" ADD CONSTRAINT "MetricRejection_reason_check"
        CHECK ("reason" IN (${sqlList([...METRIC_REJECTION_REASONS, ...LEAD_REJECTION_REASONS])}));
      ALTER TABLE "MetricRejection" ADD CONSTRAINT "MetricRejection_layer_check" CHECK (${layerCheck()});
    `);
  },

  async down(run) {
    await run(`
      DELETE FROM "MetricRejection" WHERE "reason" IN (${sqlList(LEAD_REJECTION_REASONS)});
      ALTER TABLE "MetricRejection" DROP CONSTRAINT "MetricRejection_reason_check";
      ALTER TABLE "MetricRejection" DROP CONSTRAINT "MetricRejection_layer_check";
      ALTER TABLE "MetricRejection" ADD CONSTRAINT "MetricRejection_reason_check"
        CHECK ("reason" IN (${sqlList(METRIC_REJECTION_REASONS)}));
      ALTER TABLE "MetricRejection" ADD CONSTRAINT "MetricRejection_layer_check" CHECK (${(() => {
        const branches = METRIC_REJECTION_REASONS.map((reason) => {
          const layer = METRIC_REJECTION_LAYER[reason];
          return `WHEN '${reason}' THEN "layer" ${layer === null ? "IS NULL" : `= ${layer}`}`;
        });
        return `CASE "reason" ${branches.join(" ")} ELSE false END`;
      })()});
      DROP INDEX IF EXISTS "MetricEvent_tenant_occurred_idx";
      REVOKE DELETE ON "MetricEvent" FROM app;
      DO $revoke$
      DECLARE part regclass;
      BEGIN
        FOR part IN SELECT inhrelid::regclass FROM pg_inherits WHERE inhparent = '"MetricEvent"'::regclass LOOP
          EXECUTE format('REVOKE DELETE ON %s FROM app', part);
        END LOOP;
      END
      $revoke$;
      DROP TABLE IF EXISTS "MetricSummaryDay";
      DROP TABLE IF EXISTS "SearchSummary";
      DROP TABLE IF EXISTS "MetricSummary";
    `);
  },
};
