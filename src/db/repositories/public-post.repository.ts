import type { ListingLocale, PostStatus, TranslationStatus } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";

/**
 * Acceso SQL de las rutas PUBLICAS del blog (M7-02). SQL crudo permitido solo aca. Todo corre en la transaccion del
 * contexto (RLS filtra por tenant) y ademas lleva `tenantId = $1` explicito con el del contexto (nunca el del request).
 * Nada del visitante se interpola: locale y slug viajan como parametros.
 *
 * Reglas de privacidad que viven AQUI (la base nunca entrega lo que el visitante no puede ver):
 *  - Solo notas `published` con traduccion publica en el idioma pedido (principal, o `approved`).
 *  - NUNCA se selecciona `authorId` ni ningun dato del autor, ni `tenantId`.
 */

/** Traduccion publica: el idioma principal no pasa por aprobacion; cualquier otro, solo si es `approved`. */
const PUBLIC_TRANSLATION = `(t."locale" = $3::text OR t."status" = 'approved')`;

export interface PublicPostFilter {
  /** Idioma pedido (ya validado como habilitado por el servicio). */
  locale: ListingLocale;
  /** Idioma principal del sitio: la traduccion en ese idioma no necesita aprobacion. */
  defaultLocale: ListingLocale;
}

/** Fila de la lista publica: una nota con su traduccion en el idioma pedido. */
export interface PublicPostCardRow {
  id: string;
  slug: string;
  title: string;
  excerpt: string;
  coverCloudinaryId: string | null;
  /** Texto alternativo de la portada en el idioma pedido (puede faltar: el servicio cae al principal). */
  coverAlt: string | null;
  /** Texto alternativo de la portada en el idioma principal (respaldo). */
  mainCoverAlt: string | null;
  /** Documento guardado (ya normalizado al escribir); el servicio lo vuelve a validar al armar el DTO. */
  contentJson: unknown;
  publishedAt: Date;
}

export interface PostByUrlRow {
  id: string;
  status: PostStatus;
}

export interface PostTranslationRefRow {
  locale: ListingLocale;
  status: TranslationStatus;
  slug: string;
  title: string;
}

export interface PublicPostDetailRow {
  id: string;
  coverCloudinaryId: string | null;
  publishedAt: Date;
  updatedAt: Date;
  slug: string;
  title: string;
  excerpt: string;
  metaTitle: string | null;
  metaDescription: string | null;
  coverAlt: string | null;
  mainCoverAlt: string | null;
  contentJson: unknown;
}

export interface PostSitemapRow {
  id: string;
  updatedAt: Date;
  locale: ListingLocale;
  status: TranslationStatus;
  slug: string;
  title: string;
}

/** Tope del sitemap (el protocolo admite 50.000 URLs por archivo). */
export const SITEMAP_MAX_POSTS = 5_000;

export function createPublicPostRepository(sequelize: Sequelize) {
  const query = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });

  const FROM = `
    FROM "Post" p
    JOIN "PostTranslation" t ON t."postId" = p."id" AND t."tenantId" = p."tenantId"`;
  const MAIN_ALT = `(SELECT m."coverAlt" FROM "PostTranslation" m
                      WHERE m."postId" = p."id" AND m."tenantId" = p."tenantId" AND m."locale" = $3::text)`;

  return {
    /** Una pagina de la lista publica (mas recientes primero) y el total. */
    async searchCards(
      filter: PublicPostFilter,
      options: { limit: number; offset: number },
    ): Promise<{ rows: PublicPostCardRow[]; total: number }> {
      const bind = [requireTenantId(), filter.locale, filter.defaultLocale];
      const where = `p."tenantId" = $1::uuid AND p."status" = 'published' AND t."locale" = $2::text AND ${PUBLIC_TRANSLATION}`;
      const total = await query<{ total: string }>(
        `SELECT count(*)::text AS total ${FROM} WHERE ${where}`,
        bind,
      );
      const rows = await query<PublicPostCardRow>(
        `SELECT p."id", t."slug", t."title", t."excerpt", p."coverCloudinaryId", t."coverAlt",
                ${MAIN_ALT} AS "mainCoverAlt", t."contentJson", p."publishedAt"
         ${FROM}
         WHERE ${where}
         ORDER BY p."publishedAt" DESC, p."id"
         LIMIT ${String(Math.trunc(options.limit))} OFFSET ${String(Math.trunc(options.offset))}`,
        bind,
      );
      return { rows, total: Number(total[0]?.total ?? 0) };
    },

    /** Nota (cualquier estado) que tiene ese slug en ese idioma. La unicidad es por tenant + idioma + slug. */
    async findByUrl(locale: ListingLocale, slug: string): Promise<PostByUrlRow | null> {
      const rows = await query<PostByUrlRow>(
        `SELECT p."id", p."status"
         FROM "PostTranslation" t
         JOIN "Post" p ON p."id" = t."postId" AND p."tenantId" = t."tenantId"
         WHERE t."tenantId" = $1::uuid AND t."locale" = $2::text AND t."slug" = $3::text
         LIMIT 1`,
        [requireTenantId(), locale, slug],
      );
      return rows[0] ?? null;
    },

    /** Idioma, estado, slug y titulo de todas las traducciones de una nota (sin contenido): el servicio decide cuales son publicas. */
    async translationRefs(postId: string): Promise<PostTranslationRefRow[]> {
      return query<PostTranslationRefRow>(
        `SELECT t."locale", t."status", t."slug", t."title"
         FROM "PostTranslation" t
         WHERE t."tenantId" = $1::uuid AND t."postId" = $2::uuid
         ORDER BY t."locale"`,
        [requireTenantId(), postId],
      );
    },

    /** Datos del detalle de UNA nota en UN idioma. `defaultLocale` es el idioma principal (respaldo del texto alternativo). */
    async detail(
      postId: string,
      locale: ListingLocale,
      defaultLocale: ListingLocale,
    ): Promise<PublicPostDetailRow | null> {
      const rows = await query<PublicPostDetailRow>(
        `SELECT p."id", p."coverCloudinaryId", p."publishedAt", p."updatedAt", t."slug", t."title", t."excerpt",
                t."metaTitle", t."metaDescription", t."coverAlt", ${MAIN_ALT} AS "mainCoverAlt", t."contentJson"
         ${FROM}
         WHERE p."tenantId" = $1::uuid AND p."id" = $4::uuid AND t."locale" = $2::text AND p."status" = 'published'`,
        [requireTenantId(), locale, defaultLocale, postId],
      );
      return rows[0] ?? null;
    },

    /** Ids de las publicaciones que la nota menciona (`PostListing`). */
    async mentionedListingIds(postId: string): Promise<string[]> {
      const rows = await query<{ listingId: string }>(
        `SELECT "listingId" FROM "PostListing"
         WHERE "tenantId" = $1::uuid AND "postId" = $2::uuid
         ORDER BY "createdAt", "listingId"`,
        [requireTenantId(), postId],
      );
      return rows.map((row) => row.listingId);
    },

    /** Notas `published` con todas sus traducciones, mas recientes primero (el servicio filtra las publicas). */
    async sitemapRows(): Promise<PostSitemapRow[]> {
      return query<PostSitemapRow>(
        `SELECT x."id", x."updatedAt", t."locale", t."status", t."slug", t."title"
         FROM (
           SELECT q."id", q."tenantId", q."updatedAt" FROM "Post" q
           WHERE q."tenantId" = $1::uuid AND q."status" = 'published'
           ORDER BY q."updatedAt" DESC, q."id" LIMIT ${String(SITEMAP_MAX_POSTS)}
         ) x
         JOIN "PostTranslation" t ON t."postId" = x."id" AND t."tenantId" = x."tenantId"
         ORDER BY x."updatedAt" DESC, x."id", t."locale"`,
        [requireTenantId()],
      );
    },
  };
}

export type PublicPostRepository = ReturnType<typeof createPublicPostRepository>;
