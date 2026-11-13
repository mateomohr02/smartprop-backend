import {
  ADDRESS_MAX,
  ADDRESS_MIN,
  ARGENTINA_BOUNDS,
  CLOUDINARY_ID_REGEX,
  DESCRIPTION_MAX,
  LISTING_CLOSED_REASONS,
  LISTING_LOCALES,
  LISTING_OPERATIONS,
  LISTING_SLUG_REGEX,
  LISTING_STATUSES,
  LISTING_TRANSITIONS,
  MAX_AMOUNT,
  MEDIA_TYPES,
  PRICE_CURRENCIES,
  PROPERTY_CONDITIONS,
  SLUG_MAX,
  TITLE_MAX,
  TRANSLATION_STATUSES,
} from "@smartprop/shared";
import { tenantIsolationPolicy } from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * Inventario (D12, D15, D18, D20; docs/modelo-datos.md E02 y §4.2). Siete tablas de tenant: `Property`
 * (el inmueble), `PropertyMedia`, `PropertyRoom`, `PropertyAmenity`, `Listing` (la publicacion),
 * `ListingTranslation` y `ListingStatusHistory`.
 *
 * Aislamiento (smartprop-aislamiento):
 * - Todas llevan `tenantId NOT NULL`, indices que empiezan por `tenantId` y RLS `ENABLE` + `FORCE` con la
 *   receta compartida `tenantIsolationPolicy()` (solo contexto de tenant plano).
 * - SIN politica ni grant para `superadmin` ni `system`: D20 no les da inventario (el backoffice no lo
 *   necesita; las metricas globales llegan por MetricSummary, no por aca). El trabajo de un tenant lo
 *   hace el worker en una transaccion por tenant (reasignacion de `neighborhoodId`, M3-05).
 * - Los hijos referencian a su padre con FK COMPUESTA `(parentId, tenantId)`: una fila de B no puede
 *   apuntar a un padre de A aunque alguien conozca el UUID (23503), incluso si fallara RLS.
 *
 * Decisiones propias de esta migracion (documentadas en el reporte de M3-02):
 * - `geo`: el rol `app` y el modelo escriben `lat`/`lng` (doble precision, CHECK de rangos y de pares);
 *   `geo` es una columna GENERADA de tipo `point` nativo (x = lng, y = lat) solo para el indice GiST del
 *   mapa (`geo <@ box '((lng1,lat1),(lng2,lat2))'` y `<->`). PostGIS no esta disponible y Sequelize no
 *   mapea `point` nativo: asi el ORM trabaja con numeros y el indice sigue siendo GiST.
 * - `Property` -> `Listing`: `ON DELETE RESTRICT` (un inmueble con publicaciones no se borra: perderia el
 *   historial, las metricas y los leads, D12). Los hijos propios (`PropertyMedia`, `PropertyRoom`,
 *   `PropertyAmenity`, `ListingTranslation`, `ListingStatusHistory`) caen en CASCADE: el servicio solo
 *   borra borradores, y las acciones de integridad referencial corren como el dueno de la tabla.
 * - Una publicacion NO cerrada por (inmueble, operacion): D12 pide una por operacion y D15.2 manda crear
 *   una nueva (URL nueva) cuando una cerrada vuelve al mercado; el unico parcial reconcilia ambas.
 * - La maquina de estados de L02 se aplica tambien en la base (trigger), generada desde
 *   `LISTING_TRANSITIONS` de `@smartprop/shared`: una sola fuente.
 * - `Property.addressNorm` (columna generada con `catalog_norm`) + GIN `pg_trgm`: busqueda del panel por
 *   direccion tolerante a acentos y errores de tipeo. RLS filtra por tenant antes del recorrido.
 * - `Property.neighborhoodId` referencia `Neighborhood` (tabla global). La verificacion de la FK ignora
 *   RLS: el servicio (M3-03) debe validar el barrio con un SELECT bajo RLS antes de insertar (ver la
 *   prueba `property neighborhood FK` de la suite de integracion). La reasignacion por fusion de barrios
 *   la hara M3-05 por tenant desde el worker; esta tabla NO se registra todavia en el
 *   `CatalogReferenceRegistry` (rechaza tablas con RLS forzado).
 */

const TENANT_TABLES = [
  "Property",
  "PropertyMedia",
  "PropertyRoom",
  "PropertyAmenity",
  "Listing",
  "ListingTranslation",
  "ListingStatusHistory",
] as const;

/** Privilegios minimos del rol `app`. `ListingStatusHistory` es append-only; `PropertyAmenity` no se actualiza. */
const GRANTS: Record<(typeof TENANT_TABLES)[number], string> = {
  Property: "SELECT, INSERT, UPDATE, DELETE",
  PropertyMedia: "SELECT, INSERT, UPDATE, DELETE",
  PropertyRoom: "SELECT, INSERT, UPDATE, DELETE",
  PropertyAmenity: "SELECT, INSERT, DELETE",
  Listing: "SELECT, INSERT, UPDATE, DELETE",
  ListingTranslation: "SELECT, INSERT, UPDATE, DELETE",
  ListingStatusHistory: "SELECT, INSERT",
};

/** Regex de PostgreSQL (ARE) a partir de las de `@smartprop/shared`; se valida que no rompa el literal SQL. */
function pgRegex(regex: RegExp): string {
  if (regex.source.includes("'")) throw new Error(`Regex no apta para SQL: ${regex.source}`);
  return regex.source;
}

/** Transiciones permitidas de L02, generadas desde la unica fuente (`LISTING_TRANSITIONS`). */
function transitionAllowedSql(): string {
  const branches = LISTING_STATUSES.map((from) => {
    const targets = [from, ...LISTING_TRANSITIONS[from]];
    return `WHEN '${from}' THEN NEW."status" IN (${sqlList(targets)})`;
  });
  return `CASE OLD."status" ${branches.join(" ")} ELSE false END`;
}

export const migration: Migration = {
  name: "015-inventory",
  async up(run) {
    await run(`
      CREATE TABLE "Property" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "propertyTypeId" uuid NOT NULL REFERENCES "PropertyType" ("id") ON DELETE RESTRICT,
        -- Nulable: se exige al publicar (validatePublishable), no en un borrador.
        "localityId" uuid REFERENCES "Locality" ("id") ON DELETE RESTRICT,
        "neighborhoodId" uuid REFERENCES "Neighborhood" ("id") ON DELETE RESTRICT,
        "address" text NOT NULL,
        "addressNorm" text GENERATED ALWAYS AS (catalog_norm("address")) STORED,
        "lat" double precision,
        "lng" double precision,
        -- Solo para el indice GiST del mapa; se escribe lat/lng, nunca esta columna.
        "geo" point GENERATED ALWAYS AS (CASE WHEN "lat" IS NULL THEN NULL ELSE point("lng", "lat") END) STORED,
        "showExactLocation" boolean NOT NULL DEFAULT false,
        "coveredM2" integer,
        "totalM2" integer,
        "rooms" integer,
        "bedrooms" integer,
        "bathrooms" integer,
        "condition" text,
        "ageYears" integer,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Property_id_tenantId_key" UNIQUE ("id", "tenantId"),
        CONSTRAINT "Property_address_check"
          CHECK (char_length(btrim("address")) BETWEEN ${ADDRESS_MIN} AND ${ADDRESS_MAX}),
        CONSTRAINT "Property_geo_pair_check" CHECK (("lat" IS NULL) = ("lng" IS NULL)),
        CONSTRAINT "Property_geo_bounds_check" CHECK (
          "lat" IS NULL OR (
            "lat" BETWEEN ${ARGENTINA_BOUNDS.latMin} AND ${ARGENTINA_BOUNDS.latMax}
            AND "lng" BETWEEN ${ARGENTINA_BOUNDS.lngMin} AND ${ARGENTINA_BOUNDS.lngMax}
          )
        ),
        CONSTRAINT "Property_neighborhood_needs_locality_check"
          CHECK ("neighborhoodId" IS NULL OR "localityId" IS NOT NULL),
        CONSTRAINT "Property_coveredM2_check" CHECK ("coveredM2" IS NULL OR "coveredM2" > 0),
        CONSTRAINT "Property_totalM2_check" CHECK ("totalM2" IS NULL OR "totalM2" > 0),
        CONSTRAINT "Property_covered_not_above_total_check"
          CHECK ("coveredM2" IS NULL OR "totalM2" IS NULL OR "coveredM2" <= "totalM2"),
        CONSTRAINT "Property_rooms_check" CHECK ("rooms" IS NULL OR "rooms" BETWEEN 0 AND 99),
        CONSTRAINT "Property_bedrooms_check" CHECK ("bedrooms" IS NULL OR "bedrooms" BETWEEN 0 AND 99),
        CONSTRAINT "Property_bathrooms_check" CHECK ("bathrooms" IS NULL OR "bathrooms" BETWEEN 0 AND 99),
        CONSTRAINT "Property_ageYears_check" CHECK ("ageYears" IS NULL OR "ageYears" BETWEEN 0 AND 300),
        CONSTRAINT "Property_condition_check"
          CHECK ("condition" IS NULL OR "condition" IN (${sqlList(PROPERTY_CONDITIONS)}))
      );
      CREATE INDEX "Property_tenantId_idx" ON "Property" ("tenantId", "createdAt" DESC);
      CREATE INDEX "Property_tenantId_propertyTypeId_idx" ON "Property" ("tenantId", "propertyTypeId");
      CREATE INDEX "Property_tenantId_localityId_idx" ON "Property" ("tenantId", "localityId");
      -- Reasignacion por fusion de barrios (M3-05): el worker busca por tenant + barrio.
      CREATE INDEX "Property_tenantId_neighborhoodId_idx"
        ON "Property" ("tenantId", "neighborhoodId") WHERE "neighborhoodId" IS NOT NULL;
      -- Mapa: caja de limites (<@) y vecinos (<->). Sin btree_gist no hay compuesto con tenantId: RLS filtra.
      CREATE INDEX "Property_geo_gist_idx" ON "Property" USING gist ("geo");
      -- Busqueda del panel por direccion (unaccent + pg_trgm, igual que las ubicaciones).
      CREATE INDEX "Property_addressNorm_trgm_idx" ON "Property" USING gin ("addressNorm" gin_trgm_ops);

      CREATE TABLE "PropertyMedia" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "propertyId" uuid NOT NULL,
        "type" text NOT NULL,
        "cloudinaryId" text NOT NULL,
        "position" integer NOT NULL,
        "altByLocale" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PropertyMedia_property_fkey" FOREIGN KEY ("propertyId", "tenantId")
          REFERENCES "Property" ("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "PropertyMedia_type_check" CHECK ("type" IN (${sqlList(MEDIA_TYPES)})),
        CONSTRAINT "PropertyMedia_cloudinaryId_check"
          CHECK (char_length("cloudinaryId") <= 255 AND "cloudinaryId" ~ '${pgRegex(CLOUDINARY_ID_REGEX)}'),
        CONSTRAINT "PropertyMedia_position_check" CHECK ("position" >= 0),
        -- Objeto cuyas claves son idiomas conocidos. CASE (no AND): restar claves a un escalar lanzaria un error.
        CONSTRAINT "PropertyMedia_altByLocale_check" CHECK (
          CASE WHEN jsonb_typeof("altByLocale") = 'object'
            THEN ("altByLocale" - ARRAY[${sqlList(LISTING_LOCALES)}]) = '{}'::jsonb
            ELSE false END
        ),
        -- DEFERRABLE (inicialmente inmediato): reordenar con un solo UPDATE funciona (se verifica al final de
        -- la sentencia) y con varias sentencias se usa SET CONSTRAINTS ... DEFERRED en la transaccion.
        CONSTRAINT "PropertyMedia_property_position_key" UNIQUE ("propertyId", "position")
          DEFERRABLE INITIALLY IMMEDIATE
      );
      CREATE INDEX "PropertyMedia_tenantId_propertyId_idx" ON "PropertyMedia" ("tenantId", "propertyId");

      CREATE TABLE "PropertyRoom" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "propertyId" uuid NOT NULL,
        "roomTypeId" uuid NOT NULL REFERENCES "RoomType" ("id") ON DELETE RESTRICT,
        "quantity" integer NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "PropertyRoom_property_fkey" FOREIGN KEY ("propertyId", "tenantId")
          REFERENCES "Property" ("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "PropertyRoom_quantity_check" CHECK ("quantity" >= 1),
        CONSTRAINT "PropertyRoom_property_roomType_key" UNIQUE ("propertyId", "roomTypeId")
      );
      CREATE INDEX "PropertyRoom_tenantId_propertyId_idx" ON "PropertyRoom" ("tenantId", "propertyId");

      CREATE TABLE "PropertyAmenity" (
        "propertyId" uuid NOT NULL,
        "amenityId" uuid NOT NULL REFERENCES "Amenity" ("id") ON DELETE RESTRICT,
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("propertyId", "amenityId"),
        CONSTRAINT "PropertyAmenity_property_fkey" FOREIGN KEY ("propertyId", "tenantId")
          REFERENCES "Property" ("id", "tenantId") ON DELETE CASCADE
      );
      CREATE INDEX "PropertyAmenity_tenantId_propertyId_idx" ON "PropertyAmenity" ("tenantId", "propertyId");

      CREATE TABLE "Listing" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "propertyId" uuid NOT NULL,
        "operation" text NOT NULL,
        "status" text NOT NULL DEFAULT 'draft',
        "closedReason" text,
        -- bigint: un precio en centavos supera int4. NULL solo en un borrador.
        "priceAmount" bigint,
        "priceCurrency" text NOT NULL,
        "priceVisible" boolean NOT NULL DEFAULT true,
        "expensesAmountArs" bigint,
        "isFeatured" boolean NOT NULL DEFAULT false,
        "agentId" uuid,
        "publishedAt" timestamptz,
        "closedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Listing_id_tenantId_key" UNIQUE ("id", "tenantId"),
        -- Un inmueble con publicaciones no se borra (D12).
        CONSTRAINT "Listing_property_fkey" FOREIGN KEY ("propertyId", "tenantId")
          REFERENCES "Property" ("id", "tenantId") ON DELETE RESTRICT,
        -- El agente es de la misma inmobiliaria; si el usuario se elimina, solo se anula agentId.
        CONSTRAINT "Listing_agent_fkey" FOREIGN KEY ("agentId", "tenantId")
          REFERENCES "User" ("id", "tenantId") ON DELETE SET NULL ("agentId"),
        CONSTRAINT "Listing_operation_check" CHECK ("operation" IN (${sqlList(LISTING_OPERATIONS)})),
        CONSTRAINT "Listing_status_check" CHECK ("status" IN (${sqlList(LISTING_STATUSES)})),
        CONSTRAINT "Listing_priceCurrency_check" CHECK ("priceCurrency" IN (${sqlList(PRICE_CURRENCIES)})),
        CONSTRAINT "Listing_closedReason_check"
          CHECK ("closedReason" IS NULL OR "closedReason" IN (${sqlList(LISTING_CLOSED_REASONS)})),
        -- El motivo de cierre existe si y solo si la publicacion esta cerrada.
        CONSTRAINT "Listing_closed_reason_check" CHECK (("status" = 'closed') = ("closedReason" IS NOT NULL)),
        CONSTRAINT "Listing_closedAt_check" CHECK ("closedAt" IS NULL OR "status" = 'closed'),
        CONSTRAINT "Listing_priceAmount_check"
          CHECK ("priceAmount" IS NULL OR ("priceAmount" > 0 AND "priceAmount" <= ${MAX_AMOUNT})),
        -- El precio es obligatorio para todo lo que no sea borrador (D15.8), aunque priceVisible sea false.
        CONSTRAINT "Listing_price_required_check" CHECK ("status" = 'draft' OR "priceAmount" IS NOT NULL),
        CONSTRAINT "Listing_expensesAmountArs_check"
          CHECK ("expensesAmountArs" IS NULL OR ("expensesAmountArs" >= 0 AND "expensesAmountArs" <= ${MAX_AMOUNT}))
      );
      -- Filtros del sitio y del panel; INCLUDE evita ir al heap para precio y moneda (modelo-datos.md §6).
      CREATE INDEX "Listing_tenantId_status_idx" ON "Listing" ("tenantId", "status")
        INCLUDE ("priceAmount", "priceCurrency");
      CREATE INDEX "Listing_tenantId_status_operation_idx" ON "Listing" ("tenantId", "status", "operation");
      CREATE INDEX "Listing_tenantId_propertyId_idx" ON "Listing" ("tenantId", "propertyId");
      CREATE INDEX "Listing_tenantId_agentId_idx" ON "Listing" ("tenantId", "agentId") WHERE "agentId" IS NOT NULL;
      -- Una publicacion viva por (inmueble, operacion): la cerrada no cuenta (D12 + D15.2).
      CREATE UNIQUE INDEX "Listing_open_property_operation_key"
        ON "Listing" ("propertyId", "operation") WHERE "status" <> 'closed';

      -- L02 en la base: solo las aristas de LISTING_TRANSITIONS; closed es final y draft no se alcanza por UPDATE.
      CREATE FUNCTION listing_enforce_transition() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $fn$
        BEGIN
          IF NEW."status" IS NOT DISTINCT FROM OLD."status" THEN
            RETURN NEW;
          END IF;
          IF OLD."status" = 'closed' THEN
            RAISE EXCEPTION 'una publicacion cerrada no se reabre'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'Listing_closed_is_final_check';
          END IF;
          IF NEW."status" = 'draft' THEN
            RAISE EXCEPTION 'una publicacion no vuelve a borrador'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'Listing_no_return_to_draft_check';
          END IF;
          IF NOT (${transitionAllowedSql()}) THEN
            RAISE EXCEPTION 'transicion de estado no permitida: % -> %', OLD."status", NEW."status"
              USING ERRCODE = 'check_violation', CONSTRAINT = 'Listing_transition_check';
          END IF;
          RETURN NEW;
        END
        $fn$;
      CREATE TRIGGER listing_enforce_transition BEFORE UPDATE OF "status" ON "Listing"
        FOR EACH ROW EXECUTE FUNCTION listing_enforce_transition();

      CREATE TABLE "ListingTranslation" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "listingId" uuid NOT NULL,
        "locale" text NOT NULL,
        "slug" text NOT NULL,
        "title" text NOT NULL,
        "description" text NOT NULL DEFAULT '',
        "status" text NOT NULL DEFAULT 'draft',
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "ListingTranslation_listing_fkey" FOREIGN KEY ("listingId", "tenantId")
          REFERENCES "Listing" ("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "ListingTranslation_locale_check" CHECK ("locale" IN (${sqlList(LISTING_LOCALES)})),
        CONSTRAINT "ListingTranslation_status_check" CHECK ("status" IN (${sqlList(TRANSLATION_STATUSES)})),
        CONSTRAINT "ListingTranslation_slug_check"
          CHECK (char_length("slug") <= ${SLUG_MAX} AND "slug" ~ '${pgRegex(LISTING_SLUG_REGEX)}'),
        CONSTRAINT "ListingTranslation_title_check" CHECK (char_length(btrim("title")) BETWEEN 1 AND ${TITLE_MAX}),
        CONSTRAINT "ListingTranslation_description_check" CHECK (char_length("description") <= ${DESCRIPTION_MAX}),
        -- Resolver URL -> publicacion (modelo-datos.md §6). Una cerrada conserva su slug (responde 410).
        CONSTRAINT "ListingTranslation_tenant_locale_slug_key" UNIQUE ("tenantId", "locale", "slug"),
        CONSTRAINT "ListingTranslation_listing_locale_key" UNIQUE ("listingId", "locale")
      );
      CREATE INDEX "ListingTranslation_tenantId_listingId_idx" ON "ListingTranslation" ("tenantId", "listingId");

      -- Append-only: el rol app solo tiene SELECT e INSERT. Sin FK a User: el id sobrevive a la baja del usuario.
      CREATE TABLE "ListingStatusHistory" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "listingId" uuid NOT NULL,
        "fromStatus" text,
        "toStatus" text NOT NULL,
        "closedReason" text,
        "userId" uuid,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "ListingStatusHistory_listing_fkey" FOREIGN KEY ("listingId", "tenantId")
          REFERENCES "Listing" ("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "ListingStatusHistory_fromStatus_check"
          CHECK ("fromStatus" IS NULL OR "fromStatus" IN (${sqlList(LISTING_STATUSES)})),
        CONSTRAINT "ListingStatusHistory_toStatus_check" CHECK ("toStatus" IN (${sqlList(LISTING_STATUSES)})),
        CONSTRAINT "ListingStatusHistory_closedReason_check"
          CHECK ("closedReason" IS NULL OR "closedReason" IN (${sqlList(LISTING_CLOSED_REASONS)})),
        CONSTRAINT "ListingStatusHistory_closed_reason_check"
          CHECK (("toStatus" = 'closed') = ("closedReason" IS NOT NULL)),
        CONSTRAINT "ListingStatusHistory_changed_check" CHECK ("fromStatus" IS DISTINCT FROM "toStatus")
      );
      CREATE INDEX "ListingStatusHistory_tenantId_listingId_idx"
        ON "ListingStatusHistory" ("tenantId", "listingId", "createdAt");
    `);

    // Privilegios minimos y explicitos (sin TRUNCATE, DROP, REFERENCES ni TRIGGER); `readonly` sin acceso.
    for (const table of TENANT_TABLES) {
      await run(`GRANT ${GRANTS[table]} ON "${table}" TO app;`);
    }
    // RLS ENABLE + FORCE en la misma migracion. Sin politica de superadmin ni de system (D20).
    for (const table of TENANT_TABLES) {
      await run(tenantIsolationPolicy(table));
    }
  },

  async down(run) {
    for (const table of [...TENANT_TABLES].reverse()) {
      await run(`DROP TABLE IF EXISTS "${table}";`);
    }
    await run(`DROP FUNCTION IF EXISTS listing_enforce_transition();`);
  },
};
