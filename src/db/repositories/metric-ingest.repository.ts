import {
  METRIC_REJECTION_LAYER,
  type DayKey,
  type MetricEventType,
  type MetricPageType,
  type MetricRejectionReason,
  type SectionType,
} from "@smartprop/shared";
import { Op, QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "../../shared/tenancy/index.js";
import { ListingModel } from "../models/listing.model.js";
import { MetricEventModel } from "../models/metric-event.model.js";
import { SearchEventModel } from "../models/search-event.model.js";
import { TenantModel } from "../models/tenant.model.js";

/**
 * Acceso a datos de la ingesta de metricas (M6-02). Todo corre en la transaccion del contexto del tenant
 * (`app.tenant_id` fijado: RLS filtra) y cada consulta del ORM lleva `tenantId` (guard). Nunca se lee ni se
 * guarda la IP ni el user-agent: este repositorio solo ve el hash diario del visitante.
 */

/** Lo que la deduplicacion y la frecuencia necesitan de un evento reciente del mismo visitante. */
export interface RecentVisitorEvent {
  eventType: MetricEventType;
  pageType: MetricPageType | null;
  section: SectionType | null;
  listingId: string | null;
  postId: string | null;
  occurredAt: Date;
}

export type MetricEventInsert = Pick<
  MetricEventModel,
  | "tenantId"
  | "day"
  | "eventType"
  | "pageType"
  | "section"
  | "listingId"
  | "postId"
  | "entry"
  | "channel"
  | "platform"
  | "campaign"
  | "device"
  | "locale"
  | "country"
  | "region"
  | "visitorDayHash"
  | "occurredAt"
>;

export type SearchEventInsert = Pick<
  SearchEventModel,
  | "tenantId"
  | "day"
  | "occurredAt"
  | "visitorDayHash"
  | "filtersKey"
  | "locale"
  | "operation"
  | "propertyType"
  | "locality"
  | "neighborhood"
  | "currency"
  | "priceMin"
  | "priceMax"
  | "rooms"
  | "bedrooms"
  | "resultCount"
>;

export type RejectionCounts = Partial<Record<MetricRejectionReason, number>>;

export interface MetricIngestRepository {
  /**
   * Serializa el chequeo de frecuencia y el registro de eventos de UN visitante (BUG-M6-06-1): toma un candado
   * transaccional (`pg_advisory_xact_lock`) por tenant + hash diario, que se libera al terminar la transaccion del
   * request. Dos lotes concurrentes del mismo visitante se ejecutan uno despues del otro (el segundo lee lo que el
   * primero ya confirmo). No bloquea a otros visitantes ni a otros tenants.
   */
  lockVisitor(tenantId: string, visitorDayHash: string): Promise<void>;
  /** Eventos del visitante (hash) del dia UTC `day` desde `since`: para la frecuencia y la deduplicacion. */
  recentVisitorEvents(
    tenantId: string,
    day: DayKey,
    visitorDayHash: string,
    since: Date,
  ): Promise<RecentVisitorEvent[]>;
  /** `filtersKey` de las busquedas del visitante desde `since`: deduplicacion de busquedas. */
  recentSearchKeys(
    tenantId: string,
    day: DayKey,
    visitorDayHash: string,
    since: Date,
  ): Promise<string[]>;
  insertEvents(rows: readonly MetricEventInsert[]): Promise<void>;
  insertSearch(row: SearchEventInsert): Promise<void>;
  /** Suma los rechazos al contador del dia UTC (`UPSERT`: una fila por tenant, dia y motivo). */
  recordRejections(tenantId: string, day: DayKey, counts: RejectionCounts): Promise<void>;
  /** Dominio del tenant (sin esquema) para no tomar un referrer interno como origen. */
  ownHosts(tenantId: string): Promise<string[]>;
  /** `Tenant.timezone`: el dia de los contadores de apariciones (D34) es el del calendario del tenant. */
  tenantTimezone(tenantId: string): Promise<string>;
  /**
   * D34: de `ids`, los que son publicaciones `published` DEL TENANT (el tenant sale del contexto, nunca de los ids). Una
   * publicacion de otro tenant, pausada, cerrada, en borrador o inexistente no vuelve.
   */
  publishedListingIds(tenantId: string, ids: readonly string[]): Promise<string[]>;
  /** D34: suma `count` apariciones por publicacion al contador del dia (`UPSERT` incremental, una fila por dia). */
  addImpressions(tenantId: string, day: DayKey, counts: ReadonlyMap<string, number>): Promise<void>;
}

export function createMetricIngestRepository(sequelize: Sequelize): MetricIngestRepository {
  return {
    async lockVisitor(tenantId, visitorDayHash) {
      await sequelize.query(`SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))`, {
        bind: [`metric-visitor:${tenantId}:${visitorDayHash}`],
        type: QueryTypes.SELECT,
        transaction: requireContext().transaction,
      });
    },

    async recentVisitorEvents(tenantId, day, visitorDayHash, since) {
      const rows = await MetricEventModel.findAll({
        where: { tenantId, day, visitorDayHash, occurredAt: { [Op.gte]: since } },
        attributes: ["eventType", "pageType", "section", "listingId", "postId", "occurredAt"],
        raw: true,
      });
      return rows as unknown as RecentVisitorEvent[];
    },

    async recentSearchKeys(tenantId, day, visitorDayHash, since) {
      const rows = await SearchEventModel.findAll({
        where: { tenantId, day, visitorDayHash, occurredAt: { [Op.gte]: since } },
        attributes: ["filtersKey"],
        raw: true,
      });
      return (rows as unknown as Array<{ filtersKey: string }>).map((row) => row.filtersKey);
    },

    async insertEvents(rows) {
      if (rows.length === 0) return;
      await MetricEventModel.bulkCreate(
        rows.map((row) => ({ ...row })),
        { returning: false },
      );
    },

    async insertSearch(row) {
      await SearchEventModel.create({ ...row });
    },

    async recordRejections(tenantId, day, counts) {
      const { transaction } = requireContext();
      for (const [reason, count] of Object.entries(counts) as Array<
        [MetricRejectionReason, number]
      >) {
        if (!count || count < 1) continue;
        await sequelize.query(
          `INSERT INTO "MetricRejection" ("tenantId", "day", "reason", "layer", "count")
           VALUES ($1::uuid, $2::date, $3, $4::smallint, $5::integer)
           ON CONFLICT ("tenantId", "day", "reason")
           DO UPDATE SET "count" = "MetricRejection"."count" + EXCLUDED."count", "updatedAt" = now()`,
          {
            bind: [tenantId, day, reason, METRIC_REJECTION_LAYER[reason], count],
            type: QueryTypes.INSERT,
            transaction,
          },
        );
      }
    },

    async tenantTimezone(tenantId) {
      const tenant = await TenantModel.findOne({
        where: { id: tenantId },
        attributes: ["timezone"],
      });
      return tenant?.timezone ?? "UTC";
    },

    async publishedListingIds(tenantId, ids) {
      if (ids.length === 0) return [];
      const rows = await ListingModel.findAll({
        where: { tenantId, id: { [Op.in]: [...ids] }, status: "published" },
        attributes: ["id"],
        raw: true,
      });
      return (rows as unknown as Array<{ id: string }>).map((row) => row.id);
    },

    async addImpressions(tenantId, day, counts) {
      if (counts.size === 0) return;
      const ids = [...counts.keys()];
      // Una sentencia: sin SELECT previo y sin carrera entre replicas (la fila se crea o se incrementa en la base).
      await sequelize.query(
        `INSERT INTO "ListingImpressionDay" ("tenantId", "listingId", "day", "count")
         SELECT $1::uuid, x."id", $2::date, x."n"
         FROM unnest($3::uuid[], $4::integer[]) AS x("id", "n")
         ON CONFLICT ("tenantId", "listingId", "day")
         DO UPDATE SET "count" = "ListingImpressionDay"."count" + EXCLUDED."count", "updatedAt" = now()`,
        {
          bind: [tenantId, day, ids, ids.map((id) => counts.get(id)!)],
          type: QueryTypes.INSERT,
          transaction: requireContext().transaction,
        },
      );
    },

    async ownHosts(tenantId) {
      const tenant = await TenantModel.findOne({
        where: { id: tenantId },
        attributes: ["domain", "siteUrl"],
      });
      const hosts: string[] = [];
      if (tenant?.domain) hosts.push(tenant.domain.toLowerCase());
      if (tenant?.siteUrl) {
        try {
          hosts.push(new URL(tenant.siteUrl).hostname.toLowerCase());
        } catch {
          // URL mal formada: se ignora (solo sirve para no contar el referrer propio).
        }
      }
      return hosts;
    },
  };
}
