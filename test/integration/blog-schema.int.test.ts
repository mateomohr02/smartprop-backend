import { randomUUID } from "node:crypto";
import { POST_TITLE_MAX, TIPTAP_MAX_BYTES } from "@smartprop/shared";
import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  PostListingModel,
  PostModel,
  PostTranslationModel,
  initModels,
} from "../../src/db/models/index.js";
import { createMigrator } from "../../src/db/migrator.js";
import { TenantGuardError } from "../../src/db/tenant-guard.js";
import { withTenantContext } from "../../src/shared/tenancy/index.js";
import { expectSqlState, inContext } from "../../test-utils/db-context.js";
import { connectSequelize, migrationsFrom, revertedDownTo } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

/**
 * Migraciones 024 (blog) y 025 (`post_interaction`) · M7-02: CHECKs, triggers, unicos, FK compuestas por tenant,
 * privilegios y RLS, contra un Postgres real. Cada prueba cubre una regla de `@smartprop/shared`, de D1.4 o de D18 que la
 * base tambien impone (defensa en profundidad: aunque el servicio fallara, la base lo frena).
 */
describe("migraciones 024 y 025 · blog (Postgres real)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let app: Client;
  let sequelize: Sequelize;
  let appSequelize: Sequelize;
  let tenantA: string;
  let tenantB: string;
  let userA: string;
  let userB: string;
  let tenantC: string;

  const TABLES = ["Post", "PostListing", "PostTranslation"];
  const DOC = { type: "doc", content: [{ type: "paragraph" }] };

  const scalar = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
    (await migrator.query<{ v: T }>(sql, params)).rows[0]!.v;
  const id = async (sql: string, params: unknown[]): Promise<string> =>
    (await migrator.query<{ id: string }>(sql, params)).rows[0]!.id;

  const failure = async (
    sql: string,
    params: unknown[] = [],
  ): Promise<{ code?: string; constraint?: string; message?: string } | null> => {
    try {
      await migrator.query(sql, params);
      return null;
    } catch (error) {
      return error as { code?: string; constraint?: string; message?: string };
    }
  };

  async function violates(
    sql: string,
    params: unknown[],
    code: string,
    constraint?: string,
  ): Promise<void> {
    const error = await failure(sql, params);
    expect(error, `se esperaba el error ${code} ${constraint ?? ""}`).not.toBeNull();
    expect(error?.code, error?.message).toBe(code);
    if (constraint) expect(error?.constraint, error?.message).toBe(constraint);
  }

  const newTenant = (slug: string): Promise<string> =>
    id(
      `INSERT INTO "Tenant" ("slug","timezone") VALUES ($1,'America/Argentina/Cordoba') RETURNING "id"`,
      [slug],
    );
  const newUser = (tenantId: string, email: string): Promise<string> =>
    id(
      `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash")
       VALUES ($1,'agent',$2,$2,'Autor','hash-de-prueba') RETURNING "id"`,
      [tenantId, email],
    );
  const newPost = (tenantId: string, authorId: string | null = null): Promise<string> =>
    id(`INSERT INTO "Post" ("tenantId","authorId") VALUES ($1,$2) RETURNING "id"`, [
      tenantId,
      authorId,
    ]);
  const addTranslation = (
    tenantId: string,
    postId: string,
    locale: string,
    slug: string,
    extra: { title?: string; content?: unknown } = {},
  ) =>
    migrator.query(
      `INSERT INTO "PostTranslation" ("postId","tenantId","locale","slug","title","contentJson")
       VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
      [
        postId,
        tenantId,
        locale,
        slug,
        extra.title ?? "Titulo de prueba",
        JSON.stringify(extra.content ?? DOC),
      ],
    );
  const newListing = async (tenantId: string): Promise<string> => {
    const type = await scalar<string>(
      `INSERT INTO "PropertyType" ("slug","name") VALUES ($1,'Casa') RETURNING "id" AS v`,
      [`casa-${randomUUID().slice(0, 8)}`],
    );
    const property = await id(
      `INSERT INTO "Property" ("tenantId","propertyTypeId","address") VALUES ($1,$2,'Calle falsa 123') RETURNING "id"`,
      [tenantId, type],
    );
    return id(
      `INSERT INTO "Listing" ("tenantId","propertyId","operation","priceCurrency") VALUES ($1,$2,'sale','USD') RETURNING "id"`,
      [tenantId, property],
    );
  };
  const publish = (postId: string) =>
    migrator.query(
      `UPDATE "Post" SET "status" = 'published', "publishedAt" = now() WHERE "id" = $1`,
      [postId],
    );

  beforeAll(async () => {
    pg = await startPostgres({ metricPartitions: { from: "2026-11-13", to: "2026-11-15" } });
    migrator = await pg.connect("migrator");
    app = await pg.connect("app");
    sequelize = connectSequelize(pg.migratorUri);
    appSequelize = connectSequelize(pg.appUri);
    initModels(appSequelize);
    tenantA = await newTenant("blog-a");
    tenantB = await newTenant("blog-b");
    userA = await newUser(tenantA, "autor-a@example.com");
    userB = await newUser(tenantB, "autor-b@example.com");
    tenantC = await newTenant("blog-c");
  }, 240_000);

  afterAll(async () => {
    await app?.end();
    await migrator?.end();
    await appSequelize?.close();
    await sequelize?.close();
    await pg?.stop();
  });

  describe("migracion: sube y baja", () => {
    const present = async (): Promise<string[]> =>
      (
        await migrator.query<{ tablename: string }>(
          `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1) ORDER BY 1`,
          [TABLES],
        )
      ).rows.map((row) => row.tablename);

    it("deja las 3 tablas con RLS habilitado y FORZADO, tenantId NOT NULL y politica tenant_isolation", async () => {
      expect(await present()).toEqual(TABLES);
      const { rows } = await migrator.query<{ relname: string; rls: boolean; force: boolean }>(
        `SELECT relname, relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class
         WHERE relkind = 'r' AND relname = ANY($1) ORDER BY 1`,
        [TABLES],
      );
      expect(rows.map((row) => [row.relname, row.rls, row.force])).toEqual(
        TABLES.map((table) => [table, true, true]),
      );
      for (const table of TABLES) {
        expect(
          await scalar<string>(
            `SELECT is_nullable AS v FROM information_schema.columns WHERE table_name = $1 AND column_name = 'tenantId'`,
            [table],
          ),
          table,
        ).toBe("NO");
        expect(
          await scalar<number>(
            `SELECT count(*)::int AS v FROM pg_policies WHERE tablename = $1 AND policyname = 'tenant_isolation'`,
            [table],
          ),
          `${table} sin tenant_isolation`,
        ).toBe(1);
        // Ninguna politica de superadmin ni de system: D20 no les da contenido del blog.
        expect(
          await scalar<number>(
            `SELECT count(*)::int AS v FROM pg_policies WHERE tablename = $1 AND policyname <> 'tenant_isolation'`,
            [table],
          ),
          `${table} con politicas extra`,
        ).toBe(0);
      }
    });

    it("las tres tablas tienen indices compuestos que empiezan por tenantId", async () => {
      for (const table of TABLES) {
        expect(
          await scalar<number>(
            `SELECT count(*)::int AS v FROM pg_index x
             JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = x.indkey[0]
             WHERE x.indrelid = format('%I', $1::text)::regclass AND a.attname = 'tenantId'`,
            [table],
          ),
          `${table} sin indice por tenantId`,
        ).toBeGreaterThan(0);
      }
    });

    it("down de la 025 y de la 024 quitan las tablas y los triggers; up los restaura", async () => {
      const api = createMigrator(sequelize);
      const toRevert = revertedDownTo("024-blog");
      const reverted = await api.down({ step: toRevert.length });
      expect(reverted.map((m) => m.name)).toEqual(toRevert);
      expect(await present()).toEqual([]);
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM pg_proc WHERE proname IN ('post_enforce_transition','post_translation_keep_published_slug')`,
        ),
      ).toBe(0);
      const applied = await api.up();
      expect(applied.map((m) => m.name)).toEqual(migrationsFrom("024-blog"));
      expect(await present()).toEqual(TABLES);
    });
  });

  describe("Post", () => {
    it("nace borrador: un INSERT en otro estado lo rechaza el trigger", async () => {
      await violates(
        `INSERT INTO "Post" ("tenantId","status","publishedAt") VALUES ($1,'published',now())`,
        [tenantA],
        "23514",
        "Post_insert_draft_check",
      );
    });

    it("el estado solo admite draft, published y archived (CHECK y trigger lo rechazan)", async () => {
      const post = await newPost(tenantA);
      const error = await failure(`UPDATE "Post" SET "status" = 'deleted' WHERE "id" = $1`, [post]);
      expect(error?.code, error?.message).toBe("23514");
      const inserted = await failure(
        `INSERT INTO "Post" ("tenantId","status") VALUES ($1,'deleted')`,
        [tenantA],
      );
      expect(inserted?.code, inserted?.message).toBe("23514");
    });

    it("una nota publicada necesita su primera fecha de publicacion", async () => {
      const post = await newPost(tenantA);
      await violates(
        `UPDATE "Post" SET "status" = 'published' WHERE "id" = $1`,
        [post],
        "23514",
        "Post_published_at_check",
      );
    });

    it("la maquina de estados de POST_TRANSITIONS: draft->published|archived, published->archived, archived->draft", async () => {
      const a = await newPost(tenantA);
      await publish(a);
      await violates(
        `UPDATE "Post" SET "status" = 'draft' WHERE "id" = $1`,
        [a],
        "23514",
        "Post_transition_check",
      );
      await migrator.query(`UPDATE "Post" SET "status" = 'archived' WHERE "id" = $1`, [a]);
      // archived no vuelve a published sin pasar por draft.
      await violates(
        `UPDATE "Post" SET "status" = 'published' WHERE "id" = $1`,
        [a],
        "23514",
        "Post_transition_check",
      );
      await migrator.query(`UPDATE "Post" SET "status" = 'draft' WHERE "id" = $1`, [a]);
      await migrator.query(`UPDATE "Post" SET "status" = 'published' WHERE "id" = $1`, [a]);
      const draftToArchived = await newPost(tenantA);
      await migrator.query(`UPDATE "Post" SET "status" = 'archived' WHERE "id" = $1`, [
        draftToArchived,
      ]);
    });

    it("el PRIMER publishedAt se conserva al archivar y republicar, y no se puede cambiar ni borrar", async () => {
      const post = await newPost(tenantA);
      await migrator.query(
        `UPDATE "Post" SET "status" = 'published', "publishedAt" = '2026-01-01T00:00:00Z' WHERE "id" = $1`,
        [post],
      );
      await violates(
        `UPDATE "Post" SET "publishedAt" = '2026-02-02T00:00:00Z' WHERE "id" = $1`,
        [post],
        "23514",
        "Post_published_at_kept_check",
      );
      await migrator.query(`UPDATE "Post" SET "status" = 'archived' WHERE "id" = $1`, [post]);
      await violates(
        `UPDATE "Post" SET "publishedAt" = NULL WHERE "id" = $1`,
        [post],
        "23514",
        "Post_published_at_kept_check",
      );
      await migrator.query(`UPDATE "Post" SET "status" = 'draft' WHERE "id" = $1`, [post]);
      await migrator.query(`UPDATE "Post" SET "status" = 'published' WHERE "id" = $1`, [post]);
      expect(
        await scalar<string>(
          `SELECT to_char("publishedAt" AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS v FROM "Post" WHERE "id" = $1`,
          [post],
        ),
      ).toBe("2026-01-01");
    });

    it("el tenant de una nota no cambia", async () => {
      const post = await newPost(tenantA);
      await violates(
        `UPDATE "Post" SET "tenantId" = $2 WHERE "id" = $1`,
        [post, tenantB],
        "23514",
        "Post_immutable_columns_check",
      );
    });

    it("la portada tiene que estar en la carpeta del blog del MISMO tenant", async () => {
      const ok = `smartprop/${tenantA}/blog/portada-1`;
      const post = await newPost(tenantA);
      await migrator.query(`UPDATE "Post" SET "coverCloudinaryId" = $2 WHERE "id" = $1`, [
        post,
        ok,
      ]);
      const bad: Array<[string, string]> = [
        ["de otro tenant", `smartprop/${tenantB}/blog/portada-1`],
        ["de la carpeta de inmuebles", `smartprop/${tenantA}/properties/x/portada`],
        ["con ..", `smartprop/${tenantA}/blog/../../${tenantB}/blog/x`],
        ["con //", `smartprop/${tenantA}/blog//x`],
        ["con segmento .", `smartprop/${tenantA}/blog/./x`],
        ["con espacio", `smartprop/${tenantA}/blog/mi foto`],
        ["con salto de linea", `smartprop/${tenantA}/blog/x\n`],
        ["demasiado largo", `smartprop/${tenantA}/blog/${"a".repeat(300)}`],
        ["sin carpeta", "portada-1"],
      ];
      for (const [label, value] of bad) {
        await violates(
          `UPDATE "Post" SET "coverCloudinaryId" = $2 WHERE "id" = $1`,
          [post, value],
          "23514",
          "Post_cover_folder_check",
        );
        expect(label.length).toBeGreaterThan(0);
      }
    });

    it("el autor es del mismo tenant (FK compuesta) y, si el usuario se elimina, solo se anula authorId", async () => {
      await violates(
        `INSERT INTO "Post" ("tenantId","authorId") VALUES ($1,$2)`,
        [tenantA, userB],
        "23503",
        "Post_author_fkey",
      );
      await newPost(tenantA, userA);
      const author = await newUser(tenantA, `baja-${randomUUID().slice(0, 6)}@example.com`);
      const post = await newPost(tenantA, author);
      await migrator.query(`DELETE FROM "User" WHERE "id" = $1`, [author]);
      expect(
        await scalar<string | null>(`SELECT "authorId" AS v FROM "Post" WHERE "id" = $1`, [post]),
      ).toBeNull();
      expect(
        await scalar<number>(`SELECT count(*)::int AS v FROM "Post" WHERE "id" = $1`, [post]),
      ).toBe(1);
    });
  });

  describe("PostTranslation", () => {
    it("el slug es unico por tenant + idioma (otro tenant o idioma puede repetirlo)", async () => {
      const a1 = await newPost(tenantA);
      const a2 = await newPost(tenantA);
      const b1 = await newPost(tenantB);
      await addTranslation(tenantA, a1, "es", "slug-unico");
      await expect(addTranslation(tenantA, a2, "es", "slug-unico")).rejects.toMatchObject({
        code: "23505",
        constraint: "PostTranslation_tenant_locale_slug_key",
      });
      await addTranslation(tenantA, a2, "pt", "slug-unico");
      await addTranslation(tenantB, b1, "es", "slug-unico");
    });

    it("una traduccion no apunta a una nota de otro tenant (FK compuesta, 23503)", async () => {
      const postA = await newPost(tenantA);
      await expect(addTranslation(tenantB, postA, "es", "cruzada")).rejects.toMatchObject({
        code: "23503",
        constraint: "PostTranslation_post_fkey",
      });
    });

    it("CHECKs de idioma, estado, slug, titulo y topes de texto (desde los enums de shared)", async () => {
      const post = await newPost(tenantA);
      const insert = (columns: string, values: unknown[]) =>
        failure(
          `INSERT INTO "PostTranslation" ("postId","tenantId","slug","title","contentJson",${columns})
           VALUES ($1,$2,'slug-chk','Titulo','${JSON.stringify(DOC)}'::jsonb,${values.map((_, i) => `$${String(i + 3)}`).join(",")})`,
          [post, tenantA, ...values],
        );
      expect((await insert(`"locale"`, ["fr"]))?.constraint).toBe("PostTranslation_locale_check");
      expect((await insert(`"locale","status"`, ["es", "published"]))?.constraint).toBe(
        "PostTranslation_status_check",
      );
      expect((await insert(`"locale","excerpt"`, ["es", "x".repeat(301)]))?.constraint).toBe(
        "PostTranslation_excerpt_check",
      );
      expect((await insert(`"locale","metaTitle"`, ["es", "x".repeat(71)]))?.constraint).toBe(
        "PostTranslation_metaTitle_check",
      );
      expect(
        (await insert(`"locale","metaDescription"`, ["es", "x".repeat(161)]))?.constraint,
      ).toBe("PostTranslation_metaDescription_check");
      expect((await insert(`"locale","coverAlt"`, ["es", "x".repeat(201)]))?.constraint).toBe(
        "PostTranslation_coverAlt_check",
      );
      for (const slug of ["Con-Mayusculas", "con espacio", "-empieza", "doble--guion", ""]) {
        await violates(
          `INSERT INTO "PostTranslation" ("postId","tenantId","locale","slug","title","contentJson")
           VALUES ($1,$2,'es',$3,'Titulo',$4::jsonb)`,
          [post, tenantA, slug, JSON.stringify(DOC)],
          "23514",
          "PostTranslation_slug_check",
        );
      }
      for (const title of ["", "   ", "x".repeat(POST_TITLE_MAX + 1)]) {
        await violates(
          `INSERT INTO "PostTranslation" ("postId","tenantId","locale","slug","title","contentJson")
           VALUES ($1,$2,'es','slug-titulo',$3,$4::jsonb)`,
          [post, tenantA, title, JSON.stringify(DOC)],
          "23514",
          "PostTranslation_title_check",
        );
      }
    });

    it("contentJson tiene que ser un documento del editor y no superar TIPTAP_MAX_BYTES", async () => {
      const post = await newPost(tenantA);
      const attempt = (content: unknown) =>
        failure(
          `INSERT INTO "PostTranslation" ("postId","tenantId","locale","slug","title","contentJson")
           VALUES ($1,$2,'es','slug-contenido','Titulo',$3::jsonb)`,
          [post, tenantA, JSON.stringify(content)],
        );
      for (const hostile of ["texto", [DOC], { type: "paragraph" }, { content: [] }, null]) {
        expect((await attempt(hostile))?.constraint, JSON.stringify(hostile)).toBe(
          "PostTranslation_contentJson_check",
        );
      }
      const huge = {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "x".repeat(TIPTAP_MAX_BYTES) }] },
        ],
      };
      expect((await attempt(huge))?.constraint).toBe("PostTranslation_contentJson_check");
      expect(await attempt(DOC)).toBeNull();
    });

    it("el slug de una nota que ya se publico NO cambia (trigger), el de un borrador si", async () => {
      const draft = await newPost(tenantA);
      await addTranslation(tenantA, draft, "es", "borrador-original");
      await migrator.query(
        `UPDATE "PostTranslation" SET "slug" = 'borrador-nuevo' WHERE "postId" = $1`,
        [draft],
      );
      const live = await newPost(tenantA);
      await addTranslation(tenantA, live, "es", "publicada-original");
      await publish(live);
      await violates(
        `UPDATE "PostTranslation" SET "slug" = 'publicada-nueva' WHERE "postId" = $1`,
        [live],
        "23514",
        "PostTranslation_slug_frozen_check",
      );
      // Archivada y vuelta a borrador: la URL ya pudo indexarse, el slug sigue congelado.
      await migrator.query(`UPDATE "Post" SET "status" = 'archived' WHERE "id" = $1`, [live]);
      await migrator.query(`UPDATE "Post" SET "status" = 'draft' WHERE "id" = $1`, [live]);
      await violates(
        `UPDATE "PostTranslation" SET "slug" = 'publicada-nueva' WHERE "postId" = $1`,
        [live],
        "23514",
        "PostTranslation_slug_frozen_check",
      );
      // El contenido si se edita.
      await migrator.query(
        `UPDATE "PostTranslation" SET "title" = 'Otro titulo' WHERE "postId" = $1`,
        [live],
      );
    });

    it("la nota, el tenant y el idioma de una traduccion no cambian", async () => {
      const post = await newPost(tenantA);
      await addTranslation(tenantA, post, "es", "fija-1");
      await violates(
        `UPDATE "PostTranslation" SET "locale" = 'pt' WHERE "postId" = $1`,
        [post],
        "23514",
        "PostTranslation_immutable_columns_check",
      );
    });

    it("borrar la nota arrastra sus traducciones y menciones (CASCADE)", async () => {
      const post = await newPost(tenantA);
      await addTranslation(tenantA, post, "es", "cascada-1");
      const listing = await newListing(tenantA);
      await migrator.query(
        `INSERT INTO "PostListing" ("postId","listingId","tenantId") VALUES ($1,$2,$3)`,
        [post, listing, tenantA],
      );
      await migrator.query(`DELETE FROM "Post" WHERE "id" = $1`, [post]);
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM "PostTranslation" WHERE "postId" = $1`,
          [post],
        ),
      ).toBe(0);
      expect(
        await scalar<number>(`SELECT count(*)::int AS v FROM "PostListing" WHERE "postId" = $1`, [
          post,
        ]),
      ).toBe(0);
    });
  });

  describe("PostListing", () => {
    it("una nota solo menciona publicaciones de SU tenant (FK compuesta, 23503) y no repite la misma", async () => {
      const post = await newPost(tenantA);
      const own = await newListing(tenantA);
      const foreign = await newListing(tenantB);
      await migrator.query(
        `INSERT INTO "PostListing" ("postId","listingId","tenantId") VALUES ($1,$2,$3)`,
        [post, own, tenantA],
      );
      await violates(
        `INSERT INTO "PostListing" ("postId","listingId","tenantId") VALUES ($1,$2,$3)`,
        [post, own, tenantA],
        "23505",
      );
      await violates(
        `INSERT INTO "PostListing" ("postId","listingId","tenantId") VALUES ($1,$2,$3)`,
        [post, foreign, tenantA],
        "23503",
        "PostListing_listing_fkey",
      );
      await violates(
        `INSERT INTO "PostListing" ("postId","listingId","tenantId") VALUES ($1,$2,$3)`,
        [post, foreign, tenantB],
        "23503",
        "PostListing_post_fkey",
      );
    });
  });

  describe("privilegios y RLS del rol app", () => {
    it("Post y PostTranslation: sin DELETE; PostListing: sin UPDATE (privilegios minimos)", async () => {
      const post = await newPost(tenantA);
      await addTranslation(tenantA, post, "es", "priv-1");
      const listing = await newListing(tenantA);
      await migrator.query(
        `INSERT INTO "PostListing" ("postId","listingId","tenantId") VALUES ($1,$2,$3)`,
        [post, listing, tenantA],
      );
      await inContext(app, { tenantId: tenantA }, async (client) => {
        await client.query("SAVEPOINT s1");
        await expectSqlState(client.query(`DELETE FROM "Post" WHERE "id" = $1`, [post]), "42501");
        await client.query("ROLLBACK TO s1");
        await expectSqlState(
          client.query(`DELETE FROM "PostTranslation" WHERE "postId" = $1`, [post]),
          "42501",
        );
        await client.query("ROLLBACK TO s1");
        await expectSqlState(
          client.query(`UPDATE "PostListing" SET "updatedAt" = now() WHERE "postId" = $1`, [post]),
          "42501",
        );
        await client.query("ROLLBACK TO s1");
        // Si puede leer, insertar y actualizar lo suyo.
        const own = await client.query(`SELECT 1 FROM "Post" WHERE "id" = $1`, [post]);
        expect(own.rowCount).toBe(1);
        await client.query(`UPDATE "Post" SET "updatedAt" = now() WHERE "id" = $1`, [post]);
        await client.query(`DELETE FROM "PostListing" WHERE "postId" = $1`, [post]);
      });
    });

    it("SEC-10/SEC-11: sin app.tenant_id, con otro tenant, como superadmin o system, el rol app ve 0 filas", async () => {
      const post = await newPost(tenantA);
      await addTranslation(tenantA, post, "es", "rls-1");
      for (const table of TABLES) {
        const visible = async (ctx: Parameters<typeof inContext>[1]) =>
          inContext(app, ctx, async (client) =>
            Number((await client.query(`SELECT count(*) AS n FROM "${table}"`)).rows[0].n),
          );
        expect(await visible(null), `${table} sin contexto`).toBe(0);
        expect(await visible({ tenantId: tenantC }), `${table} con otro tenant`).toBe(0);
        expect(await visible({ role: "superadmin" }), `${table} superadmin`).toBe(0);
        expect(await visible({ role: "system" }), `${table} system`).toBe(0);
        expect(
          await visible({ role: "superadmin", tenantId: tenantA }),
          `${table} superadmin con tenant`,
        ).toBe(0);
        expect(await visible({ tenantId: tenantA }), `${table} propio`).toBeGreaterThan(0);
      }
    });

    it("el rol app con el contexto de B no puede insertar filas de A (WITH CHECK)", async () => {
      await inContext(app, { tenantId: tenantB }, async (client) => {
        await expectSqlState(
          client.query(`INSERT INTO "Post" ("tenantId") VALUES ($1)`, [tenantA]),
          "42501",
        );
      });
    });
  });

  describe("guard del ORM", () => {
    it("los modelos de blog fallan cerrado sin tenantId en la consulta o con otro tenant", async () => {
      await withTenantContext(appSequelize, tenantA, async () => {
        await expect(PostModel.findAll()).rejects.toBeInstanceOf(TenantGuardError);
        await expect(PostModel.findAll({ where: { tenantId: tenantB } })).rejects.toBeInstanceOf(
          TenantGuardError,
        );
        await expect(PostTranslationModel.findAll({ where: {} })).rejects.toBeInstanceOf(
          TenantGuardError,
        );
        await expect(PostListingModel.destroy({ where: {} })).rejects.toBeInstanceOf(
          TenantGuardError,
        );
        await expect(PostModel.findAll({ where: { tenantId: tenantA } })).resolves.toBeDefined();
      });
    });
  });

  describe("025 · post_interaction en MetricEvent y MetricSummary", () => {
    it("ambas tablas aceptan post_interaction y siguen rechazando un tipo desconocido", async () => {
      const day = "2026-11-14";
      const insertEvent = (type: string) =>
        failure(
          `INSERT INTO "MetricEvent" ("id","tenantId","day","eventType","postId","device","locale","visitorDayHash","occurredAt")
           VALUES ($1,$2,$3::date,$4,$5,'mobile','es',repeat('a',64),$3::timestamptz)`,
          [randomUUID(), tenantA, `${day}T12:00:00Z`, type, randomUUID()],
        );
      expect(await insertEvent("post_interaction")).toBeNull();
      const rejected = await insertEvent("tipo_inventado");
      expect(rejected?.code, rejected?.message).toBe("23514");
      expect(rejected?.constraint).toBe("MetricEvent_eventType_check");
      await migrator.query(
        `INSERT INTO "MetricSummary" ("tenantId","day","eventType","entityId","count","uniqueVisitors","entries")
         VALUES ($1,$2,'post_interaction',$3,2,1,0)`,
        [tenantA, day, randomUUID()],
      );
      await violates(
        `INSERT INTO "MetricSummary" ("tenantId","day","eventType","count","uniqueVisitors","entries")
         VALUES ($1,$2,'tipo_inventado',1,1,0)`,
        [tenantA, day],
        "23514",
        "MetricSummary_eventType_check",
      );
    });

    it("el CHECK de MetricEvent se propaga a las particiones (una insercion directa en la particion tambien lo valida)", async () => {
      const { rows } = await migrator.query<{ relname: string }>(
        `SELECT c.relname FROM pg_inherits i JOIN pg_class c ON c.oid = i.inhrelid
         WHERE i.inhparent = '"MetricEvent"'::regclass ORDER BY 1 LIMIT 1`,
      );
      expect(rows.length).toBeGreaterThan(0);
      const definition = await scalar<string>(
        `SELECT pg_get_constraintdef(oid) AS v FROM pg_constraint
         WHERE conrelid = format('%I', $1::text)::regclass AND conname = 'MetricEvent_eventType_check'`,
        [rows[0]!.relname],
      );
      expect(definition).toContain("post_interaction");
    });
  });
});
