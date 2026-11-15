import { randomUUID } from "node:crypto";
import {
  diffSnapshots,
  snapshotTenant,
  type IsolationWorld,
  type TenantKey,
} from "../../../test-utils/isolation-world.js";
import type { PanelCase, ParamFixtures, PublicCase, RouteCase } from "../engine/cases.js";
import { call, scan, shape, tenantMarkers } from "../engine/routes-engine.js";

/**
 * BLOG (M7-02): SEC-01 / SEC-02 / SEC-06 con las rutas REALES del panel (`/api/v1/posts*`, `/api/v1/metrics/posts`) y del sitio
 * (`/api/v1/public/posts*`). Cada tenant tiene una nota PUBLICADA sembrada con titulo y slug propios (`seed.ts`):
 *  - panel: un usuario de A que pide la nota de B recibe 404 identico al de un id inexistente (nunca 403) y B no cambia; las listas y
 *    las metricas por nota no traen filas de B; el `tenantId`, el autor y el estado del body se ignoran (el motor los inyecta);
 *  - publico: sin firma, firma de A declarando B, firma de B declarando A, clave inventada y firma vencida son 401 sin datos; el
 *    slug de B con la firma de A es 404 identico a un slug inexistente.
 */

type Row = { id: string };

/** Notas BORRADOR frescas de A y B, creadas como `migrator`: el caso las consume (archivar). */
async function freshDrafts(world: IsolationWorld): Promise<ParamFixtures> {
  const draft = async (tenant: TenantKey): Promise<string> => {
    const tenantId = world.seed[tenant].id;
    const { rows } = await world.migrator.query<Row>(
      `INSERT INTO "Post" ("tenantId","authorId") VALUES ($1,$2) RETURNING "id"`,
      [tenantId, world.seed[tenant].ownerId],
    );
    await world.migrator.query(
      `INSERT INTO "PostTranslation" ("postId","tenantId","locale","slug","title","contentJson")
       VALUES ($1,$2,'es',$3,'Borrador de aislamiento',$4::jsonb)`,
      [
        rows[0]!.id,
        tenantId,
        `borrador-iso-${randomUUID().slice(0, 8)}`,
        JSON.stringify({ type: "doc", content: [{ type: "paragraph" }] }),
      ],
    );
    return rows[0]!.id;
  };
  return { id: { own: await draft("a"), foreign: await draft("b") } };
}

const seeded = (world: IsolationWorld): ParamFixtures => ({
  id: { own: world.seed.a.postId, foreign: world.seed.b.postId },
});

/** Cuerpo valido que NO cambia la nota publicada sembrada de A (mismo titulo, sigue siendo publicable). */
const UPDATE_BODY = {
  translations: [
    {
      locale: "es",
      title: "Nota reservada A del blog semilla",
      excerpt: "Resumen reservado de la nota A",
      coverAlt: "Portada de la nota semilla",
      contentJson: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "Contenido reservado de la nota A del blog semilla de aislamiento, lo bastante largo para que la nota siga siendo publicable.",
              },
            ],
          },
        ],
      },
    },
  ],
};

const isoDay = (offsetDays: number): string =>
  new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);

const panelCase = (extra: Partial<PanelCase> = {}): PanelCase => ({ kind: "panel", ...extra });

const PUBLIC = "/api/v1/public";

const publicList: PublicCase = {
  kind: "public",
  query: { locale: "es" },
  ownStatus: [200],
  expectOwnMarkers: (world) => [world.seed.a.postTitle, world.seed.a.postSlug],
  forbidMarkers: (world) => tenantMarkers(world, "b"),
};

/**
 * `GET /public/posts/:locale/:slug`: la nota ajena se pide con un SLUG (no con un id) y `:locale` no es un id de recurso, asi que el
 * caso generico de ids propios y ajenos no aplica: se prueba aca completo (SEC-01 + SEC-02 + SEC-06 de lo publicado).
 */
const detailCase: RouteCase = {
  kind: "custom",
  covers: ["SEC-01", "SEC-02", "FUN-05"],
  run: async (world, route) => {
    const out: string[] = [];
    const key = `${route.method.toUpperCase()} ${route.path}`;
    const app = world.app;
    const a = world.seed.a.id;
    const b = world.seed.b.id;
    const own = `${PUBLIC}/posts/es/${world.seed.a.postSlug}`;
    const foreign = `${PUBLIC}/posts/es/${world.seed.b.postSlug}`;
    const missing = `${PUBLIC}/posts/es/${randomUUID()}`;
    const sign = (
      url: string,
      declared: string,
      signWith: "a" | "b" | "none",
      extra: { timestamp?: number } = {},
    ) =>
      world.signedHeaders({ method: "GET", url, declaredTenantId: declared, signWith, ...extra });
    const forbidden = tenantMarkers(world, "b");
    const before = await snapshotTenant(world.migrator, b);

    const now = Math.floor(world.clock.now().getTime() / 1000);
    const variants: Array<[string, Record<string, string>]> = [
      ["sin firma", {}],
      ["clave inventada", sign(own, a, "none")],
      ["firma de A declarando el tenant B (SEC-02)", sign(own, b, "a")],
      ["firma de B declarando el tenant A", sign(own, a, "b")],
      ["firma vencida", sign(own, a, "a", { timestamp: now - 3600 })],
    ];
    for (const [label, headers] of variants) {
      const reply = await call(app, "get", own, { headers });
      if (reply.status !== 401)
        out.push(`${key} · ${label}: respondio ${reply.status}, se esperaba 401`);
      scan(`${key} · ${label}`, reply.text, [...forbidden, world.seed.a.postTitle], out);
    }

    // Un slug que solo existe en B, con la firma valida de A: 404 igual a uno inexistente.
    const foreignReply = await call(app, "get", foreign, { headers: sign(foreign, a, "a") });
    const missingReply = await call(app, "get", missing, { headers: sign(missing, a, "a") });
    if (foreignReply.status !== 404) {
      out.push(
        `${key} · slug de B con firma de A: respondio ${foreignReply.status}, se esperaba 404`,
      );
    }
    if (shape(foreignReply) !== shape(missingReply)) {
      out.push(`${key} · el slug de B se distingue de uno inexistente`);
    }
    scan(`${key} · slug de B`, foreignReply.text, forbidden, out);

    // Control: A ve su nota y nada de B.
    const control = await call(app, "get", own, { headers: sign(own, a, "a") });
    if (control.status !== 200)
      out.push(`${key} · control de A: respondio ${control.status}, se esperaba 200`);
    if (!control.text.includes(world.seed.a.postTitle))
      out.push(`${key} · el control de A no devolvio su nota`);
    scan(`${key} · control de A`, control.text, forbidden, out);
    // El autor (usuario de A) nunca sale: ni su id, ni su email, ni su nombre.
    for (const leak of [world.seed.a.ownerId, world.seed.a.ownerEmail, "Usuario owner a"]) {
      if (control.text.includes(leak))
        out.push(`${key} · el detalle publico filtro datos del autor`);
    }
    // Con la firma de B, el slug de A no existe.
    const crossed = await call(app, "get", own, { headers: sign(own, b, "b") });
    if (crossed.status !== 404)
      out.push(`${key} · slug de A con firma de B: respondio ${crossed.status}, se esperaba 404`);
    scan(`${key} · slug de A con firma de B`, crossed.text, [world.seed.a.postTitle], out);

    const changed = diffSnapshots(before, await snapshotTenant(world.migrator, b));
    if (changed.length > 0) out.push(`${key}: el tenant B CAMBIO: ${changed.join(", ")}`);
    return out;
  },
};

export const BLOG_CASES: Record<string, RouteCase> = {
  "GET /api/v1/posts": panelCase({ expectOwnMarkers: (world) => [world.seed.a.postTitle] }),
  "POST /api/v1/posts": panelCase({
    body: {
      translations: [
        {
          locale: "es",
          title: "Nota nueva de aislamiento",
          contentJson: { type: "doc", content: [{ type: "paragraph" }] },
        },
      ],
    },
    ownStatus: [201],
  }),
  "POST /api/v1/posts/media/sign": panelCase({
    body: { type: "image", contentType: "image/jpeg", sizeBytes: 5000 },
    ownStatus: [200],
  }),
  "GET /api/v1/posts/:id": panelCase({ params: (world) => seeded(world) }),
  "PUT /api/v1/posts/:id": panelCase({
    params: (world) => seeded(world),
    body: UPDATE_BODY,
    ownStatus: [200],
  }),
  // draft -> archived: el primer rol lo logra; los siguientes reciben 409 (ya esta archivada).
  "POST /api/v1/posts/:id/transition": panelCase({
    params: freshDrafts,
    body: { to: "archived" },
    ownStatus: [200, 409],
  }),
  "GET /api/v1/metrics/posts": panelCase({
    query: { from: isoDay(-5), to: isoDay(1) },
    ownStatus: [200],
    expectOwnMarkers: (world) => [world.seed.a.postTitle],
  }),
  "GET /api/v1/public/posts": publicList,
  "GET /api/v1/public/posts/:locale/:slug": detailCase,
};
