import {
  ALT_TEXT_MAX,
  CLOUDINARY_ROOT_FOLDER,
  LISTING_LOCALES,
  LISTING_SLUG_REGEX,
  POST_EXCERPT_MAX,
  POST_META_DESCRIPTION_MAX,
  POST_META_TITLE_MAX,
  POST_STATUSES,
  POST_TITLE_MAX,
  POST_TRANSITIONS,
  SLUG_MAX,
  TIPTAP_MAX_BYTES,
  TRANSLATION_STATUSES,
} from "@smartprop/shared";
import { tenantIsolationPolicy } from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * Blog (M7-02; D1.4, D5, D12, D17, D18, D20; docs/modelo-datos.md E03). Tres tablas de tenant: `Post` (la nota),
 * `PostTranslation` (el contenido por idioma) y `PostListing` (las publicaciones que la nota menciona).
 *
 * Aislamiento (smartprop-aislamiento):
 * - Las tres llevan `tenantId NOT NULL`, indices que empiezan por `tenantId` y RLS `ENABLE` + `FORCE` con la receta
 *   compartida `tenantIsolationPolicy()` (solo contexto de tenant plano).
 * - SIN politica ni grant para `superadmin` ni `system`: D20 no les da contenido del blog.
 * - Los hijos referencian a su padre con FK COMPUESTA `(parentId, tenantId)`: una fila de B no puede apuntar a una nota,
 *   una publicacion o un autor de A aunque alguien conozca el UUID (23503), incluso si fallara RLS.
 *
 * Decisiones propias de esta migracion (ver el reporte de M7-02):
 * - `PostTranslation` y `PostListing` tienen `tenantId` propio (decision de contrato de M7) y clave primaria compuesta
 *   (`postId, locale` y `postId, listingId`): el modelo de datos no les da `id`.
 * - `contentJson` es `jsonb` y guarda SOLO la salida normalizada de `parseTiptapDocument` (la API nunca persiste la
 *   entrada). La base agrega dos barreras: que sea un objeto `{ "type": "doc" }` y que no supere `TIPTAP_MAX_BYTES`.
 * - `Post.authorId` admite NULL: si el usuario se elimina, la FK compuesta solo anula `authorId` (como `Listing.agentId`).
 * - Privilegios del rol `app`: `Post` y `PostTranslation` sin DELETE (el diseño no define borrar notas ni traducciones:
 *   se archivan); `PostListing` sin UPDATE (la lista de menciones se reemplaza borrando e insertando).
 * - La maquina de estados (`POST_TRANSITIONS`, de `@smartprop/shared`: una sola fuente) se aplica tambien en la base
 *   con un trigger: INSERT solo como borrador, el primer `publishedAt` no cambia nunca, `tenantId` es inmutable y una
 *   nota publicada siempre tiene `publishedAt`.
 * - El slug de una traduccion cuya nota ya se publico alguna vez no cambia (la URL pudo indexarse); un trigger lo
 *   garantiza aunque el servicio fallara. El trigger NO es SECURITY DEFINER: lee `Post` bajo la RLS de quien escribe.
 * - La portada (`coverCloudinaryId`) debe estar en la carpeta del blog DEL MISMO tenant (`smartprop/<tenantId>/blog/`),
 *   sin `..`, `//` ni caracteres fuera de `[A-Za-z0-9_./-]`.
 */

const TENANT_TABLES = ["Post", "PostTranslation", "PostListing"] as const;

const GRANTS: Record<(typeof TENANT_TABLES)[number], string> = {
  Post: "SELECT, INSERT, UPDATE",
  PostTranslation: "SELECT, INSERT, UPDATE",
  PostListing: "SELECT, INSERT, DELETE",
};

function pgRegex(regex: RegExp): string {
  if (regex.source.includes("'")) throw new Error(`Regex no apta para SQL: ${regex.source}`);
  return regex.source;
}

/** Transiciones permitidas de la nota, generadas desde la unica fuente (`POST_TRANSITIONS`). */
function transitionAllowedSql(): string {
  const branches = POST_STATUSES.map((from) => {
    const targets = [from, ...POST_TRANSITIONS[from]];
    return `WHEN '${from}' THEN NEW."status" IN (${sqlList(targets)})`;
  });
  return `CASE OLD."status" ${branches.join(" ")} ELSE false END`;
}

export const migration: Migration = {
  name: "024-blog",
  async up(run) {
    await run(`
      CREATE TABLE "Post" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "authorId" uuid,
        "status" text NOT NULL DEFAULT 'draft',
        "coverCloudinaryId" text,
        "publishedAt" timestamptz,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Post_id_tenantId_key" UNIQUE ("id", "tenantId"),
        -- El autor es de la misma inmobiliaria; si el usuario se elimina, solo se anula authorId.
        CONSTRAINT "Post_author_fkey" FOREIGN KEY ("authorId", "tenantId")
          REFERENCES "User" ("id", "tenantId") ON DELETE SET NULL ("authorId"),
        CONSTRAINT "Post_status_check" CHECK ("status" IN (${sqlList(POST_STATUSES)})),
        -- Una nota publicada siempre tiene su primera fecha de publicacion.
        CONSTRAINT "Post_published_at_check" CHECK ("status" <> 'published' OR "publishedAt" IS NOT NULL),
        -- Carpeta del blog del MISMO tenant: sin ".." ni "//" ni controles ni caracteres fuera de la lista.
        CONSTRAINT "Post_cover_folder_check" CHECK (
          "coverCloudinaryId" IS NULL OR (
            char_length("coverCloudinaryId") <= 255
            AND "coverCloudinaryId" LIKE ('${CLOUDINARY_ROOT_FOLDER}/' || "tenantId"::text || '/blog/%')
            AND "coverCloudinaryId" ~ '^[A-Za-z0-9_./-]+$'
            AND "coverCloudinaryId" !~ '[.][.]' AND "coverCloudinaryId" !~ '(^|/)[.]+(/|$)'
            AND "coverCloudinaryId" !~ '//'
          )
        )
      );
      -- Lista del panel (por estado y por fecha) y consultas publicas (publicadas, mas recientes primero).
      CREATE INDEX "Post_tenantId_status_idx" ON "Post" ("tenantId", "status", "publishedAt" DESC);
      CREATE INDEX "Post_tenantId_updatedAt_idx" ON "Post" ("tenantId", "updatedAt" DESC);

      -- La maquina de estados y la inmutabilidad en la base. Una nota nace borrador (la API la publica con la
      -- transicion); el tenant no cambia; el PRIMER publishedAt se conserva al republicar.
      CREATE FUNCTION post_enforce_transition() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $fn$
        BEGIN
          IF TG_OP = 'INSERT' THEN
            IF NEW."status" <> 'draft' THEN
              RAISE EXCEPTION 'una nota nace como borrador'
                USING ERRCODE = 'check_violation', CONSTRAINT = 'Post_insert_draft_check';
            END IF;
            RETURN NEW;
          END IF;
          IF NEW."tenantId" IS DISTINCT FROM OLD."tenantId" THEN
            RAISE EXCEPTION 'el tenant de una nota no cambia'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'Post_immutable_columns_check';
          END IF;
          IF OLD."publishedAt" IS NOT NULL AND NEW."publishedAt" IS DISTINCT FROM OLD."publishedAt" THEN
            RAISE EXCEPTION 'la primera fecha de publicacion se conserva'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'Post_published_at_kept_check';
          END IF;
          IF NEW."status" IS NOT DISTINCT FROM OLD."status" THEN
            RETURN NEW;
          END IF;
          IF NOT (${transitionAllowedSql()}) THEN
            RAISE EXCEPTION 'transicion de estado no permitida: % -> %', OLD."status", NEW."status"
              USING ERRCODE = 'check_violation', CONSTRAINT = 'Post_transition_check';
          END IF;
          RETURN NEW;
        END
        $fn$;
      CREATE TRIGGER post_enforce_transition BEFORE INSERT OR UPDATE ON "Post"
        FOR EACH ROW EXECUTE FUNCTION post_enforce_transition();

      CREATE TABLE "PostTranslation" (
        "postId" uuid NOT NULL,
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "locale" text NOT NULL,
        "slug" text NOT NULL,
        "title" text NOT NULL,
        "excerpt" text NOT NULL DEFAULT '',
        "metaTitle" text,
        "metaDescription" text,
        "coverAlt" text,
        -- SOLO la salida normalizada de parseTiptapDocument (la API nunca guarda la entrada).
        "contentJson" jsonb NOT NULL,
        "status" text NOT NULL DEFAULT 'draft',
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("postId", "locale"),
        CONSTRAINT "PostTranslation_post_fkey" FOREIGN KEY ("postId", "tenantId")
          REFERENCES "Post" ("id", "tenantId") ON DELETE CASCADE,
        CONSTRAINT "PostTranslation_locale_check" CHECK ("locale" IN (${sqlList(LISTING_LOCALES)})),
        CONSTRAINT "PostTranslation_status_check" CHECK ("status" IN (${sqlList(TRANSLATION_STATUSES)})),
        CONSTRAINT "PostTranslation_slug_check"
          CHECK (char_length("slug") <= ${SLUG_MAX} AND "slug" ~ '${pgRegex(LISTING_SLUG_REGEX)}'),
        CONSTRAINT "PostTranslation_title_check" CHECK (char_length(btrim("title")) BETWEEN 1 AND ${POST_TITLE_MAX}),
        CONSTRAINT "PostTranslation_excerpt_check" CHECK (char_length("excerpt") <= ${POST_EXCERPT_MAX}),
        CONSTRAINT "PostTranslation_metaTitle_check"
          CHECK ("metaTitle" IS NULL OR char_length("metaTitle") <= ${POST_META_TITLE_MAX}),
        CONSTRAINT "PostTranslation_metaDescription_check"
          CHECK ("metaDescription" IS NULL OR char_length("metaDescription") <= ${POST_META_DESCRIPTION_MAX}),
        CONSTRAINT "PostTranslation_coverAlt_check"
          CHECK ("coverAlt" IS NULL OR char_length("coverAlt") <= ${ALT_TEXT_MAX}),
        CONSTRAINT "PostTranslation_contentJson_check" CHECK (
          jsonb_typeof("contentJson") = 'object' AND COALESCE("contentJson" ->> 'type', '') = 'doc'
          AND octet_length("contentJson"::text) <= ${TIPTAP_MAX_BYTES}
        ),
        -- Resolver URL -> nota (modelo-datos.md §6). Una archivada conserva su slug.
        CONSTRAINT "PostTranslation_tenant_locale_slug_key" UNIQUE ("tenantId", "locale", "slug")
      );
      CREATE INDEX "PostTranslation_tenantId_postId_idx" ON "PostTranslation" ("tenantId", "postId");

      -- El slug de una nota ya publicada alguna vez no cambia. Sin SECURITY DEFINER: lee Post bajo la RLS de quien escribe.
      CREATE FUNCTION post_translation_keep_published_slug() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $fn$
        BEGIN
          IF NEW."slug" IS DISTINCT FROM OLD."slug" AND EXISTS (
            SELECT 1 FROM public."Post" p
            WHERE p."id" = OLD."postId" AND p."tenantId" = OLD."tenantId" AND p."publishedAt" IS NOT NULL
          ) THEN
            RAISE EXCEPTION 'el slug de una nota ya publicada no cambia'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'PostTranslation_slug_frozen_check';
          END IF;
          IF NEW."postId" IS DISTINCT FROM OLD."postId" OR NEW."tenantId" IS DISTINCT FROM OLD."tenantId"
             OR NEW."locale" IS DISTINCT FROM OLD."locale" THEN
            RAISE EXCEPTION 'la nota, el tenant y el idioma de una traduccion no cambian'
              USING ERRCODE = 'check_violation', CONSTRAINT = 'PostTranslation_immutable_columns_check';
          END IF;
          RETURN NEW;
        END
        $fn$;
      CREATE TRIGGER post_translation_keep_published_slug BEFORE UPDATE ON "PostTranslation"
        FOR EACH ROW EXECUTE FUNCTION post_translation_keep_published_slug();

      CREATE TABLE "PostListing" (
        "postId" uuid NOT NULL,
        "listingId" uuid NOT NULL,
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        PRIMARY KEY ("postId", "listingId"),
        CONSTRAINT "PostListing_post_fkey" FOREIGN KEY ("postId", "tenantId")
          REFERENCES "Post" ("id", "tenantId") ON DELETE CASCADE,
        -- Solo se elimina un borrador de publicacion: la mencion cae con el.
        CONSTRAINT "PostListing_listing_fkey" FOREIGN KEY ("listingId", "tenantId")
          REFERENCES "Listing" ("id", "tenantId") ON DELETE CASCADE
      );
      CREATE INDEX "PostListing_tenantId_postId_idx" ON "PostListing" ("tenantId", "postId");
      -- "Que notas mencionan esta publicacion" (revalidacion y futuras vistas).
      CREATE INDEX "PostListing_tenantId_listingId_idx" ON "PostListing" ("tenantId", "listingId");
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
      DROP FUNCTION IF EXISTS post_translation_keep_published_slug();
      DROP FUNCTION IF EXISTS post_enforce_transition();
    `);
  },
};
