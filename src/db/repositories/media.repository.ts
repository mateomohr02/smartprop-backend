import type { AltByLocale, MediaType } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";

/**
 * Acceso SQL de los medios de un inmueble (M3-04). SQL crudo permitido solo aca. TODO corre en la
 * transaccion del contexto del request (`app.tenant_id` fijado: RLS filtra) y ADEMAS cada sentencia filtra
 * por el `tenantId` del contexto y por el `propertyId`: un medio solo se alcanza a traves de SU inmueble.
 * Ninguna consulta interpola datos del request: todo viaja como parametro `$n`.
 */

export interface MediaRow {
  id: string;
  propertyId: string;
  type: MediaType;
  cloudinaryId: string;
  position: number;
  altByLocale: AltByLocale;
  createdAt: Date;
}

export interface InsertMediaInput {
  propertyId: string;
  type: MediaType;
  cloudinaryId: string;
  altByLocale: AltByLocale;
}

export interface MediaRepository {
  /** El inmueble existe en el tenant del contexto (sin bloquearlo). */
  propertyExists(propertyId: string): Promise<boolean>;
  /**
   * Bloquea la fila del inmueble (`FOR NO KEY UPDATE`) hasta el fin de la transaccion: serializa los
   * cambios de medios del mismo inmueble (posiciones, tope, duplicados). `false` si no existe.
   */
  lockProperty(propertyId: string): Promise<boolean>;
  listMedia(propertyId: string): Promise<MediaRow[]>;
  findMedia(propertyId: string, mediaId: string): Promise<MediaRow | null>;
  /** Agrega al final (`position` = maximo + 1). Llamar con el inmueble bloqueado. */
  insertMedia(input: InsertMediaInput): Promise<MediaRow>;
  updateAlt(propertyId: string, mediaId: string, alt: AltByLocale): Promise<MediaRow | null>;
  /** Un solo UPDATE: la posicion de cada id es su indice. El unico diferible se verifica al final. */
  reorder(propertyId: string, mediaIds: readonly string[]): Promise<void>;
  deleteMedia(propertyId: string, mediaId: string): Promise<boolean>;
  /** Deja las posiciones en 0..n-1 sin huecos, conservando el orden. */
  compactPositions(propertyId: string): Promise<void>;
  /** El inmueble tiene al menos una publicacion `published` (el sitio la muestra: hay que revalidar). */
  hasPublishedListing(propertyId: string): Promise<boolean>;
}

const COLUMNS = `"id", "propertyId", "type", "cloudinaryId", "position", "altByLocale", "createdAt"`;

export function createMediaRepository(sequelize: Sequelize): MediaRepository {
  const select = async <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });

  return {
    async propertyExists(propertyId) {
      const rows = await select(
        `SELECT 1 AS "one" FROM "Property" WHERE "id" = $1 AND "tenantId" = $2`,
        [propertyId, requireTenantId()],
      );
      return rows.length > 0;
    },

    async lockProperty(propertyId) {
      const rows = await select(
        `SELECT 1 AS "one" FROM "Property" WHERE "id" = $1 AND "tenantId" = $2 FOR NO KEY UPDATE`,
        [propertyId, requireTenantId()],
      );
      return rows.length > 0;
    },

    async listMedia(propertyId) {
      return select<MediaRow>(
        `SELECT ${COLUMNS} FROM "PropertyMedia"
         WHERE "propertyId" = $1 AND "tenantId" = $2 ORDER BY "position"`,
        [propertyId, requireTenantId()],
      );
    },

    async findMedia(propertyId, mediaId) {
      const rows = await select<MediaRow>(
        `SELECT ${COLUMNS} FROM "PropertyMedia"
         WHERE "id" = $1 AND "propertyId" = $2 AND "tenantId" = $3`,
        [mediaId, propertyId, requireTenantId()],
      );
      return rows[0] ?? null;
    },

    async insertMedia(input) {
      const tenantId = requireTenantId();
      const rows = await select<MediaRow>(
        `INSERT INTO "PropertyMedia" ("tenantId", "propertyId", "type", "cloudinaryId", "position", "altByLocale")
         VALUES ($1, $2, $3, $4,
           COALESCE((SELECT MAX("position") + 1 FROM "PropertyMedia" WHERE "propertyId" = $2 AND "tenantId" = $1), 0),
           $5::jsonb)
         RETURNING ${COLUMNS}`,
        [
          tenantId,
          input.propertyId,
          input.type,
          input.cloudinaryId,
          JSON.stringify(input.altByLocale),
        ],
      );
      return rows[0]!;
    },

    async updateAlt(propertyId, mediaId, alt) {
      const rows = await select<MediaRow>(
        `UPDATE "PropertyMedia" SET "altByLocale" = $1::jsonb, "updatedAt" = now()
         WHERE "id" = $2 AND "propertyId" = $3 AND "tenantId" = $4
         RETURNING ${COLUMNS}`,
        [JSON.stringify(alt), mediaId, propertyId, requireTenantId()],
      );
      return rows[0] ?? null;
    },

    async reorder(propertyId, mediaIds) {
      await select(
        `UPDATE "PropertyMedia" AS m SET "position" = v.ord - 1, "updatedAt" = now()
         FROM unnest($1::uuid[]) WITH ORDINALITY AS v(id, ord)
         WHERE m."id" = v.id AND m."propertyId" = $2 AND m."tenantId" = $3
         RETURNING m."id"`,
        [mediaIds, propertyId, requireTenantId()],
      );
    },

    async deleteMedia(propertyId, mediaId) {
      const rows = await select(
        `DELETE FROM "PropertyMedia" WHERE "id" = $1 AND "propertyId" = $2 AND "tenantId" = $3
         RETURNING "id"`,
        [mediaId, propertyId, requireTenantId()],
      );
      return rows.length > 0;
    },

    async compactPositions(propertyId) {
      await select(
        `UPDATE "PropertyMedia" AS m SET "position" = r.rn - 1
         FROM (
           SELECT "id", row_number() OVER (ORDER BY "position") AS rn
           FROM "PropertyMedia" WHERE "propertyId" = $1 AND "tenantId" = $2
         ) AS r
         WHERE m."id" = r."id" AND m."position" <> r.rn - 1
         RETURNING m."id"`,
        [propertyId, requireTenantId()],
      );
    },

    async hasPublishedListing(propertyId) {
      const rows = await select(
        `SELECT 1 AS "one" FROM "Listing"
         WHERE "propertyId" = $1 AND "tenantId" = $2 AND "status" = 'published' LIMIT 1`,
        [propertyId, requireTenantId()],
      );
      return rows.length > 0;
    },
  };
}
