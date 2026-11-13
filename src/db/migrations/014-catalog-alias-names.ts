import type { Migration } from "../sql.js";

/**
 * Correccion de un defecto de D9 (aprobada por el orquestador tras la revision de seguridad de M2-05).
 *
 * Defecto: `Neighborhood_approved_name_key` (013) era unico sobre TODOS los aprobados, alias incluidos. Un
 * alias aprobado no podia compartir el `nameNorm` de su destino, asi que el caso tipico (dos inmobiliarias
 * proponen "Centro"; se aprueba una y la otra se fusiona en ella) dejaba al segundo pendiente atascado.
 *
 * Cambios:
 * 1. `Neighborhood_approved_name_key` pasa a ser unico solo entre los aprobados NO alias.
 * 2. Nuevo unico `Neighborhood_alias_name_key` (localityId, nameNorm, aliasOfId) para los alias aprobados: un
 *    alias no se repite hacia el mismo destino.
 * 3. Control de ambiguedad (trigger `neighborhood_validate_name_ambiguity`): dentro de una localidad, todos
 *    los aprobados que comparten un `nameNorm` resuelven al MISMO barrio final. Es decir,
 *    - un alias que comparte `nameNorm` con un aprobado debe apuntar a ese aprobado (o al destino de otro alias
 *      con ese nombre);
 *    - un aprobado no alias no puede estrenar un `nameNorm` que ya usa un alias que apunta a otro destino.
 *    Asi la busqueda por un nombre nunca devuelve dos destinos distintos.
 * El trigger usa `catalog_norm(NEW.name)` y no `NEW."nameNorm"`: la columna generada todavia no esta calculada en un
 * BEFORE trigger. No es SECURITY DEFINER: corre con los permisos (y bajo la RLS) de quien escribe (solo el
 * superadmin o `migrator` escriben aprobados).
 *
 * `down` restaura el unico original: falla si ya hay aprobados que repiten el `nameNorm` (alias con el nombre de
 * su destino); en ese caso hay que corregirlos antes de revertir.
 */
export const migration: Migration = {
  name: "014-catalog-alias-names",
  async up(run) {
    await run(`
      DROP INDEX "Neighborhood_approved_name_key";
      CREATE UNIQUE INDEX "Neighborhood_approved_name_key"
        ON "Neighborhood" ("localityId", "nameNorm")
        WHERE "reviewStatus" = 'approved' AND "aliasOfId" IS NULL;
      CREATE UNIQUE INDEX "Neighborhood_alias_name_key"
        ON "Neighborhood" ("localityId", "nameNorm", "aliasOfId")
        WHERE "reviewStatus" = 'approved' AND "aliasOfId" IS NOT NULL;

      CREATE FUNCTION neighborhood_validate_name_ambiguity() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $fn$
        DECLARE
          norm text;
          clash record;
        BEGIN
          IF NEW."reviewStatus" <> 'approved' THEN
            RETURN NEW;
          END IF;
          norm := public.catalog_norm(NEW."name");
          -- Otros aprobados de la localidad con el mismo nombre normalizado que resuelvan a un barrio final
          -- distinto del de esta fila.
          SELECT n."id" INTO clash
            FROM public."Neighborhood" n
            WHERE n."localityId" = NEW."localityId" AND n."reviewStatus" = 'approved'
              AND n."id" <> NEW."id" AND n."nameNorm" = norm
              AND COALESCE(n."aliasOfId", n."id") <> COALESCE(NEW."aliasOfId", NEW."id")
              -- dos no alias con el mismo nombre ya los rechaza el unico Neighborhood_approved_name_key
              AND (NEW."aliasOfId" IS NOT NULL OR n."aliasOfId" IS NOT NULL)
            LIMIT 1;
          IF FOUND THEN
            RAISE EXCEPTION 'el nombre ya lo usa un barrio aprobado que resuelve a otro destino'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'Neighborhood_name_ambiguity_check';
          END IF;
          RETURN NEW;
        END
        $fn$;
      CREATE TRIGGER neighborhood_validate_name_ambiguity
        BEFORE INSERT OR UPDATE OF "name", "aliasOfId", "reviewStatus", "localityId"
        ON "Neighborhood" FOR EACH ROW EXECUTE FUNCTION neighborhood_validate_name_ambiguity();
    `);
  },

  async down(run) {
    await run(`
      DROP TRIGGER IF EXISTS neighborhood_validate_name_ambiguity ON "Neighborhood";
      DROP FUNCTION IF EXISTS neighborhood_validate_name_ambiguity();
      DROP INDEX IF EXISTS "Neighborhood_alias_name_key";
      DROP INDEX IF EXISTS "Neighborhood_approved_name_key";
      CREATE UNIQUE INDEX "Neighborhood_approved_name_key"
        ON "Neighborhood" ("localityId", "nameNorm") WHERE "reviewStatus" = 'approved';
    `);
  },
};
