import {
  addDays,
  DEVICE_TYPES,
  LISTING_LOCALES,
  METRIC_EVENT_TYPES,
  METRIC_PAGE_TYPES,
  SECTION_TYPES,
  TRAFFIC_CHANNELS,
  TRAFFIC_PLATFORMS,
  type DayKey,
} from "@smartprop/shared";
import {
  METRIC_EVENT_TABLE,
  metricPartitionDays,
  metricPartitionsDdl,
} from "../metric-partitions.js";
import { tenantIsolationPolicy } from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * `MetricEvent` (M6-02; docs/modelo-datos.md E05 y §4.4, D3, L05, D18, D20): el evento CRUDO de metricas,
 * una fila por evento valido que llega por el beacon del sitio. APPEND-ONLY: el rol `app` solo tiene
 * `SELECT` e `INSERT`. Retencion de 30 dias borrando PARTICIONES enteras (el borrado, condicionado a que el
 * resumen del dia exista, es de M6-03).
 *
 * Privacidad (CLAUDE.md): no hay columna de IP, de user-agent ni de URL. El unico rastro del visitante es
 * `visitorDayHash` (un seudonimo por dia) y el pais/region de los headers de Vercel. El hash usa una sal
 * aleatoria por dia (`DailySalt`, migracion 021) que se borra pasadas ~48 h: DESPUES de eso el hash ya no se
 * puede reconstruir desde una IP. Mientras la sal existe (hoy y ayer) el espacio de IPs es recorrible, asi
 * que el hash es un seudonimo y no un dato anonimo; por eso el crudo dura 30 dias y no se expone al panel.
 *
 * Aislamiento (smartprop-aislamiento):
 * - Tabla de tenant: `tenantId NOT NULL`, indices que empiezan por `tenantId`, RLS `ENABLE` + `FORCE` con
 *   `tenantIsolationPolicy()` en el padre Y en cada particion (una consulta directa a una particion no pasa
 *   por las politicas del padre).
 * - SIN politica ni grant para `superadmin` ni `system`: D20 no les da metricas crudas.
 *
 * Decisiones propias (ver el reporte de M6-02):
 * - Particion por `day` (fecha UTC de `occurredAt`, RT-06), una por dia. La PK debe incluir la clave de
 *   particion: `(day, id)`. El CHECK `MetricEvent_day_check` impide que `day` y `occurredAt` discrepen.
 * - Esta migracion crea las particiones de ayer a +7 dias (UTC). El horizonte de 365 dias lo mantiene el
 *   comando `db:ensure-partitions` (rol de migraciones, en cada despliegue): el rol `app` no puede crear
 *   tablas y el worker no lleva ninguna credencial privilegiada.
 * - Sin FK a `Listing`/`Post`: es un registro de eventos, no debe frenar el borrado de una publicacion ni
 *   atar la tabla mas voluminosa a otra; el resumen une por `(tenantId, id)`.
 * - `device` y `locale` son obligatorios (la API siempre los calcula); `channel`, `platform` y `campaign`
 *   solo se guardan en el evento de ENTRADA (el que trae `signals`), por decision del humano (atribucion solo
 *   de la pagina de entrada, M5/M6).
 */
export const migration: Migration = {
  name: "020-metric-event",
  async up(run) {
    await run(`
      CREATE TABLE "${METRIC_EVENT_TABLE}" (
        "id" uuid NOT NULL,
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "day" date NOT NULL,
        "eventType" text NOT NULL,
        "pageType" text,
        "section" text,
        "listingId" uuid,
        "postId" uuid,
        "channel" text,
        "platform" text,
        "campaign" text,
        "device" text NOT NULL,
        "locale" text NOT NULL,
        "country" text,
        "region" text,
        "visitorDayHash" text NOT NULL,
        "occurredAt" timestamptz NOT NULL,
        PRIMARY KEY ("day", "id"),
        CONSTRAINT "MetricEvent_eventType_check" CHECK ("eventType" IN (${sqlList(METRIC_EVENT_TYPES)})),
        CONSTRAINT "MetricEvent_pageType_check"
          CHECK ("pageType" IS NULL OR "pageType" IN (${sqlList(METRIC_PAGE_TYPES)})),
        CONSTRAINT "MetricEvent_section_check"
          CHECK ("section" IS NULL OR "section" IN (${sqlList(SECTION_TYPES)})),
        CONSTRAINT "MetricEvent_section_type_check"
          CHECK (("section" IS NOT NULL) = ("eventType" = 'section_view')),
        CONSTRAINT "MetricEvent_channel_check"
          CHECK ("channel" IS NULL OR "channel" IN (${sqlList(TRAFFIC_CHANNELS)})),
        CONSTRAINT "MetricEvent_platform_check"
          CHECK ("platform" IS NULL OR "platform" IN (${sqlList(TRAFFIC_PLATFORMS)})),
        -- Texto que viene del navegador del visitante (utm_campaign): solo caracteres inocuos. M6-03 debe
        -- renderizarlo con escape y topear la cardinalidad (las campanias raras se agrupan en "otros").
        CONSTRAINT "MetricEvent_campaign_check"
          CHECK ("campaign" IS NULL OR "campaign" ~ '^[A-Za-z0-9_.~ -]{1,100}$'),
        CONSTRAINT "MetricEvent_device_check" CHECK ("device" IN (${sqlList(DEVICE_TYPES)})),
        CONSTRAINT "MetricEvent_locale_check" CHECK ("locale" IN (${sqlList(LISTING_LOCALES)})),
        CONSTRAINT "MetricEvent_country_check" CHECK ("country" IS NULL OR "country" ~ '^[A-Z]{2}$'),
        CONSTRAINT "MetricEvent_region_check"
          CHECK ("region" IS NULL OR "region" ~ '^[A-Z0-9]{1,3}$'),
        CONSTRAINT "MetricEvent_visitor_check" CHECK ("visitorDayHash" ~ '^[0-9a-f]{64}$'),
        -- La particion es la fecha UTC de occurredAt (RT-06): no pueden discrepar.
        CONSTRAINT "MetricEvent_day_check"
          CHECK ("day" = ("occurredAt" AT TIME ZONE 'UTC')::date)
      ) PARTITION BY RANGE ("day");
      -- Ingesta: frecuencia del visitante y deduplicacion (mismo visitante, ultimos segundos).
      CREATE INDEX "MetricEvent_tenant_visitor_idx"
        ON "${METRIC_EVENT_TABLE}" ("tenantId", "visitorDayHash", "occurredAt");
      -- "Hoy en vivo" y recalculo por tipo de evento (modelo-datos §6).
      CREATE INDEX "MetricEvent_tenant_type_idx"
        ON "${METRIC_EVENT_TABLE}" ("tenantId", "eventType", "occurredAt");
      GRANT SELECT, INSERT ON "${METRIC_EVENT_TABLE}" TO app;
    `);
    await run(tenantIsolationPolicy(METRIC_EVENT_TABLE));

    // Ventana inicial de particiones: de ayer a +7 dias (UTC).
    const [rows] = (await run(
      `SELECT to_char((now() AT TIME ZONE 'UTC')::date - 1, 'YYYY-MM-DD') AS "from"`,
    )) as [Array<{ from: DayKey }>, unknown];
    const from = rows[0]!.from;
    await run(metricPartitionsDdl(metricPartitionDays(from, addDays(from, 8))));
  },

  async down(run) {
    // Las particiones caen con el padre.
    await run(`DROP TABLE IF EXISTS "${METRIC_EVENT_TABLE}";`);
  },
};
