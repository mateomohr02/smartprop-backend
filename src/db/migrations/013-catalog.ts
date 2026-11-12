import {
  CATALOG_SEED_SOURCES,
  COUNTRY_CODES,
  NEIGHBORHOOD_REVIEW_STATUSES,
} from "@smartprop/shared";
import { ROLE_EXPR, tenantIsolationCondition } from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * Catalogos globales (D9 y su ampliacion del 2026-11-12, D18, D20). Son las UNICAS tablas globales con
 * datos de negocio; no llevan `tenantId`, pero SI llevan RLS (`ENABLE` + `FORCE`) con politicas explicitas.
 *
 * Regimen de acceso (el rol `app` es unico; lo distinguen las politicas):
 * - Ubicaciones (`Country`, `Province`, `Department`, `Locality`) y catalogos (`PropertyType`, `Amenity`,
 *   `RoomType`): SELECT para todos los roles; escritura solo `superadmin` (el seed corre como `migrator`).
 * - `Neighborhood`: SELECT de los `approved` para todos; el tenant creador ve ademas sus `pending_review`
 *   (contexto de tenant plano) y el superadmin ve todo. El tenant solo INSERTA como `pending_review` y con
 *   `createdByTenantId = app.tenant_id`; no actualiza ni borra. El superadmin aprueba, corrige y fusiona.
 *   `system` solo ve los aprobados (no se amplia D20).
 * Sin `app.tenant_id` (contexto vacio) un tenant ve solo los aprobados: falla cerrado.
 */

/** Tablas con politica `read_all` (SELECT para todos) y escritura exclusiva del superadmin. */
const READ_ALL_TABLES = [
  "Country",
  "Province",
  "Department",
  "Locality",
  "PropertyType",
  "Amenity",
  "RoomType",
] as const;

const ALL_TABLES = [...READ_ALL_TABLES, "Neighborhood"] as const;

const SLUG_CHECK = (table: string): string =>
  `CONSTRAINT "${table}_slug_format_check" CHECK ("slug" ~ '^[a-z0-9]+(-[a-z0-9]+)*$' AND char_length("slug") <= 120)`;

const NAME_CHECK = (table: string): string =>
  `CONSTRAINT "${table}_name_check" CHECK (btrim("name") <> '')`;

/** Columnas comunes de una ubicacion importada de Georef o IBGE (provincia, departamento, localidad). */
function locationTable(table: string, parentColumn: string, parentTable: string): string {
  return `
    CREATE TABLE "${table}" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "${parentColumn}" uuid NOT NULL REFERENCES "${parentTable}" ("id") ON DELETE RESTRICT,
      "externalSource" text NOT NULL,
      "externalId" text NOT NULL,
      "slug" text NOT NULL,
      "name" text NOT NULL,
      "nameNorm" text GENERATED ALWAYS AS (catalog_norm("name")) STORED,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "${table}_externalSource_check" CHECK ("externalSource" IN (${sqlList(CATALOG_SEED_SOURCES)})),
      CONSTRAINT "${table}_external_key" UNIQUE ("externalSource", "externalId"),
      CONSTRAINT "${table}_${parentColumn}_slug_key" UNIQUE ("${parentColumn}", "slug"),
      ${SLUG_CHECK(table)},
      ${NAME_CHECK(table)}
    );
    CREATE INDEX "${table}_${parentColumn}_idx" ON "${table}" ("${parentColumn}");
  `;
}

/** Catalogo plano (tipo de inmueble, amenity, tipo de ambiente). */
function flatCatalogTable(table: string): string {
  return `
    CREATE TABLE "${table}" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "slug" text NOT NULL,
      "name" text NOT NULL,
      "createdAt" timestamptz NOT NULL DEFAULT now(),
      "updatedAt" timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT "${table}_slug_key" UNIQUE ("slug"),
      ${SLUG_CHECK(table)},
      ${NAME_CHECK(table)}
    );
  `;
}

export const migration: Migration = {
  name: "013-catalog",
  async up(run) {
    // `unaccent` y `pg_trgm` las instala un superusuario (infra/postgres/init en el Compose; en un entorno
    // gestionado, junto con `db:bootstrap`): el migrator no tiene CREATE sobre la base (007).
    await run(`
      DO $$
      BEGIN
        IF (SELECT count(*) FROM pg_extension WHERE extname IN ('unaccent', 'pg_trgm')) <> 2 THEN
          RAISE EXCEPTION 'faltan las extensiones unaccent y pg_trgm: instalarlas como superusuario antes de migrar';
        END IF;
      END $$;
    `);

    // Normalizacion unica para busqueda: sin acentos (n con tilde, c con cedilla, a con tilde, u con
    // dieresis...), en minusculas y con espacios colapsados. `unaccent` es STABLE; el contenedor se declara
    // IMMUTABLE (la definicion del diccionario no cambia en la vida de la base) para poder indexar y
    // generar columnas. Funcion comun (no SECURITY DEFINER), con `search_path` fijo.
    await run(`
      CREATE FUNCTION catalog_norm(input text) RETURNS text
        LANGUAGE sql IMMUTABLE PARALLEL SAFE STRICT
        SET search_path = pg_catalog, public
        AS $fn$
          SELECT btrim(regexp_replace(lower(public.unaccent('public.unaccent'::regdictionary, input)), '\\s+', ' ', 'g'))
        $fn$;
      ALTER FUNCTION catalog_norm(text) OWNER TO migrator;
      REVOKE ALL ON FUNCTION catalog_norm(text) FROM PUBLIC;
      GRANT EXECUTE ON FUNCTION catalog_norm(text) TO app;
    `);

    await run(`
      CREATE TABLE "Country" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "code" text NOT NULL,
        "name" text NOT NULL,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Country_code_key" UNIQUE ("code"),
        CONSTRAINT "Country_code_check" CHECK ("code" IN (${sqlList(COUNTRY_CODES)})),
        ${NAME_CHECK("Country")}
      );
    `);
    await run(locationTable("Province", "countryId", "Country"));
    await run(locationTable("Department", "provinceId", "Province"));
    await run(locationTable("Locality", "departmentId", "Department"));
    for (const table of ["PropertyType", "Amenity", "RoomType"]) {
      await run(flatCatalogTable(table));
    }

    await run(`
      CREATE TABLE "Neighborhood" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "localityId" uuid NOT NULL REFERENCES "Locality" ("id") ON DELETE RESTRICT,
        "slug" text NOT NULL,
        "name" text NOT NULL,
        "nameNorm" text GENERATED ALWAYS AS (catalog_norm("name")) STORED,
        "reviewStatus" text NOT NULL DEFAULT 'pending_review',
        "aliasOfId" uuid REFERENCES "Neighborhood" ("id") ON DELETE RESTRICT,
        -- NULL para los aprobados del seed. No se llama tenantId a proposito: no es una tabla de tenant.
        "createdByTenantId" uuid REFERENCES "Tenant" ("id"),
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Neighborhood_reviewStatus_check"
          CHECK ("reviewStatus" IN (${sqlList(NEIGHBORHOOD_REVIEW_STATUSES)})),
        CONSTRAINT "Neighborhood_not_own_alias_check" CHECK ("aliasOfId" IS NULL OR "aliasOfId" <> "id"),
        -- Un pendiente siempre tiene creador: sin el, nadie salvo el superadmin podria verlo.
        CONSTRAINT "Neighborhood_pending_creator_check"
          CHECK ("reviewStatus" = 'approved' OR "createdByTenantId" IS NOT NULL),
        CONSTRAINT "Neighborhood_name_check" CHECK (char_length(btrim("name")) BETWEEN 2 AND 80),
        ${SLUG_CHECK("Neighborhood")}
      );
      -- Unicos parciales: dos tenants pueden proponer el mismo nombre a la vez (cada uno ve solo el suyo)
      -- y un pendiente nunca choca con un aprobado (no se filtra la existencia de ajenos).
      CREATE UNIQUE INDEX "Neighborhood_approved_name_key"
        ON "Neighborhood" ("localityId", "nameNorm") WHERE "reviewStatus" = 'approved';
      CREATE UNIQUE INDEX "Neighborhood_pending_name_key"
        ON "Neighborhood" ("localityId", "nameNorm", "createdByTenantId") WHERE "reviewStatus" = 'pending_review';
      CREATE UNIQUE INDEX "Neighborhood_approved_slug_key"
        ON "Neighborhood" ("localityId", "slug") WHERE "reviewStatus" = 'approved';
      CREATE UNIQUE INDEX "Neighborhood_pending_slug_key"
        ON "Neighborhood" ("localityId", "slug", "createdByTenantId") WHERE "reviewStatus" = 'pending_review';
      CREATE INDEX "Neighborhood_localityId_idx" ON "Neighborhood" ("localityId");
      CREATE INDEX "Neighborhood_aliasOfId_idx" ON "Neighborhood" ("aliasOfId") WHERE "aliasOfId" IS NOT NULL;
      CREATE INDEX "Neighborhood_createdByTenantId_idx"
        ON "Neighborhood" ("createdByTenantId") WHERE "createdByTenantId" IS NOT NULL;

      -- Sugerencias tolerantes a tipeo (unaccent + pg_trgm) sobre el nombre normalizado.
      CREATE INDEX "Locality_nameNorm_trgm_idx" ON "Locality" USING gin ("nameNorm" gin_trgm_ops);
      CREATE INDEX "Neighborhood_nameNorm_trgm_idx" ON "Neighborhood" USING gin ("nameNorm" gin_trgm_ops);

      -- Un alias apunta a un barrio final (no a otro alias, ni a si mismo: eso lo cubre el CHECK) de la
      -- misma localidad, y un barrio que ya tiene alias no puede pasar a ser alias.
      CREATE FUNCTION neighborhood_validate_alias() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $fn$
        DECLARE
          target record;
        BEGIN
          IF NEW."aliasOfId" IS NULL THEN
            RETURN NEW;
          END IF;
          SELECT "aliasOfId", "localityId" INTO target
            FROM public."Neighborhood" WHERE "id" = NEW."aliasOfId";
          IF FOUND THEN
            IF target."aliasOfId" IS NOT NULL THEN
              RAISE EXCEPTION 'un alias no puede apuntar a otro alias'
                USING ERRCODE = 'check_violation', CONSTRAINT = 'Neighborhood_alias_chain_check';
            END IF;
            IF target."localityId" <> NEW."localityId" THEN
              RAISE EXCEPTION 'un alias debe ser de la misma localidad que su destino'
                USING ERRCODE = 'check_violation', CONSTRAINT = 'Neighborhood_alias_locality_check';
            END IF;
          END IF;
          IF TG_OP = 'UPDATE' AND EXISTS (
            SELECT 1 FROM public."Neighborhood" WHERE "aliasOfId" = NEW."id"
          ) THEN
            RAISE EXCEPTION 'un barrio que ya tiene alias no puede ser alias de otro'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'Neighborhood_alias_chain_check';
          END IF;
          RETURN NEW;
        END
        $fn$;
      CREATE TRIGGER neighborhood_validate_alias BEFORE INSERT OR UPDATE OF "aliasOfId", "localityId"
        ON "Neighborhood" FOR EACH ROW EXECUTE FUNCTION neighborhood_validate_alias();
    `);

    // Privilegios minimos y explicitos: sin TRUNCATE, DROP, REFERENCES ni TRIGGER. `readonly` sin acceso.
    // Las politicas (no los privilegios) restringen la escritura al superadmin.
    await run(`
      GRANT SELECT, INSERT, UPDATE, DELETE ON ${ALL_TABLES.map((t) => `"${t}"`).join(", ")} TO app;
    `);

    for (const table of READ_ALL_TABLES) {
      await run(`
        ALTER TABLE "${table}" ENABLE ROW LEVEL SECURITY;
        ALTER TABLE "${table}" FORCE ROW LEVEL SECURITY;
        CREATE POLICY read_all ON "${table}" FOR SELECT USING (true);
        CREATE POLICY superadmin_write ON "${table}" FOR ALL
          USING (${ROLE_EXPR} = 'superadmin')
          WITH CHECK (${ROLE_EXPR} = 'superadmin');
      `);
    }

    await run(`
      ALTER TABLE "Neighborhood" ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "Neighborhood" FORCE ROW LEVEL SECURITY;
      -- Aprobados (incluye alias aprobados): visibles para cualquier rol, tambien sin contexto.
      CREATE POLICY approved_read ON "Neighborhood" FOR SELECT
        USING ("reviewStatus" = 'approved');
      -- Pendientes: solo la inmobiliaria creadora (contexto de tenant plano; falla cerrado sin app.tenant_id).
      CREATE POLICY creator_read_pending ON "Neighborhood" FOR SELECT
        USING ("reviewStatus" = 'pending_review' AND ${tenantIsolationCondition("createdByTenantId")});
      -- El tenant solo propone: pendiente, de su propia autoria y sin alias. Nada de UPDATE ni DELETE.
      CREATE POLICY creator_insert_pending ON "Neighborhood" FOR INSERT
        WITH CHECK (
          "reviewStatus" = 'pending_review' AND "aliasOfId" IS NULL
          AND ${tenantIsolationCondition("createdByTenantId")}
        );
      -- El superadmin revisa todo: aprueba, corrige el nombre y fusiona.
      CREATE POLICY superadmin_all ON "Neighborhood" FOR ALL
        USING (${ROLE_EXPR} = 'superadmin')
        WITH CHECK (${ROLE_EXPR} = 'superadmin');
    `);
  },

  async down(run) {
    for (const table of ["Neighborhood", ...READ_ALL_TABLES.slice().reverse()]) {
      await run(`DROP TABLE IF EXISTS "${table}";`);
    }
    await run(`
      DROP FUNCTION IF EXISTS neighborhood_validate_alias();
      DROP FUNCTION IF EXISTS catalog_norm(text);
    `);
  },
};
