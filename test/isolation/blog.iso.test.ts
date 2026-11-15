import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { MODEL_REGISTRY, type ModelRegistration } from "../../src/db/tenant-models.js";
import { FakeSiteRevalidator } from "../../src/integrations/revalidate/index.js";
import { FakeClock } from "../../src/shared/clock/index.js";
import { createAesGcmCipher } from "../../src/shared/crypto/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { createRevalidateHandler } from "../../src/worker/handlers/revalidate.handler.js";
import { countRows, expectSqlState, inContext } from "../../test-utils/db-context.js";
import {
  diffSnapshots,
  snapshotTenant,
  startIsolationWorld,
} from "../../test-utils/isolation-world.js";
import { clearOutbox, insertJob, outboxRows } from "../../test-utils/outbox.js";

/**
 * Blog (M7-02): aislamiento de las tres tablas nuevas (`Post`, `PostTranslation`, `PostListing`; migracion 024) y del job
 * `revalidate` con payload de nota (SEC-09 / SEC-12). Las RUTAS del blog las genera `routes.iso.test.ts` desde el registro
 * (casos en `cases/blog-cases.ts`); el catalogo de RLS (`rls.iso.test.ts`) ya exige RLS forzado en toda tabla con `tenantId`.
 * Aca se prueba lo especifico: sin acceso de superadmin ni de system, FK compuestas por tenant, filas propias y SEC-10.
 */
const world = await startIsolationWorld();
const { seed } = world;
const BLOG_TABLES = ["Post", "PostListing", "PostTranslation"] as const;

afterAll(async () => {
  await world.stop();
});

const idsOf = (tenant: "a" | "b"): Record<(typeof BLOG_TABLES)[number], [string, string]> => ({
  Post: ["id", seed[tenant].postId],
  PostTranslation: ["postId", seed[tenant].postId],
  PostListing: ["postId", seed[tenant].postId],
});

describe("blog · el catalogo de la suite reconoce las tres tablas", () => {
  it("estan registradas como tenant-column, sin permisos fuera de tenant, con RLS forzado y UNA sola politica (tenant plano)", async () => {
    const registry = MODEL_REGISTRY as Record<string, ModelRegistration>;
    for (const table of BLOG_TABLES) {
      const entry = registry[table];
      expect(entry?.scope, table).toBe("tenant-column");
      expect(entry?.superadminRead, table).toBeUndefined();
      expect(entry?.nullInsert, table).toBeUndefined();
      expect(entry?.superadminAuditInsert, table).toBeUndefined();
      expect(entry?.superadminSelf, table).toBeUndefined();
      const { rows } = await world.migrator.query<{ rls: boolean; force: boolean }>(
        `SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class WHERE relname = $1 AND relkind = 'r'`,
        [table],
      );
      expect(rows[0], table).toEqual({ rls: true, force: true });
      const { rows: policies } = await world.migrator.query<{
        policyname: string;
        qual: string | null;
        with_check: string | null;
      }>(
        `SELECT policyname, qual, with_check FROM pg_policies WHERE schemaname = 'public' AND tablename = $1`,
        [table],
      );
      expect(
        policies.map((p) => p.policyname),
        table,
      ).toEqual(["tenant_isolation"]);
      for (const expr of [policies[0]?.qual, policies[0]?.with_check]) {
        expect(expr, table).toContain("app.tenant_id");
        expect(expr, table).toContain("app.role");
        expect(expr, table).not.toMatch(/superadmin|system/);
      }
    }
  });

  it("los privilegios del rol app coinciden con el registro (sin DELETE de notas ni traducciones, sin UPDATE de menciones)", async () => {
    const privilegesOf = async (table: string): Promise<string[]> => {
      const out: string[] = [];
      for (const privilege of [
        "SELECT",
        "INSERT",
        "UPDATE",
        "DELETE",
        "TRUNCATE",
        "REFERENCES",
        "TRIGGER",
      ]) {
        const { rows } = await world.migrator.query<{ ok: boolean }>(
          `SELECT has_table_privilege('app', format('%I', $1::text), $2) AS ok`,
          [table, privilege],
        );
        if (rows[0]!.ok) out.push(privilege);
      }
      return out;
    };
    const registry = MODEL_REGISTRY as Record<string, ModelRegistration>;
    for (const table of BLOG_TABLES) {
      expect(await privilegesOf(table), table).toEqual([...(registry[table]!.appPrivileges ?? [])]);
    }
    expect(await privilegesOf("Post")).toEqual(["SELECT", "INSERT", "UPDATE"]);
    expect(await privilegesOf("PostTranslation")).toEqual(["SELECT", "INSERT", "UPDATE"]);
    expect(await privilegesOf("PostListing")).toEqual(["SELECT", "INSERT", "DELETE"]);
    // `readonly` no tiene acceso al blog (el contenido es del tenant).
    for (const table of BLOG_TABLES) {
      const { rows } = await world.migrator.query<{ ok: boolean }>(
        `SELECT has_table_privilege('readonly', format('%I', $1::text), 'SELECT') AS ok`,
        [table],
      );
      expect(rows[0]!.ok, `readonly en ${table}`).toBe(false);
    }
  });

  it("SEC-13 · la migracion 024 no agrega funciones SECURITY DEFINER (los triggers corren con los derechos de quien escribe)", async () => {
    const names = ["post_enforce_transition", "post_translation_keep_published_slug"];
    const { rows } = await world.migrator.query<{ proname: string; prosecdef: boolean }>(
      `SELECT proname, prosecdef FROM pg_proc WHERE proname = ANY($1) ORDER BY proname`,
      [names],
    );
    expect(rows.map((row) => row.proname)).toEqual([...names].sort());
    expect(rows.every((row) => !row.prosecdef)).toBe(true);
  });
});

describe("blog · A y B ven solo lo suyo (SEC-10, SEC-11, SEC-12)", () => {
  it("las tres tablas tienen filas sembradas para A y para B", async () => {
    for (const table of BLOG_TABLES) {
      for (const tenantId of [seed.a.id, seed.b.id]) {
        expect(
          await countRows(world.migrator, table, `"tenantId" = '${tenantId}'`),
          table,
        ).toBeGreaterThan(0);
      }
    }
  });

  it("SEC-10 · sin app.tenant_id las tres tablas devuelven 0 filas", async () => {
    for (const table of BLOG_TABLES) {
      expect(await countRows(world.appClient, table), table).toBe(0);
      await inContext(world.appClient, null, async (c) => {
        expect(await countRows(c, table), `${table} en transaccion sin contexto`).toBe(0);
      });
    }
  });

  it("SEC-11 · superadmin y system (con o sin tenant) no leen el blog de ningun tenant", async () => {
    for (const ctx of [
      { role: "superadmin" as const },
      { role: "system" as const },
      { role: "superadmin" as const, tenantId: seed.a.id },
      { role: "system" as const, tenantId: seed.a.id },
      { role: "superadmin" as const, userId: world.adminIds.a },
    ]) {
      await inContext(world.appClient, ctx, async (c) => {
        for (const table of BLOG_TABLES) {
          expect(await countRows(c, table), `${table} con ${JSON.stringify(ctx)}`).toBe(0);
        }
      });
    }
  });

  it("A no ve las filas de B (ni por listado ni por id) y lo propio es todo lo que ve; y viceversa", async () => {
    for (const [mine, other] of [
      ["a", "b"],
      ["b", "a"],
    ] as const) {
      await inContext(world.appClient, { tenantId: seed[mine].id }, async (c) => {
        for (const table of BLOG_TABLES) {
          const [theirColumn, theirValue] = idsOf(other)[table];
          const [ownColumn, ownValue] = idsOf(mine)[table];
          expect(
            await countRows(c, table, `"tenantId" = '${seed[other].id}'`),
            `${table} listado`,
          ).toBe(0);
          expect(
            await countRows(c, table, `"${theirColumn}" = '${theirValue}'`),
            `${table} por id`,
          ).toBe(0);
          expect(
            await countRows(c, table, `"${ownColumn}" = '${ownValue}'`),
            `${table} propio`,
          ).toBeGreaterThan(0);
          expect(await countRows(c, table), `${table} total`).toBe(
            await countRows(c, table, `"tenantId" = '${seed[mine].id}'`),
          );
        }
      });
    }
  });

  it("el mismo slug puede existir en A y en B: la busqueda por (idioma, slug) devuelve solo la traduccion del propio tenant", async () => {
    // Misma URL en dos inmobiliarias: unica por tenant + idioma, no global.
    const slug = `compartido-${randomUUID().slice(0, 8)}`;
    const posts: Array<{ id: string; tenant: "a" | "b" }> = [];
    for (const tenant of ["a", "b"] as const) {
      const { rows } = await world.migrator.query<{ id: string }>(
        `INSERT INTO "Post" ("tenantId") VALUES ($1) RETURNING "id"`,
        [seed[tenant].id],
      );
      posts.push({ id: rows[0]!.id, tenant });
      await world.migrator.query(
        `INSERT INTO "PostTranslation" ("postId","tenantId","locale","slug","title","contentJson")
         VALUES ($1,$2,'es',$3,'Compartido',$4::jsonb)`,
        [rows[0]!.id, seed[tenant].id, slug, JSON.stringify({ type: "doc", content: [] })],
      );
    }
    for (const post of posts) {
      await inContext(world.appClient, { tenantId: seed[post.tenant].id }, async (c) => {
        const found = await c.query<{ postId: string }>(
          `SELECT "postId" FROM "PostTranslation" WHERE "locale" = 'es' AND "slug" = $1`,
          [slug],
        );
        expect(found.rows).toEqual([{ postId: post.id }]);
      });
    }
  });

  it("B no puede insertar filas con el tenantId de A (42501)", async () => {
    await inContext(world.appClient, { tenantId: seed.b.id }, (c) =>
      expectSqlState(c.query(`INSERT INTO "Post" ("tenantId") VALUES ($1)`, [seed.a.id]), "42501"),
    );
    await inContext(world.appClient, { tenantId: seed.b.id }, (c) =>
      expectSqlState(
        c.query(
          `INSERT INTO "PostTranslation" ("postId","tenantId","locale","slug","title","contentJson")
           VALUES ($1,$2,'pt','x-cruzado','X',$3::jsonb)`,
          [seed.a.postId, seed.a.id, JSON.stringify({ type: "doc", content: [] })],
        ),
        "42501",
      ),
    );
  });

  it("la FK compuesta impide que una fila de B apunte a una nota o a una publicacion de A, aun declarando el tenantId propio (23503)", async () => {
    const cases: Array<[string, unknown[]]> = [
      [
        `INSERT INTO "PostTranslation" ("postId","tenantId","locale","slug","title","contentJson")
         VALUES ($1,$2,'pt','x-fk','X','{"type":"doc","content":[]}'::jsonb)`,
        [seed.a.postId, seed.b.id],
      ],
      [
        `INSERT INTO "PostListing" ("postId","listingId","tenantId") VALUES ($1,$2,$3)`,
        [seed.a.postId, seed.b.listingId, seed.b.id],
      ],
      [
        `INSERT INTO "PostListing" ("postId","listingId","tenantId") VALUES ($1,$2,$3)`,
        [seed.b.postId, seed.a.listingId, seed.b.id],
      ],
      [`INSERT INTO "Post" ("tenantId","authorId") VALUES ($1,$2)`, [seed.b.id, seed.a.ownerId]],
    ];
    for (const [sql, params] of cases) {
      // Con rol migrator (sin RLS) la FK compuesta es la unica defensa: debe frenar igual.
      await world.migrator.query("BEGIN");
      try {
        await expectSqlState(world.migrator.query(sql, params), "23503");
      } finally {
        await world.migrator.query("ROLLBACK");
      }
      await inContext(world.appClient, { tenantId: seed.b.id }, (c) =>
        expectSqlState(c.query(sql, params), "23503"),
      );
    }
  });

  it("B no modifica ni borra el blog de A (0 filas afectadas) y A queda intacto", async () => {
    const before = await snapshotTenant(world.migrator, seed.a.id);
    await inContext(world.appClient, { tenantId: seed.b.id }, async (c) => {
      for (const sql of [
        `UPDATE "Post" SET "updatedAt" = now() WHERE "id" = $1`,
        `UPDATE "PostTranslation" SET "title" = 'Hackeado' WHERE "postId" = $1`,
        `DELETE FROM "PostListing" WHERE "postId" = $1`,
      ]) {
        expect((await c.query(sql, [seed.a.postId])).rowCount, sql).toBe(0);
      }
    });
    expect(diffSnapshots(before, await snapshotTenant(world.migrator, seed.a.id))).toEqual([]);
  });
});

describe("blog · job `revalidate` con payload de nota (SEC-09 / SEC-12)", () => {
  const cipher = createAesGcmCipher([randomBytes(32).toString("base64")]);
  const START = "2026-11-11T12:00:00.000Z";

  async function setSites(): Promise<void> {
    await world.migrator.query("BEGIN");
    try {
      await world.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      for (const tenant of [seed.a.id, seed.b.id]) {
        await world.migrator.query(
          `UPDATE "Tenant" SET "domain" = $2, "revalidateSecretEnc" = $3 WHERE "id" = $1`,
          [
            tenant,
            `iso-${tenant.slice(0, 8)}.example.com`,
            cipher.encrypt(randomBytes(12).toString("hex"), tenant),
          ],
        );
      }
      await world.migrator.query("COMMIT");
    } catch (error) {
      await world.migrator.query("ROLLBACK");
      throw error;
    }
  }

  async function run(tenantIds: string[] | undefined, calls: FakeSiteRevalidator) {
    const registry = new HandlerRegistry().register(
      "revalidate",
      createRevalidateHandler({
        sequelize: world.sequelize,
        revalidator: calls,
        cipher,
        logger: { info() {}, warn() {} },
        maxAttempts: 3,
      }),
    );
    const clock = new FakeClock(START);
    return createOutboxRunner({
      sequelize: world.sequelize,
      registry,
      jitter: () => 0,
      config: { backoffBaseMs: 1_000, backoffMaxMs: 60_000, maxAttempts: 3 },
    }).runOnce(clock, tenantIds ? { tenantIds } : {});
  }

  async function seedJobs(): Promise<{ a: string; b: string }> {
    await clearOutbox(world.migrator);
    await setSites();
    const due = new FakeClock(START).now();
    const a = await insertJob(world.migrator, {
      tenantId: seed.a.id,
      type: "revalidate",
      key: "iso:blog:a",
      nextRunAt: due,
      payload: { postId: seed.a.postId, event: "post.updated" },
    });
    const b = await insertJob(world.migrator, {
      tenantId: seed.b.id,
      type: "revalidate",
      key: "iso:blog:b",
      nextRunAt: due,
      payload: { postId: seed.b.postId, event: "post.updated" },
    });
    return { a, b };
  }

  it("SEC-09 · corrido para A con datos de B presentes: solo invalida los tags de A, B no cambia y su job sigue pendiente", async () => {
    const jobs = await seedJobs();
    const beforeB = await snapshotTenant(world.migrator, seed.b.id);
    const site = new FakeSiteRevalidator();
    const summary = await run([seed.a.id], site);
    expect(summary).toMatchObject({ claimed: 1, done: 1, failed: 0 });
    expect(site.calls).toHaveLength(1);
    expect(site.calls[0]!.host).toBe(`iso-${seed.a.id.slice(0, 8)}.example.com`);
    expect(site.calls[0]!.tags).toEqual([
      `tenant:${seed.a.id}:posts`,
      `tenant:${seed.a.id}:sitemap`,
      `post:${seed.a.postId}`,
    ]);
    const text = JSON.stringify(site.calls);
    for (const leak of [seed.b.id, seed.b.postId, seed.b.postTitle, seed.b.postSlug]) {
      expect(text, leak).not.toContain(leak);
    }
    expect(diffSnapshots(beforeB, await snapshotTenant(world.migrator, seed.b.id))).toEqual([]);
    const [bJob] = await outboxRows(world.migrator, `"id" = '${jobs.b}'`);
    expect([bJob?.status, bJob?.attempts]).toEqual(["pending", 0]);
  });

  it("SEC-12 · corrido para B, el estado de A no cambia (simetria)", async () => {
    const jobs = await seedJobs();
    const beforeA = await snapshotTenant(world.migrator, seed.a.id);
    const site = new FakeSiteRevalidator();
    await run([seed.b.id], site);
    expect(site.calls.map((c) => c.tags)).toEqual([
      [`tenant:${seed.b.id}:posts`, `tenant:${seed.b.id}:sitemap`, `post:${seed.b.postId}`],
    ]);
    expect(diffSnapshots(beforeA, await snapshotTenant(world.migrator, seed.a.id))).toEqual([]);
    const [aJob] = await outboxRows(world.migrator, `"id" = '${jobs.a}'`);
    expect(aJob?.status).toBe("pending");
  });

  it("pasada completa: cada job corre en la transaccion de SU tenant, con los tags de SU tenant", async () => {
    await seedJobs();
    const site = new FakeSiteRevalidator();
    expect(await run(undefined, site)).toMatchObject({ claimed: 2, done: 2 });
    for (const call of site.calls) {
      const tenants = new Set(
        call.tags.flatMap((tag) => /^tenant:([0-9a-f-]{36}):/.exec(tag)?.[1] ?? []),
      );
      expect(tenants.size).toBe(1);
    }
  });
});
