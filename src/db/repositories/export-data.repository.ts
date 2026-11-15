import type { ExportDataset } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext } from "../../shared/tenancy/index.js";

export interface DatasetTable {
  headers: string[];
  rows: Array<Array<string | number | boolean | Date | null>>;
}

/**
 * Consultas de la exportacion a pedido (M8-04). Corren SIEMPRE en el contexto de UN tenant (la transaccion del job, con
 * `app.tenant_id` fijado) y cada una filtra explicitamente `WHERE "tenantId" = $1`: dos barreras (la consulta y RLS) para que
 * jamas salga una fila de otro tenant. Solo columnas de negocio acotadas; el contenido de los posts, los hashes y los
 * secretos no se exportan. Los leads incluyen el contacto (nombre, email, telefono): es el dato que el tenant pide llevarse.
 */
const QUERIES: Record<ExportDataset, { headers: string[]; sql: string }> = {
  properties: {
    headers: ["id", "direccion", "dormitorios", "banos", "m2_cubiertos", "m2_totales", "creada"],
    sql: `SELECT "id", "address", "bedrooms", "bathrooms", "coveredM2", "totalM2", "createdAt"
            FROM "Property" WHERE "tenantId" = $1 ORDER BY "createdAt", "id" LIMIT $2`,
  },
  listings: {
    headers: ["id", "inmueble", "operacion", "estado", "precio", "moneda", "publicada", "creada"],
    sql: `SELECT "id", "propertyId", "operation", "status", "priceAmount", "priceCurrency", "publishedAt", "createdAt"
            FROM "Listing" WHERE "tenantId" = $1 ORDER BY "createdAt", "id" LIMIT $2`,
  },
  leads: {
    headers: ["id", "estado", "origen", "canal", "creada", "contacto", "email", "telefono"],
    sql: `SELECT l."id", l."status", l."source", l."channel", l."createdAt", c."name", c."emailNorm", c."phoneE164"
            FROM "Lead" l JOIN "Contact" c ON c."id" = l."contactId" AND c."tenantId" = l."tenantId"
           WHERE l."tenantId" = $1 ORDER BY l."createdAt", l."id" LIMIT $2`,
  },
  posts: {
    headers: ["id", "estado", "publicada", "idioma", "slug", "titulo"],
    sql: `SELECT p."id", p."status", p."publishedAt", t."locale", t."slug", t."title"
            FROM "Post" p LEFT JOIN "PostTranslation" t ON t."postId" = p."id" AND t."tenantId" = p."tenantId"
           WHERE p."tenantId" = $1 ORDER BY p."createdAt", p."id", t."locale" LIMIT $2`,
  },
};

export function createExportDataRepository(sequelize: Sequelize) {
  return {
    /** Filas del conjunto del tenant del contexto, hasta `limit`. Solo dentro de `withTenantContext`. */
    async load(dataset: ExportDataset, tenantId: string, limit: number): Promise<DatasetTable> {
      const { transaction } = requireContext();
      const query = QUERIES[dataset];
      const rows = await sequelize.query<Record<string, string | number | boolean | Date | null>>(
        query.sql,
        { bind: [tenantId, limit], type: QueryTypes.SELECT, transaction },
      );
      return { headers: query.headers, rows: rows.map((row) => Object.values(row)) };
    },
  };
}

export type ExportDataRepository = ReturnType<typeof createExportDataRepository>;
