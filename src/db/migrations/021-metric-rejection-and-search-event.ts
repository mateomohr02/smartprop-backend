import {
  LISTING_LOCALES,
  LISTING_OPERATIONS,
  MAX_SEARCH_RESULT_COUNT,
  METRIC_REJECTION_LAYER,
  METRIC_REJECTION_REASONS,
  PRICE_CURRENCIES,
} from "@smartprop/shared";
import { tenantIsolationPolicy } from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * `MetricRejection` y `SearchEvent` (M6-02; docs/modelo-datos.md E05 y §4.4, D3, L05, D18).
 *
 * `MetricRejection`: contador de eventos DESCARTADOS por la ingesta, por tenant, dia UTC y motivo (unico por
 * esa clave, se incrementa con `UPSERT`). Sin ningun dato del visitante. `layer` es el numero de capa de D3
 * que corresponde al motivo (nulo para los controles de la ingesta); un CHECK lo ata al motivo (una sola
 * fuente: `METRIC_REJECTION_LAYER` de `@smartprop/shared`).
 *
 * `SearchEvent`: el evento CRUDO de una busqueda del sitio (filtros ya normalizados por el sitio + cantidad
 * de resultados), retencion de 30 dias. Sin texto libre (una busqueda no puede llevar datos personales). Los
 * filtros de catalogo viajan como SLUG tal como los manda el sitio: resolverlos a ids y armar la combinacion
 * en rangos es del resumen (`SearchSummary`, M6-03). `filtersKey` es el hash de los filtros normalizados: solo
 * sirve para la deduplicacion de la ingesta (la misma busqueda repetida en pocos segundos cuenta una vez).
 *
 * `DailySalt`: la sal ALEATORIA (32 bytes) del hash diario del visitante (D3), una fila por dia UTC. Tabla
 * GLOBAL sin `tenantId` ni datos personales (excepcion justificada del catalogo de aislamiento, como
 * `LoginRateLimit`): la sal es la misma para todos los tenants del dia (el hash ya incluye el tenantId). Se crea
 * con `INSERT ... ON CONFLICT DO NOTHING` (varias replicas, una sola sal por dia) y la ingesta borra las de mas
 * de 48 h conservando hoy y ayer: la sal de un dia borrado no es recuperable. `app` solo SELECT, INSERT y DELETE;
 * el rol `readonly` no tiene acceso.
 *
 * Aislamiento: tablas de tenant, `tenantId NOT NULL`, indices que empiezan por `tenantId`, RLS `ENABLE` +
 * `FORCE` con `tenantIsolationPolicy()`. Sin politica ni grant para `superadmin` ni `system`. El rol `app`
 * tiene los cuatro privilegios: el resumen de M6-03 borra el crudo vencido de `SearchEvent` y deja `MetricRejection`
 * para recalibrar los filtros.
 */

/** CHECK que ata `layer` al motivo, generado desde la unica fuente. */
function layerCheck(): string {
  const branches = METRIC_REJECTION_REASONS.map((reason) => {
    const layer = METRIC_REJECTION_LAYER[reason];
    return `WHEN '${reason}' THEN "layer" ${layer === null ? "IS NULL" : `= ${layer}`}`;
  });
  return `CASE "reason" ${branches.join(" ")} ELSE false END`;
}

export const migration: Migration = {
  name: "021-metric-rejection-and-search-event",
  async up(run) {
    await run(`
      CREATE TABLE "MetricRejection" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "day" date NOT NULL,
        "reason" text NOT NULL,
        "layer" smallint,
        "count" integer NOT NULL DEFAULT 0,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "MetricRejection_reason_check" CHECK ("reason" IN (${sqlList(METRIC_REJECTION_REASONS)})),
        CONSTRAINT "MetricRejection_layer_check" CHECK (${layerCheck()}),
        CONSTRAINT "MetricRejection_count_check" CHECK ("count" >= 0),
        -- Una fila por tenant, dia UTC y motivo: la clave del UPSERT (empieza por tenantId).
        CONSTRAINT "MetricRejection_tenant_day_reason_key" UNIQUE ("tenantId", "day", "reason")
      );
      GRANT SELECT, INSERT, UPDATE, DELETE ON "MetricRejection" TO app;
    `);
    await run(tenantIsolationPolicy("MetricRejection"));

    await run(`
      CREATE TABLE "DailySalt" (
        "day" date PRIMARY KEY,
        "salt" text NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "DailySalt_salt_check" CHECK ("salt" ~ '^[0-9a-f]{64}$')
      );
      GRANT SELECT, INSERT, DELETE ON "DailySalt" TO app;
    `);

    await run(`
      CREATE TABLE "SearchEvent" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "day" date NOT NULL,
        "occurredAt" timestamptz NOT NULL,
        "visitorDayHash" text NOT NULL,
        "filtersKey" text NOT NULL,
        "locale" text NOT NULL,
        "operation" text,
        "propertyType" text,
        "locality" text,
        "neighborhood" text,
        "currency" text,
        "priceMin" bigint,
        "priceMax" bigint,
        "rooms" integer,
        "bedrooms" integer,
        "resultCount" integer NOT NULL,
        CONSTRAINT "SearchEvent_locale_check" CHECK ("locale" IN (${sqlList(LISTING_LOCALES)})),
        CONSTRAINT "SearchEvent_operation_check"
          CHECK ("operation" IS NULL OR "operation" IN (${sqlList(LISTING_OPERATIONS)})),
        CONSTRAINT "SearchEvent_currency_check"
          CHECK ("currency" IS NULL OR "currency" IN (${sqlList(PRICE_CURRENCIES)})),
        CONSTRAINT "SearchEvent_slugs_check" CHECK (
          ("propertyType" IS NULL OR ("propertyType" ~ '^[a-z0-9-]+$' AND char_length("propertyType") <= 120))
          AND ("locality" IS NULL OR ("locality" ~ '^[a-z0-9-]+$' AND char_length("locality") <= 120))
          AND ("neighborhood" IS NULL OR ("neighborhood" ~ '^[a-z0-9-]+$' AND char_length("neighborhood") <= 120))
        ),
        CONSTRAINT "SearchEvent_price_check" CHECK (
          ("priceMin" IS NULL OR "priceMin" >= 0) AND ("priceMax" IS NULL OR "priceMax" >= 0)
          AND ("priceMin" IS NULL OR "priceMax" IS NULL OR "priceMin" <= "priceMax")
          AND (("priceMin" IS NULL AND "priceMax" IS NULL) OR "currency" IS NOT NULL)
        ),
        CONSTRAINT "SearchEvent_counts_check" CHECK (
          ("rooms" IS NULL OR "rooms" > 0) AND ("bedrooms" IS NULL OR "bedrooms" > 0)
          AND "resultCount" BETWEEN 0 AND ${MAX_SEARCH_RESULT_COUNT}
        ),
        CONSTRAINT "SearchEvent_visitor_check" CHECK ("visitorDayHash" ~ '^[0-9a-f]{64}$'),
        CONSTRAINT "SearchEvent_day_check" CHECK ("day" = ("occurredAt" AT TIME ZONE 'UTC')::date)
      );
      -- Deduplicacion de la ingesta (mismo visitante y mismos filtros en los ultimos segundos) y resumen del dia.
      CREATE INDEX "SearchEvent_tenant_visitor_idx" ON "SearchEvent" ("tenantId", "visitorDayHash", "occurredAt");
      CREATE INDEX "SearchEvent_tenant_day_idx" ON "SearchEvent" ("tenantId", "day");
      GRANT SELECT, INSERT, UPDATE, DELETE ON "SearchEvent" TO app;
    `);
    await run(tenantIsolationPolicy("SearchEvent"));
  },

  async down(run) {
    await run(
      `DROP TABLE IF EXISTS "SearchEvent"; DROP TABLE IF EXISTS "MetricRejection"; DROP TABLE IF EXISTS "DailySalt";`,
    );
  },
};
