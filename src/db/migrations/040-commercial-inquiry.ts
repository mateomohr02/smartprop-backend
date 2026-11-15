import { COMMERCIAL_MESSAGE_MAX, CONSENT_TEXT_VERSION_MAX } from "@smartprop/shared";
import { type Migration } from "../sql.js";

/**
 * `CommercialInquiry` (M10-02; D5, D6, D20): consultas comerciales de smartbusiness.ar dirigidas a SmartProp. Tabla GLOBAL: sin
 * `tenantId` y SIN RLS por tenant (no es un dato de ninguna inmobiliaria). Excepcion justificada y registrada en el catalogo de
 * aislamiento (`MODEL_REGISTRY` y `catalog.iso.test.ts`). Ningun endpoint de tenant la lee ni la escribe.
 *
 * Como no hay RLS, el acceso se acota por tres vias:
 *  - Privilegios del rol `app`: SELECT, INSERT y UPDATE solo de las columnas que cambian (nunca DELETE).
 *  - Trigger `commercial_inquiry_guard` (sin SECURITY DEFINER), segun `app.role`: INSERT solo `system` (la API abre ese contexto
 *    al guardar la consulta, junto con el aviso por outbox); UPDATE de `system` solo anonimiza (D6, 90 dias, job del worker) y el
 *    de `superadmin` solo `readAt`/`archivedAt` (backoffice). Un contexto de tenant plano no puede escribir NADA.
 *  - Codigo: solo el modulo `commercial` y el job de retencion usan el modelo (lo verifica una prueba de la suite de aislamiento).
 * La retencion anula (NULL) nombre, email, telefono y mensaje; las columnas son nullables y un CHECK exige que una consulta
 * anonimizada no conserve datos personales y que una sin anonimizar traiga nombre, email y mensaje.
 */
export const migration: Migration = {
  name: "040-commercial-inquiry",
  async up(run) {
    await run(`
      CREATE TABLE "CommercialInquiry" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "name" text,
        "email" text,
        "phone" text,
        "message" text,
        "consentTextVersion" integer NOT NULL,
        "readAt" timestamptz,
        "archivedAt" timestamptz,
        "anonymizedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "CommercialInquiry_name_check" CHECK ("name" IS NULL OR char_length(btrim("name")) BETWEEN 1 AND 120),
        CONSTRAINT "CommercialInquiry_email_check" CHECK ("email" IS NULL OR char_length("email") BETWEEN 3 AND 254),
        CONSTRAINT "CommercialInquiry_phone_check" CHECK ("phone" IS NULL OR char_length("phone") BETWEEN 1 AND 30),
        CONSTRAINT "CommercialInquiry_message_check"
          CHECK ("message" IS NULL OR char_length("message") BETWEEN 1 AND ${COMMERCIAL_MESSAGE_MAX}),
        CONSTRAINT "CommercialInquiry_consent_check"
          CHECK ("consentTextVersion" BETWEEN 1 AND ${CONSENT_TEXT_VERSION_MAX}),
        -- Archivar tambien marca como leida.
        CONSTRAINT "CommercialInquiry_archived_read_check" CHECK ("archivedAt" IS NULL OR "readAt" IS NOT NULL),
        -- Anonimizada: sin datos personales. Sin anonimizar: nombre, email y mensaje obligatorios.
        CONSTRAINT "CommercialInquiry_anonymized_check" CHECK (
          CASE WHEN "anonymizedAt" IS NULL
            THEN "name" IS NOT NULL AND "email" IS NOT NULL AND "message" IS NOT NULL
            ELSE "name" IS NULL AND "email" IS NULL AND "phone" IS NULL AND "message" IS NULL
          END
        )
      );

      CREATE FUNCTION commercial_inquiry_guard() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $fn$
        DECLARE
          actor text := COALESCE(current_setting('app.role', true), '');
        BEGIN
          IF TG_OP = 'INSERT' THEN
            IF actor <> 'system' THEN
              RAISE EXCEPTION 'solo el sistema guarda consultas comerciales'
                USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'CommercialInquiry_actor_check';
            END IF;
            IF NEW."readAt" IS NOT NULL OR NEW."archivedAt" IS NOT NULL OR NEW."anonymizedAt" IS NOT NULL THEN
              RAISE EXCEPTION 'una consulta nace sin leer, sin archivar y sin anonimizar'
                USING ERRCODE = 'check_violation', CONSTRAINT = 'CommercialInquiry_insert_state_check';
            END IF;
            RETURN NEW;
          END IF;
          IF NEW."id" IS DISTINCT FROM OLD."id" OR NEW."createdAt" IS DISTINCT FROM OLD."createdAt"
             OR NEW."consentTextVersion" IS DISTINCT FROM OLD."consentTextVersion" THEN
            RAISE EXCEPTION 'el id, la fecha y la version de consentimiento no cambian'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'CommercialInquiry_immutable_check';
          END IF;
          IF actor = 'system' THEN
            -- Retencion (D6): solo anonimiza, una vez.
            IF OLD."anonymizedAt" IS NOT NULL OR NEW."anonymizedAt" IS NULL
               OR NEW."readAt" IS DISTINCT FROM OLD."readAt" OR NEW."archivedAt" IS DISTINCT FROM OLD."archivedAt" THEN
              RAISE EXCEPTION 'el sistema solo anonimiza consultas'
                USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'CommercialInquiry_actor_check';
            END IF;
          ELSIF actor = 'superadmin' THEN
            -- Backoffice: solo la gestion (leida / archivada); nunca los datos.
            IF NEW."name" IS DISTINCT FROM OLD."name" OR NEW."email" IS DISTINCT FROM OLD."email"
               OR NEW."phone" IS DISTINCT FROM OLD."phone" OR NEW."message" IS DISTINCT FROM OLD."message"
               OR NEW."anonymizedAt" IS DISTINCT FROM OLD."anonymizedAt" THEN
              RAISE EXCEPTION 'el superadmin solo cambia readAt y archivedAt'
                USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'CommercialInquiry_actor_check';
            END IF;
          ELSE
            RAISE EXCEPTION 'ningun otro contexto modifica consultas comerciales'
              USING ERRCODE = 'insufficient_privilege', CONSTRAINT = 'CommercialInquiry_actor_check';
          END IF;
          RETURN NEW;
        END
        $fn$;
      CREATE TRIGGER commercial_inquiry_guard BEFORE INSERT OR UPDATE ON "CommercialInquiry"
        FOR EACH ROW EXECUTE FUNCTION commercial_inquiry_guard();

      -- Sin DELETE, TRUNCATE ni REFERENCES; UPDATE solo de las columnas que cambian.
      GRANT SELECT, INSERT ON "CommercialInquiry" TO app;
      GRANT UPDATE ("name", "email", "phone", "message", "readAt", "archivedAt", "anonymizedAt", "updatedAt")
        ON "CommercialInquiry" TO app;
    `);
  },

  async down(run) {
    await run(`
      DROP TABLE IF EXISTS "CommercialInquiry";
      DROP FUNCTION IF EXISTS commercial_inquiry_guard();
    `);
  },
};
