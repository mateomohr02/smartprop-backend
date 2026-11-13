import {
  ADDRESS_MAX,
  ADDRESS_MIN,
  ALT_TEXT_MAX,
  ARGENTINA_BOUNDS,
  CLOUDINARY_ID_REGEX,
  CLOUDINARY_ROOT_FOLDER,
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
 *   RLS: el trigger `property_validate_neighborhood` (sin SECURITY DEFINER) exige un barrio visible bajo la
 *   RLS de quien escribe y de la localidad del inmueble, con el mismo error exista o no. La reasignacion por fusion de barrios
 *   la hara M3-05 por tenant desde el worker; esta tabla NO se registra todavia en el
 *   `CatalogReferenceRegistry` (rechaza tablas con RLS forzado).
 *
 * Cierres de la revision de seguridad: carpeta de Cloudinary por tenant e inmueble (CHECK), barrio visible
 * y de la localidad (trigger), borrado solo de borradores (trigger), inmutabilidad de la publicacion e
 * INSERT solo como borrador, y `altByLocale` con valores de texto acotados.
 *
 * PENDIENTES DE M3-03 / M3-04 (hallazgos BAJOS, no son de la base):
 * - 6: ignorar `id` y todo campo no declarado del body al crear o duplicar.
 * - 7: privacidad de la ubicacion exacta (`showExactLocation`) en los DTO publicos; el panel ve todo.
 * - 8: validar `agentId` del body contra los usuarios activos del tenant (la FK solo garantiza el tenant).
 * - M3-03: no permitir escribir `agentId` (ni ningun otro campo) en una publicacion cerrada: la base la congela
 *   y solo admite que la baja del usuario anule `agentId` por la FK.
 * - M3-04: construir el prefijo de Cloudinary desde la sesion y firmar la subida restringida a esa carpeta.
 * - Duplicar o importar una publicacion: crear el borrador y publicar con la transicion.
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
    // Objeto cuyas claves son idiomas conocidos y cuyos valores son texto de 1 a ALT_TEXT_MAX caracteres.
    // CASE (no AND): recorrer un escalar lanzaria un error. IMMUTABLE y sin SECURITY DEFINER.
    await run(`
      CREATE FUNCTION property_media_alt_valid(alt jsonb) RETURNS boolean
        LANGUAGE sql IMMUTABLE PARALLEL SAFE
        SET search_path = pg_catalog, pg_temp
        AS $fn$
          SELECT CASE WHEN jsonb_typeof(alt) = 'object' THEN NOT EXISTS (
            SELECT 1 FROM jsonb_each(alt) AS e
            WHERE e.key <> ALL (ARRAY[${sqlList(LISTING_LOCALES)}])
              OR jsonb_typeof(e.value) <> 'string'
              OR char_length(e.value #>> '{}') > ${ALT_TEXT_MAX}
              OR char_length(btrim(e.value #>> '{}')) < 1
          ) ELSE false END
        $fn$;
      ALTER FUNCTION property_media_alt_valid(jsonb) OWNER TO migrator;
      REVOKE ALL ON FUNCTION property_media_alt_valid(jsonb) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION property_media_alt_valid(jsonb) TO app;
    `);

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

      -- El barrio debe existir BAJO LA RLS de quien escribe y ser de la localidad del inmueble. Mismo mensaje
      -- exista o no (cierra el oraculo de existencia de la FK, que ignora RLS). No es SECURITY DEFINER.
      CREATE FUNCTION property_validate_neighborhood() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $fn$
        BEGIN
          IF NEW."neighborhoodId" IS NOT NULL AND NOT EXISTS (
            SELECT 1 FROM public."Neighborhood" n
            WHERE n."id" = NEW."neighborhoodId" AND n."localityId" IS NOT DISTINCT FROM NEW."localityId"
          ) THEN
            RAISE EXCEPTION 'el barrio no es valido para esa localidad'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'Property_neighborhood_visible_check';
          END IF;
          RETURN NEW;
        END
        $fn$;
      CREATE TRIGGER property_validate_neighborhood BEFORE INSERT OR UPDATE OF "neighborhoodId", "localityId"
        ON "Property" FOR EACH ROW EXECUTE FUNCTION property_validate_neighborhood();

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
        -- Carpeta del tenant y del inmueble (revision de seguridad): sin ".." ni "//" ni controles.
        -- M3-04 arma el prefijo desde la sesion y firma la subida restringida a esa carpeta.
        CONSTRAINT "PropertyMedia_cloudinaryId_folder_check" CHECK (
          "cloudinaryId" LIKE ('${CLOUDINARY_ROOT_FOLDER}/' || "tenantId"::text || '/properties/' || "propertyId"::text || '/%')
          AND "cloudinaryId" !~ '[.][.]' AND "cloudinaryId" !~ '(^|/)[.]+(/|$)' AND "cloudinaryId" !~ '//' AND "cloudinaryId" !~ '[[:cntrl:]]'
        ),
        CONSTRAINT "PropertyMedia_cloudinaryId_check"
          CHECK (char_length("cloudinaryId") <= 255 AND "cloudinaryId" ~ '${pgRegex(CLOUDINARY_ID_REGEX)}'),
        CONSTRAINT "PropertyMedia_position_check" CHECK ("position" >= 0),
        CONSTRAINT "PropertyMedia_altByLocale_check" CHECK (property_media_alt_valid("altByLocale")),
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

      -- L02 y la inmutabilidad en la base. INSERT solo como borrador (duplicar o importar pasan por borrador y
      -- se publican con la transicion). UPDATE: propertyId, operacion y tenant no cambian; solo las aristas de
      -- LISTING_TRANSITIONS; closed es final y congela todo campo de negocio (solo updatedAt, y agentId a NULL
      -- cuando la baja del usuario lo anula por la FK).
      CREATE FUNCTION listing_enforce_transition() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $fn$
        BEGIN
          IF TG_OP = 'INSERT' THEN
            IF NEW."status" <> 'draft' THEN
              RAISE EXCEPTION 'una publicacion nace como borrador'
                USING ERRCODE = 'check_violation', CONSTRAINT = 'Listing_insert_draft_check';
            END IF;
            RETURN NEW;
          END IF;
          IF NEW."propertyId" IS DISTINCT FROM OLD."propertyId"
             OR NEW."operation" IS DISTINCT FROM OLD."operation"
             OR NEW."tenantId" IS DISTINCT FROM OLD."tenantId" THEN
            RAISE EXCEPTION 'el inmueble, la operacion y el tenant de una publicacion no cambian'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'Listing_immutable_columns_check';
          END IF;
          IF OLD."status" = 'closed' THEN
            IF (to_jsonb(NEW) - 'updatedAt' - 'agentId') IS DISTINCT FROM (to_jsonb(OLD) - 'updatedAt' - 'agentId')
               OR (NEW."agentId" IS NOT NULL AND NEW."agentId" IS DISTINCT FROM OLD."agentId") THEN
              RAISE EXCEPTION 'una publicacion cerrada no se reabre ni se modifica'
                USING ERRCODE = 'check_violation', CONSTRAINT = 'Listing_closed_is_final_check';
            END IF;
            RETURN NEW;
          END IF;
          IF NEW."status" IS NOT DISTINCT FROM OLD."status" THEN
            RETURN NEW;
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
      CREATE TRIGGER listing_enforce_transition BEFORE INSERT OR UPDATE ON "Listing"
        FOR EACH ROW EXECUTE FUNCTION listing_enforce_transition();

      -- Solo se borra un borrador (canDeleteListing). La purga de un tenant (D11) se resolvera con una decision propia.
      CREATE FUNCTION listing_forbid_delete_after_draft() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $fn$
        BEGIN
          IF OLD."status" <> 'draft' THEN
            RAISE EXCEPTION 'solo se elimina un borrador'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'Listing_delete_draft_only_check';
          END IF;
          RETURN OLD;
        END
        $fn$;
      CREATE TRIGGER listing_forbid_delete_after_draft BEFORE DELETE ON "Listing"
        FOR EACH ROW EXECUTE FUNCTION listing_forbid_delete_after_draft();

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
    await run(`
      DROP FUNCTION IF EXISTS listing_enforce_transition();
      DROP FUNCTION IF EXISTS listing_forbid_delete_after_draft();
      DROP FUNCTION IF EXISTS property_validate_neighborhood();
      DROP FUNCTION IF EXISTS property_media_alt_valid(jsonb);
    `);
  },
};
