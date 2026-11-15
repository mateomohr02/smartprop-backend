import {
  PublicPostDetailDtoSchema,
  PublicPostsPageDtoSchema,
  type SiteLocales,
} from "@smartprop/shared";
import type { Transaction } from "sequelize";
import { describe, expect, it } from "vitest";
import type { PublicListingRepository } from "../../db/repositories/public-listing.repository.js";
import type {
  PostSitemapRow,
  PostTranslationRefRow,
  PublicPostCardRow,
  PublicPostDetailRow,
  PublicPostRepository,
} from "../../db/repositories/public-post.repository.js";
import type { TenantSiteRepository } from "../../db/repositories/tenant-site.repository.js";
import { defaultSiteConfig } from "../../db/seeds/data/default-site-config.js";
import { runWithContext } from "../../shared/tenancy/context.js";
import {
  PublicPostParamsSchema,
  buildSitemapPosts,
  createPublicPostService,
} from "./blog.public.service.js";

const TENANT = "3f2b8c1e-5d4a-4b6e-9a7c-1d2e3f4a5b6c";
const POST = "4a3c9d2f-6e5b-4c7f-8b8d-2e3f4a5b6c7d";
const inContext = <T>(fn: () => Promise<T>): Promise<T> =>
  runWithContext(
    {
      kind: "tenant",
      tenantId: TENANT,
      userId: null,
      auditTenantId: null,
      transaction: {} as Transaction,
    },
    fn,
  );

const DOC = {
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "Hola mundo" }] }],
};

const ref = (
  locale: "es" | "pt" | "en",
  status: "draft" | "approved",
  slug = `nota-${locale}`,
): PostTranslationRefRow => ({ locale, status, slug, title: `Nota ${locale}` });

const detailRow = (overrides: Partial<PublicPostDetailRow> = {}): PublicPostDetailRow => ({
  id: POST,
  coverCloudinaryId: `smartprop/${TENANT}/blog/portada`,
  publishedAt: new Date("2026-11-01T00:00:00Z"),
  updatedAt: new Date("2026-11-02T00:00:00Z"),
  slug: "nota-es",
  title: "Nota es",
  excerpt: "Resumen",
  metaTitle: null,
  metaDescription: null,
  coverAlt: "Alt es",
  mainCoverAlt: "Alt es",
  contentJson: DOC,
  ...overrides,
});

interface Fakes {
  status: "draft" | "published" | "archived";
  refs: PostTranslationRefRow[];
  detail: PublicPostDetailRow | null;
  config: unknown;
  published: boolean;
  features: readonly string[];
  cards: PublicPostCardRow[];
  total: number;
  mentioned: string[];
  calls: string[];
}

function build(overrides: Partial<Fakes> = {}) {
  const fake: Fakes = {
    status: "published",
    refs: [ref("es", "draft")],
    detail: detailRow(),
    config: defaultSiteConfig({ locales: ["es", "pt"] }),
    published: true,
    features: ["i18n", "blog"],
    cards: [],
    total: 0,
    mentioned: [],
    calls: [],
    ...overrides,
  };
  const sites: TenantSiteRepository = {
    findPublished: () =>
      Promise.resolve(
        fake.published
          ? {
              config: fake.config,
              version: 1,
              publishedAt: new Date("2026-11-10T00:00:00Z"),
              domain: "inmo.example.com",
              legalName: null,
              brokerLicense: null,
            }
          : null,
      ),
  };
  const posts = {
    searchCards: (_filter: unknown, options: { limit: number; offset: number }) => {
      fake.calls.push(`cards:${String(options.limit)}:${String(options.offset)}`);
      return Promise.resolve({ rows: fake.cards, total: fake.total });
    },
    findByUrl: (_locale: string, slug: string) => {
      fake.calls.push("findByUrl");
      return Promise.resolve(slug === "inexistente" ? null : { id: POST, status: fake.status });
    },
    translationRefs: () => Promise.resolve(fake.refs),
    detail: () => {
      fake.calls.push("detail");
      return Promise.resolve(fake.detail);
    },
    mentionedListingIds: () => Promise.resolve(fake.mentioned),
    sitemapRows: () => Promise.resolve([]),
  } as unknown as PublicPostRepository;
  const listings = {
    activeLocalities: () => Promise.resolve([]),
    searchCards: () => {
      fake.calls.push("listingCards");
      return Promise.resolve({ rows: [], total: 0 });
    },
  } as unknown as PublicListingRepository;
  const service = createPublicPostService({
    sites,
    posts,
    listings,
    features: { enabledFeatures: () => Promise.resolve(fake.features as never) },
    locationKey: "clave-de-prueba-clave-de-prueba!!",
  });
  return { service, fake };
}

const card = (overrides: Partial<PublicPostCardRow> = {}): PublicPostCardRow => ({
  id: POST,
  slug: "nota-es",
  title: "Nota es",
  excerpt: "Resumen",
  coverCloudinaryId: `smartprop/${TENANT}/blog/portada`,
  coverAlt: "Alt es",
  mainCoverAlt: "Alt es",
  contentJson: DOC,
  publishedAt: new Date("2026-11-01T00:00:00Z"),
  ...overrides,
});

describe("blog publico · getPost (ramas de acceso: D1.1, D1.4, FUN-05, FUN-07)", () => {
  const get = (service: ReturnType<typeof build>["service"], locale: "es" | "pt" | "en" = "es") =>
    inContext(() => service.getPost({ locale, slug: "nota-es" }));

  it("publicada con traduccion en el idioma principal: 200 (sin aprobacion) y DTO valido", async () => {
    const { service } = build();
    const result = await get(service);
    expect(result.kind).toBe("ok");
    if (result.kind === "ok") PublicPostDetailDtoSchema.parse(result.post);
  });

  it("borrador, archivada o inexistente: not_found sin leer nada mas (no hay diferencia observable)", async () => {
    for (const status of ["draft", "archived"] as const) {
      const { service, fake } = build({ status });
      expect(await get(service)).toEqual({ kind: "not_found" });
      expect(fake.calls).not.toContain("detail");
    }
    const { service } = build();
    expect(await inContext(() => service.getPost({ locale: "es", slug: "inexistente" }))).toEqual({
      kind: "not_found",
    });
  });

  it("la feature `blog` apagada oculta la nota (D1.1)", async () => {
    const { service } = build({ features: ["i18n"] });
    expect(await get(service)).toEqual({ kind: "not_found" });
  });

  it("traduccion en otro idioma: solo si esta aprobada; sin aprobar o inexistente es not_found", async () => {
    const draft = build({ refs: [ref("es", "draft"), ref("pt", "draft")] });
    expect(await get(draft.service, "pt")).toEqual({ kind: "not_found" });
    const absent = build({ refs: [ref("es", "draft")] });
    expect(await get(absent.service, "pt")).toEqual({ kind: "not_found" });
    const approved = build({
      refs: [ref("es", "draft"), ref("pt", "approved")],
      detail: detailRow({ slug: "nota-pt", title: "Nota pt" }),
    });
    expect((await get(approved.service, "pt")).kind).toBe("ok");
  });

  it("idioma no habilitado en el sitio (o sin la feature i18n) es not_found aunque haya traduccion aprobada", async () => {
    const noEn = build({ refs: [ref("es", "draft"), ref("en", "approved")] });
    expect(await get(noEn.service, "en")).toEqual({ kind: "not_found" });
    const noI18n = build({ refs: [ref("es", "draft"), ref("pt", "approved")], features: ["blog"] });
    expect(await get(noI18n.service, "pt")).toEqual({ kind: "not_found" });
  });

  it("la nota existe pero la fila del idioma desaparecio entre consultas: not_found, no un 500", async () => {
    const { service } = build({ detail: null });
    expect(await get(service)).toEqual({ kind: "not_found" });
  });

  it("sin sitio publicado no hay blog: 404 (excepcion NotFound)", async () => {
    const { service } = build({ published: false });
    await expect(get(service)).rejects.toMatchObject({ statusCode: 404 });
  });

  it("alternates: solo idiomas publicos, el principal primero; hreflang SOLO de los aprobados", async () => {
    const { service } = build({
      refs: [ref("pt", "approved"), ref("es", "draft"), ref("en", "draft")],
    });
    const result = await get(service);
    if (result.kind !== "ok") throw new Error("se esperaba ok");
    expect(result.post.alternates).toEqual([
      { locale: "es", slug: "nota-es" },
      { locale: "pt", slug: "nota-pt" },
    ]);
  });

  it("metaTitle y metaDescription: los cargados ganan; vacios o en blanco caen al titulo y al resumen", async () => {
    const own = build({ detail: detailRow({ metaTitle: "SEO", metaDescription: "Desc SEO" }) });
    const ownResult = await get(own.service);
    const blank = build({ detail: detailRow({ metaTitle: "   ", metaDescription: "" }) });
    const blankResult = await get(blank.service);
    if (ownResult.kind !== "ok" || blankResult.kind !== "ok") throw new Error("se esperaba ok");
    expect([ownResult.post.metaTitle, ownResult.post.metaDescription]).toEqual(["SEO", "Desc SEO"]);
    expect([blankResult.post.metaTitle, blankResult.post.metaDescription]).toEqual([
      "Nota es",
      "Resumen",
    ]);
  });

  it("texto alternativo de la portada: el del idioma, si no el del principal, si no null; sin portada no hay cover", async () => {
    const results = await Promise.all(
      [
        detailRow({ coverAlt: "Alt pt", mainCoverAlt: "Alt es" }),
        detailRow({ coverAlt: null, mainCoverAlt: "Alt es" }),
        detailRow({ coverAlt: " ", mainCoverAlt: null }),
        detailRow({ coverCloudinaryId: null }),
      ].map((detail) => get(build({ detail }).service)),
    );
    const covers = results.map((r) => (r.kind === "ok" ? r.post.cover : "fallo"));
    expect(covers).toEqual([
      { cloudinaryId: `smartprop/${TENANT}/blog/portada`, alt: "Alt pt" },
      { cloudinaryId: `smartprop/${TENANT}/blog/portada`, alt: "Alt es" },
      { cloudinaryId: `smartprop/${TENANT}/blog/portada`, alt: null },
      null,
    ]);
  });

  it("un documento guardado que no cumple la lista blanca es un defecto del servidor (500 generico), nunca se publica", async () => {
    const { service } = build({
      detail: detailRow({ contentJson: { type: "doc", content: [{ type: "script" }] } }),
    });
    await expect(get(service)).rejects.toThrow(/no cumple el contrato publico/);
  });

  it("sin publicaciones mencionadas no consulta tarjetas; con ellas pide solo hasta el tope", async () => {
    const none = build();
    await get(none.service);
    expect(none.fake.calls).not.toContain("listingCards");
    const some = build({
      mentioned: Array.from(
        { length: 12 },
        (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
      ),
    });
    await get(some.service);
    expect(some.fake.calls).toContain("listingCards");
  });
});

describe("blog publico · list", () => {
  const query = (locale: "es" | "pt" | "en", page = 1, pageSize = 12) => ({
    locale,
    page,
    pageSize,
  });

  it("devuelve la pagina con total y totalPages; el DTO es valido", async () => {
    const { service, fake } = build({ cards: [card()], total: 25 });
    const page = await inContext(() => service.list(query("es", 2, 12)));
    PublicPostsPageDtoSchema.parse(page);
    expect(page).toMatchObject({ page: 2, pageSize: 12, total: 25, totalPages: 3 });
    expect(fake.calls).toContain("cards:12:12");
  });

  it("sin la feature `blog` o con un idioma no habilitado: lista vacia (no un error) y sin consultar notas", async () => {
    const off = build({ features: ["i18n"], cards: [card()], total: 1 });
    expect(await inContext(() => off.service.list(query("es")))).toMatchObject({
      total: 0,
      items: [],
    });
    expect(off.fake.calls).toEqual([]);
    const noEn = build({ cards: [card()], total: 1 });
    expect(await inContext(() => noEn.service.list(query("en")))).toMatchObject({ total: 0 });
    const noI18n = build({ features: ["blog"], cards: [card()], total: 1 });
    expect(await inContext(() => noI18n.service.list(query("pt")))).toMatchObject({ total: 0 });
  });

  it("un documento ilegible NO rompe la lista: esa tarjeta cuenta 1 minuto", async () => {
    const { service } = build({
      cards: [card({ contentJson: { type: "doc", content: [{ type: "script" }] } })],
      total: 1,
    });
    const page = await inContext(() => service.list(query("es")));
    expect(page.items[0]?.readingMinutes).toBe(1);
  });

  it("minutos de lectura segun las palabras del cuerpo (200 por minuto)", async () => {
    const long = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "palabra ".repeat(450) }] }],
    };
    const { service } = build({ cards: [card({ contentJson: long })], total: 1 });
    const page = await inContext(() => service.list(query("es")));
    expect(page.items[0]?.readingMinutes).toBe(3);
  });

  it("sin sitio publicado: 404", async () => {
    const { service } = build({ published: false });
    await expect(inContext(() => service.list(query("es")))).rejects.toMatchObject({
      statusCode: 404,
    });
  });
});

describe("buildSitemapPosts", () => {
  const rows = (
    spec: Array<[string, "es" | "pt" | "en", "draft" | "approved"]>,
  ): PostSitemapRow[] =>
    spec.map(([id, locale, status]) => ({
      id,
      updatedAt: new Date("2026-11-05T10:00:00Z"),
      locale,
      status,
      slug: `${id}-${locale}`,
      title: `Nota ${id}`,
    }));
  const locales: SiteLocales = { default: "es", enabled: ["es", "pt"] };

  it("alternates solo con traducciones publicas y en idiomas habilitados; principal primero", async () => {
    const result = await buildSitemapPosts(
      rows([
        ["p1", "pt", "approved"],
        ["p1", "es", "draft"],
        ["p1", "en", "approved"],
        ["p2", "es", "draft"],
        ["p2", "pt", "draft"],
      ]),
      locales,
    );
    expect(result).toEqual([
      {
        updatedAt: "2026-11-05T10:00:00.000Z",
        alternates: [
          { locale: "es", slug: "p1-es" },
          { locale: "pt", slug: "p1-pt" },
        ],
      },
      { updatedAt: "2026-11-05T10:00:00.000Z", alternates: [{ locale: "es", slug: "p2-es" }] },
    ]);
  });

  it("una nota sin ninguna traduccion publica no figura", async () => {
    expect(await buildSitemapPosts(rows([["p3", "pt", "draft"]]), locales)).toEqual([]);
    expect(await buildSitemapPosts([], locales)).toEqual([]);
  });
});

describe("PublicPostParamsSchema", () => {
  it("acepta idioma conocido y slug valido; rechaza el resto", () => {
    expect(PublicPostParamsSchema.safeParse({ locale: "es", slug: "una-nota" }).success).toBe(true);
    for (const params of [
      { locale: "fr", slug: "una-nota" },
      { locale: "es", slug: "Una Nota" },
      { locale: "es", slug: "" },
      { locale: "es", slug: "a".repeat(121) },
      { locale: "es" },
    ]) {
      expect(PublicPostParamsSchema.safeParse(params).success, JSON.stringify(params)).toBe(false);
    }
  });
});
