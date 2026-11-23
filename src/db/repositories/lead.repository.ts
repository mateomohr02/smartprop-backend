import {
  LEAD_TABLE_COLUMNS,
  type LeadLostReason,
  type LeadSource,
  type LeadStatus,
  type TableFilters,
  type TableSort,
  type TrafficChannel,
  type TrafficPlatform,
  type VisitStatus,
} from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import { createBinder, createTableSql, type SqlDictionary } from "../table-query.sql.js";

/**
 * Acceso SQL del CRM: los listados del panel (bandeja de leads y proximas visitas) con sus uniones. SQL crudo
 * permitido solo aca. Todo corre en la transaccion del contexto (RLS filtra por tenant) y ademas lleva
 * `tenantId = $1` explicito, con el del contexto (nunca el del request). Nada del usuario se interpola: el
 * texto y los filtros viajan como parametros; lo unico que se compone son fragmentos fijos.
 */

export interface LeadSearchPlan {
  /** Texto libre: nombre (sin acentos), email o telefono del contacto. */
  q?: string | undefined;
  status?: LeadStatus | undefined;
  source?: LeadSource | undefined;
  channel?: TrafficChannel | undefined;
  lostReason?: LeadLostReason | undefined;
  listingId?: string | undefined;
  /** `unassigned` = sin agente; un id = ese agente. El "mis leads" lo resuelve el servicio con el usuario de la sesion. */
  assignee?: string | "unassigned" | undefined;
  /** `true` = solo los que nadie abrio (`seenAt` nulo). */
  unseen?: boolean | undefined;
  /** Dias del calendario de `timeZone`, ambos inclusive. */
  from?: string | undefined;
  to?: string | undefined;
  timeZone: string;
  /** D40: orden (1 a 3 campos de `LEAD_TABLE_COLUMNS`). */
  sorts: readonly TableSort[];
  /** D40: filtros por columna ya validados; se combinan con AND con los parametros anteriores. */
  filters: TableFilters<typeof LEAD_TABLE_COLUMNS>;
  limit: number;
  offset: number;
}

export interface LeadSearchRow {
  id: string;
  contactId: string;
  contactName: string;
  listingId: string | null;
  listingTitle: string | null;
  source: LeadSource;
  channel: TrafficChannel | null;
  platform: TrafficPlatform | null;
  campaign: string | null;
  assignedUserId: string | null;
  assignedUserName: string | null;
  status: LeadStatus;
  lostReason: LeadLostReason | null;
  seenAt: Date | null;
  firstResponseAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}

export interface VisitSearchPlan {
  status?: VisitStatus | undefined;
  leadId?: string | undefined;
  listingId?: string | undefined;
  agentId?: string | undefined;
  from?: string | undefined;
  to?: string | undefined;
  timeZone: string;
  order: "asc" | "desc";
  limit: number;
  offset: number;
}

export interface VisitSearchRow {
  id: string;
  leadId: string;
  contactId: string;
  contactName: string;
  listingId: string | null;
  listingTitle: string | null;
  agentId: string | null;
  agentName: string | null;
  status: VisitStatus;
  scheduledAt: Date;
  createdAt: Date;
}

/** Escapa nada: el texto va como parametro. Se queda solo con los digitos para buscar telefonos. */
const digitsOf = (text: string): string => text.replace(/\D/g, "");

/** Minimo de digitos para buscar por telefono (menos matchea casi cualquier numero). */
const MIN_PHONE_SEARCH_DIGITS = 3;

/** Arma el WHERE y los parametros de la bandeja (pura, probable sin base). `$1` es siempre el tenant. */
export function buildLeadFilter(
  tenantId: string,
  plan: LeadSearchPlan,
): { where: string; bind: unknown[] } {
  const bind: unknown[] = [tenantId];
  const param = (value: unknown, cast: string): string => {
    bind.push(value);
    return `$${String(bind.length)}::${cast}`;
  };
  const conditions = [`l."tenantId" = $1::uuid`];
  if (plan.status) conditions.push(`l."status" = ${param(plan.status, "text")}`);
  if (plan.source) conditions.push(`l."source" = ${param(plan.source, "text")}`);
  if (plan.channel) conditions.push(`l."channel" = ${param(plan.channel, "text")}`);
  if (plan.lostReason) conditions.push(`l."lostReason" = ${param(plan.lostReason, "text")}`);
  if (plan.listingId) conditions.push(`l."listingId" = ${param(plan.listingId, "uuid")}`);
  if (plan.assignee === "unassigned") conditions.push(`l."assignedUserId" IS NULL`);
  else if (plan.assignee) {
    conditions.push(`l."assignedUserId" = ${param(plan.assignee, "uuid")}`);
  }
  if (plan.unseen === true) conditions.push(`l."seenAt" IS NULL`);
  // Los dias son del calendario del tenant: [00:00 del primer dia, 00:00 del dia siguiente al ultimo).
  if (plan.from) {
    conditions.push(
      `l."createdAt" >= (${param(plan.from, "date")})::timestamp AT TIME ZONE ${param(plan.timeZone, "text")}`,
    );
  }
  if (plan.to) {
    conditions.push(
      `l."createdAt" < ((${param(plan.to, "date")}) + 1)::timestamp AT TIME ZONE ${param(plan.timeZone, "text")}`,
    );
  }
  if (plan.q) {
    const term = param(plan.q, "text");
    const checks = [
      `strpos(c."nameNorm", catalog_norm(${term})) > 0`,
      `strpos(c."emailNorm", lower(${term})) > 0`,
    ];
    const digits = digitsOf(plan.q);
    if (digits.length >= MIN_PHONE_SEARCH_DIGITS) {
      checks.push(`strpos(c."phoneE164", ${param(digits, "text")}) > 0`);
    }
    conditions.push(`(${checks.join(" OR ")})`);
  }
  return { where: conditions.join(" AND "), bind };
}

/** Arma el WHERE de la lista de visitas. `$1` es siempre el tenant. */
export function buildVisitFilter(
  tenantId: string,
  plan: VisitSearchPlan,
): { where: string; bind: unknown[] } {
  const bind: unknown[] = [tenantId];
  const param = (value: unknown, cast: string): string => {
    bind.push(value);
    return `$${String(bind.length)}::${cast}`;
  };
  const conditions = [`v."tenantId" = $1::uuid`];
  if (plan.status) conditions.push(`v."status" = ${param(plan.status, "text")}`);
  if (plan.leadId) conditions.push(`v."leadId" = ${param(plan.leadId, "uuid")}`);
  if (plan.listingId) conditions.push(`v."listingId" = ${param(plan.listingId, "uuid")}`);
  if (plan.agentId) conditions.push(`v."agentId" = ${param(plan.agentId, "uuid")}`);
  if (plan.from) {
    conditions.push(
      `v."scheduledAt" >= (${param(plan.from, "date")})::timestamp AT TIME ZONE ${param(plan.timeZone, "text")}`,
    );
  }
  if (plan.to) {
    conditions.push(
      `v."scheduledAt" < ((${param(plan.to, "date")}) + 1)::timestamp AT TIME ZONE ${param(plan.timeZone, "text")}`,
    );
  }
  return { where: conditions.join(" AND "), bind };
}

const LEAD_FROM = `
  FROM "Lead" l
  JOIN "Contact" c ON c."id" = l."contactId" AND c."tenantId" = l."tenantId"
  LEFT JOIN "User" u ON u."id" = l."assignedUserId" AND u."tenantId" = l."tenantId"`;

const VISIT_FROM = `
  FROM "Visit" v
  JOIN "Lead" l ON l."id" = v."leadId" AND l."tenantId" = v."tenantId"
  JOIN "Contact" c ON c."id" = l."contactId" AND c."tenantId" = l."tenantId"
  LEFT JOIN "User" u ON u."id" = v."agentId" AND u."tenantId" = v."tenantId"`;

/** Titulo de la publicacion: el del idioma por defecto si existe, si no el primero. */
const listingTitle = (listingColumn: string, tenantColumn: string): string => `
  (SELECT t."title" FROM "ListingTranslation" t
    WHERE t."listingId" = ${listingColumn} AND t."tenantId" = ${tenantColumn}
    ORDER BY (t."locale" = 'es') DESC, t."locale" LIMIT 1)`;

/**
 * D40: diccionario campo -> SQL de la bandeja de leads (P4). Solo columnas del lead (nunca el nombre, el email ni el
 * telefono del contacto: se buscan con `q`). `assignedUser` y `listing` filtran por UUID dentro del tenant: un id de
 * otro tenant no existe para esta consulta (RLS + `tenantId = $1`), no devuelve filas ni revela nada.
 */
export const LEAD_SQL_COLUMNS: SqlDictionary = {
  status: { expr: `l."status"` },
  source: { expr: `l."source"` },
  channel: { expr: `l."channel"` },
  platform: { expr: `l."platform"` },
  campaign: { expr: `l."campaign"`, sortExpr: `catalog_norm(l."campaign")` },
  lostReason: { expr: `l."lostReason"` },
  assignedUser: { expr: `l."assignedUserId"` },
  listing: { expr: `l."listingId"` },
  createdAt: { expr: `l."createdAt"` },
  updatedAt: { expr: `l."updatedAt"` },
  firstResponseAt: { expr: `l."firstResponseAt"` },
};

export interface LeadSearchSql {
  countSql: string;
  countBind: unknown[];
  rowsSql: string;
  rowsBind: unknown[];
}

/** Arma las dos consultas de la bandeja (pura, probable sin base): filtros anteriores + filtros por columna + orden. */
export function buildLeadSearch(tenantId: string, plan: LeadSearchPlan): LeadSearchSql {
  const base = buildLeadFilter(tenantId, plan);
  const { bind, param } = createBinder(base.bind);
  const table = createTableSql({
    columns: LEAD_TABLE_COLUMNS,
    dictionary: LEAD_SQL_COLUMNS,
    param,
    bind,
    timeZone: plan.timeZone,
  });
  const conditions = table.filters(plan.filters);
  const countBind = bind.slice();
  const orderBy = table.order(plan.sorts, `l."id"`);
  const where = [base.where, ...conditions].join(" AND ");
  return {
    countSql: `SELECT count(*)::text AS total ${LEAD_FROM} WHERE ${where}`,
    countBind,
    rowsSql: `SELECT l."id", l."contactId", c."name" AS "contactName", l."listingId",
                ${listingTitle('l."listingId"', 'l."tenantId"')} AS "listingTitle",
                l."source", l."channel", l."platform", l."campaign", l."assignedUserId",
                u."name" AS "assignedUserName", l."status", l."lostReason", l."seenAt",
                l."firstResponseAt", l."createdAt", l."updatedAt"
         ${LEAD_FROM}
         WHERE ${where}
         ORDER BY ${orderBy}
         LIMIT ${String(Math.trunc(plan.limit))} OFFSET ${String(Math.trunc(plan.offset))}`,
    rowsBind: bind,
  };
}

export function createLeadRepository(sequelize: Sequelize) {
  const query = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });

  return {
    /** Una pagina de la bandeja de leads y el total con los mismos filtros. */
    async searchLeads(plan: LeadSearchPlan): Promise<{ rows: LeadSearchRow[]; total: number }> {
      const built = buildLeadSearch(requireTenantId(), plan);
      const total = await query<{ total: string }>(built.countSql, built.countBind);
      const rows = await query<LeadSearchRow>(built.rowsSql, built.rowsBind);
      return { rows, total: Number(total[0]?.total ?? 0) };
    },

    /** Una pagina de visitas (con lead, contacto, publicacion y agente) y el total. */
    async searchVisits(plan: VisitSearchPlan): Promise<{ rows: VisitSearchRow[]; total: number }> {
      const { where, bind } = buildVisitFilter(requireTenantId(), plan);
      const direction = plan.order === "asc" ? "ASC" : "DESC";
      const total = await query<{ total: string }>(
        `SELECT count(*)::text AS total ${VISIT_FROM} WHERE ${where}`,
        bind,
      );
      const rows = await query<VisitSearchRow>(
        `SELECT v."id", v."leadId", l."contactId", c."name" AS "contactName", v."listingId",
                ${listingTitle('v."listingId"', 'v."tenantId"')} AS "listingTitle",
                v."agentId", u."name" AS "agentName", v."status", v."scheduledAt", v."createdAt"
         ${VISIT_FROM}
         WHERE ${where}
         ORDER BY v."scheduledAt" ${direction}, v."id"
         LIMIT ${String(plan.limit)} OFFSET ${String(plan.offset)}`,
        bind,
      );
      return { rows, total: Number(total[0]?.total ?? 0) };
    },
  };
}

export type LeadRepository = ReturnType<typeof createLeadRepository>;
