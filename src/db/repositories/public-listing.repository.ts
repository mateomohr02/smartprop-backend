import type {
  CatalogSlug,
  ListingLocale,
  ListingOperation,
  ListingSort,
  ListingStatus,
  PriceCurrency,
  TranslationStatus,
} from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import { listingViewsSubquery, type OpenWindow } from "./metric-aggregate.sql.js";

/**
 * Acceso SQL de las rutas PUBLICAS del sitio (M4-02). SQL crudo permitido solo aca (y en el resto de
 * `src/db`). Todo corre en la transaccion del contexto (RLS filtra por tenant) y ademas lleva `tenantId = $1`
 * explicito con el del contexto (nunca el del request). Nada del visitante se interpola: slugs, monedas y
 * numeros viajan como parametros; lo unico que se compone son fragmentos fijos.
 *
 * Reglas de privacidad que viven AQUI (la base nunca entrega lo que el visitante no puede ver):
 *  - `priceVisible = false`: el monto y la moneda salen como NULL desde la consulta, y esa publicacion NO
 *    participa de ningun filtro ni orden por precio (ni siquiera de `currency`): si no, un visitante
 *    deduciria el monto oculto por biseccion (RN-06, `listing-filters.ts`).
 *  - Solo `published` con traduccion publica en el idioma pedido (principal, o `approved`).
 *  - Las consultas del listado y del mapa no seleccionan la direccion; el mapa y el detalle traen las
 *    coordenadas reales solo para que el servicio las desplace (o no) segun `showExactLocation`.
 *  - Nunca se seleccionan `agentId`, ids de medios, ids de usuario ni datos de leads.
 */

/** Traduccion publica: el idioma principal no pasa por aprobacion; cualquier otro, solo si es `approved`. */
const PUBLIC_TRANSLATION = `(t."locale" = $3::text OR t."status" = 'approved')`;

const FROM = `
  FROM "Listing" l
  JOIN "Property" p ON p."id" = l."propertyId" AND p."tenantId" = l."tenantId"
  JOIN "PropertyType" pt ON pt."id" = p."propertyTypeId"
  JOIN "ListingTranslation" t ON t."listingId" = l."id" AND t."tenantId" = l."tenantId"
  LEFT JOIN "Locality" loc ON loc."id" = p."localityId"
  LEFT JOIN "Neighborhood" nb ON nb."id" = p."neighborhoodId"`;

/** Monto y moneda SOLO si el precio es publico: para un precio oculto la base devuelve NULL. */
const VISIBLE_AMOUNT = `CASE WHEN l."priceVisible" THEN l."priceAmount" END`;
const VISIBLE_CURRENCY = `CASE WHEN l."priceVisible" THEN l."priceCurrency" END`;

export interface PublicListingFilter {
  /** Idioma pedido (ya validado como habilitado por el servicio). */
  locale: ListingLocale;
  /** Idioma principal del sitio: la traduccion en ese idioma no necesita aprobacion. */
  defaultLocale: ListingLocale;
  operation?: ListingOperation | undefined;
  propertyType?: CatalogSlug | undefined;
  localityId?: string | undefined;
  neighborhood?: CatalogSlug | undefined;
  currency?: PriceCurrency | undefined;
  /** Unidad minima de `currency`. */
  priceMin?: number | undefined;
  priceMax?: number | undefined;
  rooms?: number | undefined;
  bedrooms?: number | undefined;
  /** D32: slugs del catalogo global de comodidades; la publicacion debe tener TODAS (inmueble con todas). */
  amenities?: readonly string[] | undefined;
  /** D32: minimo de banos. */
  bathrooms?: number | undefined;
  /** D32: superficie total minima (m2). */
  totalM2Min?: number | undefined;
  /** D32: expensas maximas en ARS, unidad minima (centavos). Sin expensas cargadas: no cumple. */
  expensesMax?: number | undefined;
  /** D32: `true` = solo con financiacion. */
  financing?: boolean | undefined;
  featured?: boolean | undefined;
  /** Solo estas publicaciones (las que menciona una nota del blog, M7-02). Siguen valiendo todas las reglas de visibilidad. */
  ids?: readonly string[] | undefined;
}

/** Arma el WHERE y los parametros (pura, probable sin base). `$1` tenant, `$2` idioma, `$3` idioma principal. */
export function buildPublicListingFilter(
  tenantId: string,
  filter: PublicListingFilter,
): { where: string; bind: unknown[] } {
  const bind: unknown[] = [tenantId, filter.locale, filter.defaultLocale];
  const param = (value: unknown, cast: string): string => {
    bind.push(value);
    return `$${String(bind.length)}::${cast}`;
  };
  const conditions = [
    `l."tenantId" = $1::uuid`,
    `l."status" = 'published'`,
    `t."locale" = $2::text`,
    PUBLIC_TRANSLATION,
  ];
  if (filter.ids) conditions.push(`l."id" = ANY(${param([...filter.ids], "uuid[]")})`);
  if (filter.operation) conditions.push(`l."operation" = ${param(filter.operation, "text")}`);
  if (filter.propertyType) conditions.push(`pt."slug" = ${param(filter.propertyType, "text")}`);
  if (filter.localityId) conditions.push(`p."localityId" = ${param(filter.localityId, "uuid")}`);
  if (filter.neighborhood) conditions.push(`nb."slug" = ${param(filter.neighborhood, "text")}`);
  if (filter.rooms !== undefined) conditions.push(`p."rooms" >= ${param(filter.rooms, "integer")}`);
  if (filter.bedrooms !== undefined) {
    conditions.push(`p."bedrooms" >= ${param(filter.bedrooms, "integer")}`);
  }
  if (filter.bathrooms !== undefined) {
    conditions.push(`p."bathrooms" >= ${param(filter.bathrooms, "integer")}`);
  }
  if (filter.totalM2Min !== undefined) {
    conditions.push(`p."totalM2" >= ${param(filter.totalM2Min, "integer")}`);
  }
  if (filter.expensesMax !== undefined) {
    conditions.push(`l."expensesAmountArs" <= ${param(filter.expensesMax, "bigint")}`);
  }
  if (filter.financing === true) conditions.push(`l."financingAvailable" = true`);
  if (filter.amenities && filter.amenities.length > 0) {
    // D32: se exigen TODAS. Subconsulta por (tenantId, propertyId) sobre `PropertyAmenity` (indexada) con HAVING: el
    // inmueble debe tener tantas comodidades distintas pedidas como slugs pidio el visitante (un slug inexistente
    // en el catalogo hace que nadie cumpla: 0 resultados).
    const slugs = [...new Set(filter.amenities)];
    conditions.push(
      `p."id" IN (
         SELECT pa."propertyId" FROM "PropertyAmenity" pa
         JOIN "Amenity" a ON a."id" = pa."amenityId"
         WHERE pa."tenantId" = $1::uuid AND a."slug" = ANY(${param(slugs, "text[]")})
         GROUP BY pa."propertyId"
         HAVING count(DISTINCT a."slug") = ${param(slugs.length, "integer")}
       )`,
    );
  }
  if (filter.featured !== undefined) {
    conditions.push(`l."isFeatured" = ${param(filter.featured, "boolean")}`);
  }
  if (filter.currency) {
    // Cualquier consulta por moneda (o precio) deja afuera los precios ocultos: ver cabecera.
    conditions.push(
      `l."priceVisible" = true`,
      `l."priceCurrency" = ${param(filter.currency, "text")}`,
    );
    if (filter.priceMin !== undefined) {
      conditions.push(`l."priceAmount" >= ${param(filter.priceMin, "bigint")}`);
    }
    if (filter.priceMax !== undefined) {
      conditions.push(`l."priceAmount" <= ${param(filter.priceMax, "bigint")}`);
    }
  }
  return { where: conditions.join(" AND "), bind };
}

/** Orden "recientes": el del mapa y el de las publicaciones que menciona una nota (sin destacadas primero). */
const RECENT_ORDER = `l."publishedAt" DESC NULLS LAST, l."id"`;

/** Alias de la union con las vistas de 30 dias (`popularityJoin`) que el orden `popular` necesita. */
export const POPULARITY_ALIAS = "vw";

/**
 * Orden del listado (D41). Las DESTACADAS van SIEMPRE primero, en cualquier orden; el orden elegido se aplica dentro
 * de las destacadas y dentro del resto.
 *  - `recent`: mas recientes primero.
 *  - `popular`: vistas del detalle de los ultimos 30 dias (union `vw`, ver `popularityJoin`), desempate por mas
 *    reciente. NO exige moneda.
 *  - `price_*`: con moneda, solo esa (y solo precios visibles, ver arriba); sin moneda, destacadas primero, luego USD
 *    y despues ARS, monto dentro de cada grupo (nunca se convierte) y los de precio oculto al final.
 */
export function publicListingOrder(sort: ListingSort, currency: PriceCurrency | undefined): string {
  const featured = `l."isFeatured" DESC`;
  if (sort === "popular") {
    return `${featured}, COALESCE(${POPULARITY_ALIAS}."n", 0) DESC, ${RECENT_ORDER}`;
  }
  if (sort === "recent") return `${featured}, ${RECENT_ORDER}`;
  const direction = sort === "price_asc" ? "ASC" : "DESC";
  // Con moneda elegida: solo esa (el filtro ya dejo afuera los precios ocultos).
  if (currency) return `${featured}, l."priceAmount" ${direction}, ${RECENT_ORDER}`;
  // Sin moneda: se agrupa por moneda (USD primero, despues ARS), SIN convertir (D7), y se ordena por monto dentro de cada
  // grupo. Los de precio oculto van despues de todos los grupos (de su particion de destacadas), ordenados por fecha: ni
  // su monto ni su moneda se pueden deducir por la posicion.
  return `${featured}, (CASE WHEN l."priceVisible" THEN 0 ELSE 1 END),
    (CASE WHEN l."priceVisible" THEN (CASE l."priceCurrency" WHEN 'USD' THEN 0 ELSE 1 END) END),
    (CASE WHEN l."priceVisible" THEN l."priceAmount" END) ${direction} NULLS LAST, ${RECENT_ORDER}`;
}

/** Ventana de popularidad (D41): dias de `Tenant.timezone` y dias abiertos que se agregan en vivo (mismo SQL del resumen). */
export interface PopularityWindow {
  from: string;
  to: string;
  open: readonly OpenWindow[];
}

/**
 * Union con las vistas del detalle (`property_view`) de la ventana, por publicacion: dias cerrados del resumen mas dias
 * abiertos en vivo, con el MISMO SQL compartido del panel (paridad). Agrega sus parametros a `bind` (que ya trae el
 * tenant en `$1`); se usa solo con el orden `popular`.
 */
export function popularityJoin(window: PopularityWindow, bind: unknown[]): string {
  const param = (value: unknown, cast: string): string => {
    bind.push(value);
    return `$${String(bind.length)}::${cast}`;
  };
  return `LEFT JOIN ${listingViewsSubquery(window.open, bind, {
    tenant: "$1",
    from: param(window.from, "date"),
    to: param(window.to, "date"),
  })} ${POPULARITY_ALIAS} ON ${POPULARITY_ALIAS}."listingId" = l."id"`;
}

export interface PublicMediaRow {
  type: "image" | "video" | "floorplan";
  cloudinaryId: string;
  position: number;
  altByLocale: Partial<Record<ListingLocale, string>>;
}

export interface PublicCardRow {
  id: string;
  operation: ListingOperation;
  slug: string;
  title: string;
  priceAmount: number | null;
  priceCurrency: PriceCurrency | null;
  propertyTypeName: string;
  propertyTypeSlug: string;
  localityId: string | null;
  neighborhoodName: string | null;
  neighborhoodSlug: string | null;
  coveredM2: number | null;
  totalM2: number | null;
  rooms: number | null;
  bedrooms: number | null;
  bathrooms: number | null;
  /** D32: expensas en ARS (unidad minima); se muestran aunque el precio este oculto. */
  expensesAmountArs: number | null;
  financingAvailable: boolean;
  isFeatured: boolean;
  cover: PublicMediaRow | null;
}

export interface PublicMapRow {
  id: string;
  operation: ListingOperation;
  slug: string;
  title: string;
  priceAmount: number | null;
  priceCurrency: PriceCurrency | null;
  propertyId: string;
  lat: number;
  lng: number;
  showExactLocation: boolean;
  thumbnail: PublicMediaRow | null;
}

/** Localidad con publicaciones activas del tenant (para el slug publico y el filtro "Ubicacion"). */
export interface ActiveLocalityRow {
  localityId: string;
  slug: string;
  name: string;
  provinceSlug: string;
  provinceName: string;
  departmentSlug: string;
}

export interface LocationCountRow {
  localityId: string;
  neighborhoodSlug: string | null;
  neighborhoodName: string | null;
  count: number;
}

export interface TranslationRow {
  locale: ListingLocale;
  status: TranslationStatus;
  slug: string;
  title: string;
  description: string;
  updatedAt: Date;
}

export interface ListingByUrlRow {
  id: string;
  status: ListingStatus;
}

export interface PublicDetailRow {
  id: string;
  propertyId: string;
  operation: ListingOperation;
  priceAmount: number | null;
  priceCurrency: PriceCurrency | null;
  expensesAmountArs: number | null;
  financingAvailable: boolean;
  financingDetail: string | null;
  isFeatured: boolean;
  publishedAt: Date | null;
  updatedAt: Date;
  propertyTypeName: string;
  propertyTypeSlug: string;
  localityId: string | null;
  neighborhoodName: string | null;
  neighborhoodSlug: string | null;
  address: string;
  lat: number | null;
  lng: number | null;
  showExactLocation: boolean;
  coveredM2: number | null;
  totalM2: number | null;
  rooms: number | null;
  bedrooms: number | null;
  bathrooms: number | null;
  ageYears: number | null;
  condition: string | null;
}

export interface SitemapRow {
  id: string;
  operation: ListingOperation;
  updatedAt: Date;
  locale: ListingLocale;
  status: TranslationStatus;
  slug: string;
  title: string;
}

/** Tope del sitemap (el protocolo admite 50.000 URLs por archivo). */
export const SITEMAP_MAX_LISTINGS = 5_000;

const toNumber = (value: unknown): number | null =>
  value === null || value === undefined ? null : Number(value);

interface RawMedia {
  mediaType: string | null;
  mediaCloudinaryId: string | null;
  mediaPosition: number | null;
  mediaAlt: Partial<Record<ListingLocale, string>> | null;
}

function toMedia(row: RawMedia): PublicMediaRow | null {
  if (row.mediaCloudinaryId === null || row.mediaType === null || row.mediaPosition === null) {
    return null;
  }
  return {
    type: row.mediaType as PublicMediaRow["type"],
    cloudinaryId: row.mediaCloudinaryId,
    position: row.mediaPosition,
    altByLocale: row.mediaAlt ?? {},
  };
}

/** Primer medio (por posicion) de un inmueble del tipo dado, sin ids ni fechas. */
const mediaLateral = (alias: string, type: "image"): string => `
  LEFT JOIN LATERAL (
    SELECT m."type" AS "mediaType", m."cloudinaryId" AS "mediaCloudinaryId",
           m."position" AS "mediaPosition", m."altByLocale" AS "mediaAlt"
    FROM "PropertyMedia" m
    WHERE m."propertyId" = p."id" AND m."tenantId" = p."tenantId" AND m."type" = '${type}'
    ORDER BY m."position" LIMIT 1
  ) ${alias} ON true`;

export function createPublicListingRepository(sequelize: Sequelize) {
  const query = <T extends object>(sql: string, bind: unknown[]): Promise<T[]> =>
    sequelize.query<T>(sql, {
      bind,
      type: QueryTypes.SELECT,
      transaction: requireContext().transaction,
    });

  return {
    /** Una pagina del listado publico y el total con los mismos filtros. */
    async searchCards(
      filter: PublicListingFilter,
      options: {
        sort: ListingSort;
        limit: number;
        offset: number;
        /** Ventana de 30 dias del orden `popular` (D41); sin ella ese orden cae a "recientes". */
        popularity?: PopularityWindow | undefined;
      },
    ): Promise<{ rows: PublicCardRow[]; total: number }> {
      const { where, bind } = buildPublicListingFilter(requireTenantId(), filter);
      // El conteo no necesita la union de popularidad: se queda con los parametros de los filtros.
      const countBind = bind.slice();
      const total = await query<{ total: string }>(
        `SELECT count(*)::text AS total ${FROM} WHERE ${where}`,
        countBind,
      );
      // Las publicaciones que menciona una nota (`ids`) conservan "recientes" sin destacadas primero (D41 es del listado).
      const popular = options.sort === "popular" && options.popularity !== undefined && !filter.ids;
      const joins = popular ? popularityJoin(options.popularity!, bind) : "";
      const order = filter.ids
        ? RECENT_ORDER
        : publicListingOrder(
            options.sort === "popular" && !popular ? "recent" : options.sort,
            filter.currency,
          );
      const rows = await query<
        Omit<PublicCardRow, "priceAmount" | "expensesAmountArs" | "cover"> & {
          priceAmount: string | null;
          expensesAmountArs: string | null;
        } & RawMedia
      >(
        `SELECT l."id", l."operation", t."slug", t."title",
                ${VISIBLE_AMOUNT} AS "priceAmount", ${VISIBLE_CURRENCY} AS "priceCurrency",
                pt."name" AS "propertyTypeName", pt."slug" AS "propertyTypeSlug",
                p."localityId", nb."name" AS "neighborhoodName", nb."slug" AS "neighborhoodSlug",
                p."coveredM2", p."totalM2", p."rooms", p."bedrooms", p."bathrooms",
                l."expensesAmountArs", l."financingAvailable", l."isFeatured",
                cover."mediaType", cover."mediaCloudinaryId", cover."mediaPosition", cover."mediaAlt"
         ${FROM}
         ${mediaLateral("cover", "image")}
         ${joins}
         WHERE ${where}
         ORDER BY ${order}
         LIMIT ${String(Math.trunc(options.limit))} OFFSET ${String(Math.trunc(options.offset))}`,
        bind,
      );
      return {
        rows: rows.map((row) => {
          const { mediaType, mediaCloudinaryId, mediaPosition, mediaAlt, ...card } = row;
          return {
            ...card,
            priceAmount: toNumber(row.priceAmount),
            expensesAmountArs: toNumber(row.expensesAmountArs),
            cover: toMedia({ mediaType, mediaCloudinaryId, mediaPosition, mediaAlt }),
          };
        }),
        total: Number(total[0]?.total ?? 0),
      };
    },

    /** Publicaciones con coordenadas, para el mapa: hasta `limit` (el servicio pide uno mas para saber si trunco). */
    async searchMapPoints(filter: PublicListingFilter, limit: number): Promise<PublicMapRow[]> {
      const { where, bind } = buildPublicListingFilter(requireTenantId(), filter);
      const rows = await query<
        Omit<PublicMapRow, "priceAmount" | "thumbnail"> & { priceAmount: string | null } & RawMedia
      >(
        `SELECT l."id", l."operation", t."slug", t."title", p."id" AS "propertyId",
                ${VISIBLE_AMOUNT} AS "priceAmount", ${VISIBLE_CURRENCY} AS "priceCurrency",
                p."lat", p."lng", p."showExactLocation",
                thumb."mediaType", thumb."mediaCloudinaryId", thumb."mediaPosition", thumb."mediaAlt"
         ${FROM}
         ${mediaLateral("thumb", "image")}
         WHERE ${where} AND p."lat" IS NOT NULL AND p."lng" IS NOT NULL
         ORDER BY ${RECENT_ORDER}
         LIMIT ${String(Math.trunc(limit))}`,
        bind,
      );
      return rows.map((row) => {
        const { mediaType, mediaCloudinaryId, mediaPosition, mediaAlt, ...point } = row;
        return {
          ...point,
          priceAmount: toNumber(row.priceAmount),
          thumbnail: toMedia({ mediaType, mediaCloudinaryId, mediaPosition, mediaAlt }),
        };
      });
    },

    /** Zona horaria del tenant del contexto (dias de la ventana de popularidad, D41). */
    async tenantTimeZone(): Promise<string> {
      const rows = await query<{ timezone: string }>(
        `SELECT "timezone" FROM "Tenant" WHERE "id" = $1::uuid`,
        [requireTenantId()],
      );
      const zone = rows[0]?.timezone;
      if (!zone) throw new Error("El tenant del contexto no existe");
      return zone;
    },

    /**
     * Localidades con al menos una publicacion `published` (cualquier idioma): base del slug publico, que debe
     * ser unico por tenant. No cuenta publicaciones ni filtra por idioma: el slug no depende del idioma.
     */
    async activeLocalities(): Promise<ActiveLocalityRow[]> {
      return query<ActiveLocalityRow>(
        `SELECT DISTINCT loc."id" AS "localityId", loc."slug", loc."name",
                prov."slug" AS "provinceSlug", prov."name" AS "provinceName",
                dep."slug" AS "departmentSlug"
         FROM "Listing" l
         JOIN "Property" p ON p."id" = l."propertyId" AND p."tenantId" = l."tenantId"
         JOIN "Locality" loc ON loc."id" = p."localityId"
         JOIN "Department" dep ON dep."id" = loc."departmentId"
         JOIN "Province" prov ON prov."id" = dep."provinceId"
         WHERE l."tenantId" = $1::uuid AND l."status" = 'published'`,
        [requireTenantId()],
      );
    },

    /**
     * Comodidades del catalogo global que usan las publicaciones publicas del tenant (`/public/amenities`): mismas reglas de
     * visibilidad que el listado (`published`, traduccion publica del idioma, tenant del contexto). Sin repetidos.
     */
    async usedAmenities(
      filter: PublicListingFilter,
    ): Promise<Array<{ name: string; slug: string }>> {
      const { where, bind } = buildPublicListingFilter(requireTenantId(), filter);
      return query<{ name: string; slug: string }>(
        `SELECT DISTINCT a."name", a."slug"
         ${FROM}
         JOIN "PropertyAmenity" pa ON pa."propertyId" = p."id" AND pa."tenantId" = l."tenantId"
         JOIN "Amenity" a ON a."id" = pa."amenityId"
         WHERE ${where}
         ORDER BY a."name", a."slug"`,
        bind,
      );
    },

    /** Publicaciones por localidad y barrio para `/public/locations` (solo traducciones publicas del idioma). */
    async locationCounts(filter: PublicListingFilter): Promise<LocationCountRow[]> {
      const { where, bind } = buildPublicListingFilter(requireTenantId(), filter);
      return query<LocationCountRow>(
        `SELECT p."localityId", nb."slug" AS "neighborhoodSlug", nb."name" AS "neighborhoodName",
                count(*)::int AS "count"
         ${FROM}
         WHERE ${where} AND p."localityId" IS NOT NULL
         GROUP BY p."localityId", nb."slug", nb."name"`,
        bind,
      );
    },

    /** Publicacion (cualquier estado) que tiene ese slug en ese idioma. La unicidad es por tenant + idioma + slug. */
    async findByUrl(locale: ListingLocale, slug: string): Promise<ListingByUrlRow | null> {
      const rows = await query<ListingByUrlRow>(
        `SELECT l."id", l."status"
         FROM "ListingTranslation" t
         JOIN "Listing" l ON l."id" = t."listingId" AND l."tenantId" = t."tenantId"
         WHERE t."tenantId" = $1::uuid AND t."locale" = $2::text AND t."slug" = $3::text
         LIMIT 1`,
        [requireTenantId(), locale, slug],
      );
      return rows[0] ?? null;
    },

    /** Todas las traducciones de una publicacion (el servicio decide cuales son publicas). */
    async translations(listingId: string): Promise<TranslationRow[]> {
      return query<TranslationRow>(
        `SELECT t."locale", t."status", t."slug", t."title", t."description", t."updatedAt"
         FROM "ListingTranslation" t
         WHERE t."tenantId" = $1::uuid AND t."listingId" = $2::uuid
         ORDER BY t."locale"`,
        [requireTenantId(), listingId],
      );
    },

    /** Datos del detalle de UNA publicacion. `updatedAt` es el maximo entre publicacion, inmueble, textos y medios. */
    async detail(listingId: string): Promise<PublicDetailRow | null> {
      const rows = await query<
        Omit<PublicDetailRow, "priceAmount" | "expensesAmountArs"> & {
          priceAmount: string | null;
          expensesAmountArs: string | null;
        }
      >(
        `SELECT l."id", l."propertyId", l."operation",
                ${VISIBLE_AMOUNT} AS "priceAmount", ${VISIBLE_CURRENCY} AS "priceCurrency",
                l."expensesAmountArs", l."financingAvailable", l."financingDetail", l."isFeatured",
                l."publishedAt",
                GREATEST(
                  l."updatedAt", p."updatedAt",
                  COALESCE((SELECT max(x."updatedAt") FROM "ListingTranslation" x
                            WHERE x."listingId" = l."id" AND x."tenantId" = l."tenantId"), l."updatedAt"),
                  COALESCE((SELECT max(m."updatedAt") FROM "PropertyMedia" m
                            WHERE m."propertyId" = p."id" AND m."tenantId" = p."tenantId"), l."updatedAt")
                ) AS "updatedAt",
                pt."name" AS "propertyTypeName", pt."slug" AS "propertyTypeSlug",
                p."localityId", nb."name" AS "neighborhoodName", nb."slug" AS "neighborhoodSlug",
                p."address", p."lat", p."lng", p."showExactLocation",
                p."coveredM2", p."totalM2", p."rooms", p."bedrooms", p."bathrooms",
                p."ageYears", p."condition"
         FROM "Listing" l
         JOIN "Property" p ON p."id" = l."propertyId" AND p."tenantId" = l."tenantId"
         JOIN "PropertyType" pt ON pt."id" = p."propertyTypeId"
         LEFT JOIN "Neighborhood" nb ON nb."id" = p."neighborhoodId"
         WHERE l."tenantId" = $1::uuid AND l."id" = $2::uuid`,
        [requireTenantId(), listingId],
      );
      const row = rows[0];
      if (!row) return null;
      return {
        ...row,
        priceAmount: toNumber(row.priceAmount),
        expensesAmountArs: toNumber(row.expensesAmountArs),
      };
    },

    /** Imagenes, videos y planos del inmueble por posicion (`tour` no se publica). */
    async media(propertyId: string): Promise<PublicMediaRow[]> {
      return query<PublicMediaRow>(
        `SELECT m."type", m."cloudinaryId", m."position", m."altByLocale"
         FROM "PropertyMedia" m
         WHERE m."tenantId" = $1::uuid AND m."propertyId" = $2::uuid
           AND m."type" IN ('image', 'video', 'floorplan')
         ORDER BY m."position"`,
        [requireTenantId(), propertyId],
      );
    },

    async amenities(propertyId: string): Promise<Array<{ name: string; slug: string }>> {
      return query<{ name: string; slug: string }>(
        `SELECT a."name", a."slug"
         FROM "PropertyAmenity" pa JOIN "Amenity" a ON a."id" = pa."amenityId"
         WHERE pa."tenantId" = $1::uuid AND pa."propertyId" = $2::uuid
         ORDER BY a."name", a."slug"`,
        [requireTenantId(), propertyId],
      );
    },

    async rooms(
      propertyId: string,
    ): Promise<Array<{ name: string; slug: string; quantity: number }>> {
      return query<{ name: string; slug: string; quantity: number }>(
        `SELECT rt."name", rt."slug", pr."quantity"
         FROM "PropertyRoom" pr JOIN "RoomType" rt ON rt."id" = pr."roomTypeId"
         WHERE pr."tenantId" = $1::uuid AND pr."propertyId" = $2::uuid
         ORDER BY rt."name", rt."slug"`,
        [requireTenantId(), propertyId],
      );
    },

    /** Publicaciones `published` con todas sus traducciones, mas recientes primero (el servicio filtra las publicas). */
    async sitemapRows(): Promise<SitemapRow[]> {
      return query<SitemapRow>(
        `SELECT l."id", l."operation", l."updatedAt", t."locale", t."status", t."slug", t."title"
         FROM (
           SELECT x."id", x."tenantId", x."operation", x."updatedAt" FROM "Listing" x
           WHERE x."tenantId" = $1::uuid AND x."status" = 'published'
           ORDER BY x."updatedAt" DESC, x."id" LIMIT ${String(SITEMAP_MAX_LISTINGS)}
         ) l
         JOIN "ListingTranslation" t ON t."listingId" = l."id" AND t."tenantId" = l."tenantId"
         ORDER BY l."updatedAt" DESC, l."id", t."locale"`,
        [requireTenantId()],
      );
    },
  };
}

export type PublicListingRepository = ReturnType<typeof createPublicListingRepository>;
