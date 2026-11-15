import {
  ApiErrorResponseSchema,
  PublicPostDetailDtoSchema,
  PublicPostsPageDtoSchema,
  SitemapDtoSchema,
  apiSuccessSchema,
  type PublicPostDetailDto,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startBlogWorld, doc, paragraph, type BlogWorld } from "../../test-utils/blog-world.js";

const PageEnvelope = apiSuccessSchema(PublicPostsPageDtoSchema);
const DetailEnvelope = apiSuccessSchema(PublicPostDetailDtoSchema);
const SitemapEnvelope = apiSuccessSchema(SitemapDtoSchema);

const PUBLIC = "/api/v1/public";

/**
 * Modulo `blog`, API PUBLICA (M7-02): `/public/posts`, `/public/posts/:locale/:slug` y las notas en `/public/sitemap`, firmadas
 * con la clave HMAC del sitio. Cubre cada rama del flujo de una nota hacia el visitante: borrador, publicada, archivada,
 * traduccion no aprobada, idioma sin traduccion, feature apagada y otro tenant (404 identico en todos los casos).
 */
describe("modulo blog: /public/posts (D1.1, D1.4, FUN-05, FUN-07, L08)", () => {
  let bw: BlogWorld;
  beforeAll(async () => {
    bw = await startBlogWorld();
  }, 240_000);
  beforeEach(async () => {
    await bw.reset();
  });
  afterAll(async () => {
    await bw?.close();
  });

  const list = (query = "locale=es", tenant: "a" | "b" = "a") =>
    bw.pub(`${PUBLIC}/posts?${query}`, { tenant });
  const detail = (locale: string, slug: string, tenant: "a" | "b" = "a") =>
    bw.pub(`${PUBLIC}/posts/${locale}/${slug}`, { tenant });
  const parseDetail = (res: request.Response): PublicPostDetailDto =>
    DetailEnvelope.parse(res.body).data;
  const ptTranslation = (overrides: Record<string, unknown> = {}) =>
    bw.translation({
      locale: "pt",
      title: "Como calcular o valor da sua casa",
      excerpt: "Um guia curto para avaliar o seu imovel.",
      coverAlt: "Frente de uma casa com jardim",
      status: "approved",
      ...overrides,
    });
  const transition = (id: string, to: string) =>
    bw.post("ownerA", `/api/v1/posts/${id}/transition`, { to });

  describe("GET /public/posts/:locale/:slug", () => {
    it("200 para una nota publicada: contrato, cache tags (lista, nota y publicaciones), no-store, sin tenantId ni autor", async () => {
      const post = await bw.publishPost("agentA");
      const res = await detail("es", post.slug);
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("private, no-store");
      expect(res.headers["x-cache-tags"]).toBe(
        [
          `tenant:${bw.tenantId.a}:posts`,
          `post:${post.id}`,
          `tenant:${bw.tenantId.a}:listings`,
        ].join(","),
      );
      const dto = parseDetail(res);
      expect(dto).toMatchObject({
        id: post.id,
        locale: "es",
        slug: post.slug,
        title: "Como calcular el valor de tu casa",
        // Sin metaTitle / metaDescription cargados: titulo y resumen.
        metaTitle: "Como calcular el valor de tu casa",
        metaDescription: "Una guia corta para tasar tu propiedad con datos reales.",
        cover: { cloudinaryId: bw.coverId("a"), alt: "Frente de una casa con jardin" },
        listings: [],
        alternates: [{ locale: "es", slug: post.slug }],
        publishedAt: bw.h.clock.now().toISOString(),
      });
      expect(dto.readingMinutes).toBeGreaterThanOrEqual(1);
      expect(dto.contentJson.type).toBe("doc");
      // Privacidad: ni el tenant, ni el autor (id o nombre), ni el estado, ni datos de la fila.
      const body = JSON.stringify(res.body);
      // (El id del tenant aparece solo dentro del id de la imagen: es su carpeta en Cloudinary, igual que en las fotos.)
      for (const forbidden of [
        bw.w.userId.agentA,
        "authorId",
        "author",
        "Usuario agent a",
        "tenantId",
      ]) {
        expect(body, forbidden).not.toContain(forbidden);
      }
      // Sin el estado de la nota (si se ve, es publicada: no hace falta decirlo).
      expect((res.body as { data: object }).data).not.toHaveProperty("status");
    });

    it("el texto del cuerpo sale tal cual (un <script> literal dentro de un nodo text es texto, nunca HTML)", async () => {
      const literal = `<img src=x onerror=alert(1)> ${"a".repeat(120)}`;
      const post = await bw.publishPost("ownerA", {
        translations: [bw.translation({ contentJson: doc(paragraph(literal)) })],
      });
      const dto = parseDetail(await detail("es", post.slug));
      expect(dto.contentJson.content[0]).toEqual({
        type: "paragraph",
        content: [{ type: "text", text: literal }],
      });
    });

    it("metaTitle y metaDescription cargados ganan sobre el titulo y el resumen", async () => {
      const post = await bw.publishPost("ownerA", {
        translations: [
          bw.translation({
            metaTitle: "Meta titulo SEO",
            metaDescription: "Meta descripcion SEO.",
          }),
        ],
      });
      const dto = parseDetail(await detail("es", post.slug));
      expect(dto.metaTitle).toBe("Meta titulo SEO");
      expect(dto.metaDescription).toBe("Meta descripcion SEO.");
    });

    it("404 IDENTICO (mismo cuerpo) para: inexistente, borrador, archivada, de otro tenant, slug mal formado e idioma sin traduccion", async () => {
      const draft = await bw.createPost("ownerA", {
        translations: [bw.translation({ title: "Nota en borrador sin publicar" })],
      });
      const archived = await bw.publishPost("ownerA", {
        translations: [bw.translation({ title: "Nota que luego se archiva" })],
      });
      expect((await transition(archived.id, "archived")).status).toBe(200);
      const onlyEs = await bw.publishPost("ownerA", {
        translations: [bw.translation({ title: "Nota solo en espanol de A" })],
      });
      const ofB = await bw.publishPost("ownerB", {
        translations: [bw.translation({ title: "Nota exclusiva de la inmobiliaria B" })],
      });
      const missing = await detail("es", "no-existe-esta-nota");
      expect(missing.status).toBe(404);
      const cases: Array<[string, request.Response]> = [
        ["borrador", await detail("es", draft.slug)],
        ["archivada", await detail("es", archived.slug)],
        ["de otro tenant", await detail("es", ofB.slug)],
        ["idioma sin traduccion (pt)", await detail("pt", onlyEs.slug)],
        ["idioma no habilitado en el sitio (en)", await detail("en", onlyEs.slug)],
        ["idioma inventado", await detail("fr", onlyEs.slug)],
        ["slug mal formado", await detail("es", "Slug%20Con%20Espacios")],
        ["slug de la traduccion en otro idioma", await detail("pt", onlyEs.slug)],
      ];
      for (const [label, res] of cases) {
        expect(res.status, label).toBe(404);
        expect(res.body, label).toEqual(missing.body);
        ApiErrorResponseSchema.parse(res.body);
      }
      // El 404 tambien lleva el tag de la lista: publicar la nota lo invalida.
      expect(missing.headers["x-cache-tags"]).toBe(`tenant:${bw.tenantId.a}:posts`);
      // Y el slug de A pedido con la firma de B tampoco existe.
      expect((await detail("es", onlyEs.slug, "b")).status).toBe(404);
    });

    it("archivar saca la nota (404); reabrirla a borrador sigue siendo 404; republicar vuelve a mostrarla en la misma URL", async () => {
      const post = await bw.publishPost("ownerA");
      expect((await detail("es", post.slug)).status).toBe(200);
      expect((await transition(post.id, "archived")).status).toBe(200);
      expect((await detail("es", post.slug)).status).toBe(404);
      expect((await transition(post.id, "draft")).status).toBe(200);
      expect((await detail("es", post.slug)).status).toBe(404);
      expect((await transition(post.id, "published")).status).toBe(200);
      expect((await detail("es", post.slug)).status).toBe(200);
    });

    it("traduccion: sin aprobar no se publica (404); aprobada si, con hreflang SOLO de los idiomas aprobados", async () => {
      const post = await bw.createPost("ownerA", {
        translations: [bw.translation(), ptTranslation({ status: "draft" })],
      });
      expect((await transition(post.id, "published")).status).toBe(200);
      const ptSlug = "como-calcular-o-valor-da-sua-casa";
      // pt sin aprobar: no existe para el visitante, y es es el unico idioma alternativo.
      expect((await detail("pt", ptSlug)).status).toBe(404);
      expect(parseDetail(await detail("es", post.slug)).alternates).toEqual([
        { locale: "es", slug: post.slug },
      ]);
      // Se aprueba: aparece y cada version apunta a la otra.
      expect(
        (await bw.put("ownerA", `/api/v1/posts/${post.id}`, { translations: [ptTranslation()] }))
          .status,
      ).toBe(200);
      const pt = parseDetail(await detail("pt", ptSlug));
      expect(pt).toMatchObject({
        locale: "pt",
        slug: ptSlug,
        title: "Como calcular o valor da sua casa",
      });
      expect(pt.alternates).toEqual([
        { locale: "es", slug: post.slug },
        { locale: "pt", slug: ptSlug },
      ]);
      expect(parseDetail(await detail("es", post.slug)).alternates).toEqual(pt.alternates);
    });

    it("el texto alternativo de la portada cae al del idioma principal si la traduccion no lo tiene", async () => {
      const post = await bw.publishPost("ownerA", {
        translations: [bw.translation(), ptTranslation({ coverAlt: null })],
      });
      const dto = parseDetail(await detail("pt", "como-calcular-o-valor-da-sua-casa"));
      expect(dto.cover).toEqual({
        cloudinaryId: bw.coverId("a"),
        alt: "Frente de una casa con jardin",
      });
      expect(post.id).toBe(dto.id);
    });

    it("sin la feature `i18n` solo se sirve el idioma principal aunque haya una traduccion aprobada (se oculta, no se borra)", async () => {
      await bw.publishPost("ownerA", { translations: [bw.translation(), ptTranslation()] });
      const ptSlug = "como-calcular-o-valor-da-sua-casa";
      expect((await detail("pt", ptSlug)).status).toBe(200);
      bw.features.delete("i18n");
      expect((await detail("pt", ptSlug)).status).toBe(404);
      bw.features.add("i18n");
      expect((await detail("pt", ptSlug)).status).toBe(200);
    });

    it("sin la feature `blog` el detalle es 404 y la lista esta vacia; al reactivarla todo vuelve (D1.1)", async () => {
      const post = await bw.publishPost("ownerA");
      bw.features.delete("blog");
      const gone = await detail("es", post.slug);
      expect(gone.status).toBe(404);
      expect(PageEnvelope.parse((await list()).body).data.total).toBe(0);
      bw.features.add("blog");
      expect((await detail("es", post.slug)).status).toBe(200);
      expect(PageEnvelope.parse((await list()).body).data.total).toBe(1);
    });

    it("tarjetas de publicaciones: solo las mencionadas que siguen publicadas y con traduccion publica en ese idioma", async () => {
      const live = await bw.w.publishableListing("ownerA", "a");
      const paused = await bw.w.publishableListing("ownerA", "a");
      const draftOnly = await bw.w.publishableListing("ownerA", "a");
      const foreign = await bw.w.publishableListing("ownerB", "b");
      for (const id of [live.listingId, paused.listingId]) {
        expect(
          (await bw.post("ownerA", `/api/v1/listings/${id}/transition`, { to: "published" }))
            .status,
        ).toBe(200);
      }
      expect(
        (
          await bw.post("ownerA", `/api/v1/listings/${paused.listingId}/transition`, {
            to: "paused",
          })
        ).status,
      ).toBe(200);
      const card = (listingId: string) => ({ type: "listingCard", attrs: { listingId } });
      const post = await bw.publishPost("ownerA", {
        listingIds: [live.listingId, paused.listingId, draftOnly.listingId],
        translations: [
          bw.translation({
            contentJson: doc(
              paragraph("a".repeat(120)),
              card(live.listingId),
              card(paused.listingId),
            ),
          }),
        ],
      });
      const dto = parseDetail(await detail("es", post.slug));
      expect(dto.listings.map((l) => l.id)).toEqual([live.listingId]);
      // La tarjeta trae datos publicos de la publicacion, nunca del agente ni de otro tenant.
      const body = JSON.stringify(dto);
      expect(body).not.toContain(foreign.listingId);
      expect(body).not.toContain("agentId");
      // En portugues la publicacion no tiene traduccion publica: ninguna tarjeta.
      await bw.put("ownerA", `/api/v1/posts/${post.id}`, { translations: [ptTranslation()] });
      const pt = parseDetail(await detail("pt", "como-calcular-o-valor-da-sua-casa"));
      expect(pt.listings).toEqual([]);
    });
  });

  describe("GET /public/posts", () => {
    it("lista paginada de notas publicadas, de la mas reciente a la mas antigua; contrato, tags y no-store", async () => {
      const first = await bw.publishPost("ownerA", {
        translations: [bw.translation({ title: "Primera nota publicada del blog" })],
      });
      bw.h.clock.advance(60_000);
      const second = await bw.publishPost("ownerA", {
        translations: [bw.translation({ title: "Segunda nota publicada del blog" })],
      });
      await bw.createPost("ownerA", {
        translations: [bw.translation({ title: "Borrador que no se ve nunca" })],
      });
      const res = await list();
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("private, no-store");
      expect(res.headers["x-cache-tags"]).toBe(`tenant:${bw.tenantId.a}:posts`);
      const page = PageEnvelope.parse(res.body).data;
      expect(page).toMatchObject({ page: 1, pageSize: 12, total: 2, totalPages: 1 });
      expect(page.items.map((i) => i.id)).toEqual([second.id, first.id]);
      expect(page.items[0]).toMatchObject({
        locale: "es",
        slug: second.slug,
        title: "Segunda nota publicada del blog",
        cover: { cloudinaryId: bw.coverId("a"), alt: "Frente de una casa con jardin" },
      });
      const body = JSON.stringify(res.body);
      for (const forbidden of [
        "Borrador que no se ve",
        "authorId",
        "author",
        "tenantId",
        "contentJson",
      ]) {
        expect(body, forbidden).not.toContain(forbidden);
      }
      const paged = PageEnvelope.parse((await list("locale=es&pageSize=1&page=2")).body).data;
      expect(paged).toMatchObject({ page: 2, pageSize: 1, total: 2, totalPages: 2 });
      expect(paged.items.map((i) => i.id)).toEqual([first.id]);
    });

    it("el tamano de pagina tiene tope (24), `locale` es obligatorio y los valores invalidos son 422", async () => {
      expect((await list("locale=es&pageSize=24")).status).toBe(200);
      expect((await list("locale=es&pageSize=25")).status).toBe(422);
      expect((await list("pageSize=5")).status).toBe(422);
      expect((await list("locale=fr")).status).toBe(422);
      expect((await list("locale=es&page=0")).status).toBe(422);
    });

    it("por idioma: solo las notas con traduccion aprobada en ese idioma, sin respaldo a otro idioma", async () => {
      await bw.publishPost("ownerA", {
        translations: [
          bw.translation({ title: "Nota con traduccion aprobada al pt" }),
          ptTranslation(),
        ],
      });
      await bw.publishPost("ownerA", {
        translations: [
          bw.translation({ title: "Nota con traduccion pt sin aprobar" }),
          ptTranslation({ title: "Nota em portugues sem aprovar", status: "draft" }),
        ],
      });
      await bw.publishPost("ownerA", {
        translations: [bw.translation({ title: "Nota solo en espanol" })],
      });
      expect(PageEnvelope.parse((await list("locale=es")).body).data.total).toBe(3);
      const pt = PageEnvelope.parse((await list("locale=pt")).body).data;
      expect(pt.items.map((i) => i.title)).toEqual(["Como calcular o valor da sua casa"]);
      // `en` no esta habilitado en el sitio de A: lista vacia, no un error.
      expect(PageEnvelope.parse((await list("locale=en")).body).data).toMatchObject({
        total: 0,
        items: [],
      });
      // B solo tiene espanol: `pt` esta vacio aunque A tenga notas en pt.
      expect(PageEnvelope.parse((await list("locale=pt", "b")).body).data.total).toBe(0);
    });

    it("aislamiento: la lista de A nunca incluye notas de B (y viceversa)", async () => {
      await bw.publishPost("ownerA", {
        translations: [bw.translation({ title: "Nota propia de A" })],
      });
      await bw.publishPost("ownerB", {
        translations: [bw.translation({ title: "Nota propia de B" })],
      });
      const a = PageEnvelope.parse((await list()).body).data;
      const b = PageEnvelope.parse((await list("locale=es", "b")).body).data;
      expect(a.items.map((i) => i.title)).toEqual(["Nota propia de A"]);
      expect(b.items.map((i) => i.title)).toEqual(["Nota propia de B"]);
    });

    it("sin firma, con la firma de otro tenant o con una clave inventada -> 401 sin datos (SEC-02)", async () => {
      await bw.publishPost("ownerA");
      for (const options of [
        { signWith: "none" as const },
        { signWith: "b" as const },
        { declare: bw.tenantId.b },
      ]) {
        const res = await bw.pub(`${PUBLIC}/posts?locale=es`, options);
        expect(res.status, JSON.stringify(options)).toBe(401);
        expect(res.text).not.toContain("Como calcular");
      }
      expect((await request(bw.app).get(`${PUBLIC}/posts?locale=es`)).status).toBe(401);
    });
  });

  describe("GET /public/sitemap (notas)", () => {
    it("incluye las notas publicadas con alternates solo de los idiomas aprobados; sin borradores ni archivadas", async () => {
      const both = await bw.publishPost("ownerA", {
        translations: [bw.translation({ title: "Nota publicada en es y pt" }), ptTranslation()],
      });
      const draftPt = await bw.publishPost("ownerA", {
        translations: [
          bw.translation({ title: "Nota con pt sin aprobar" }),
          ptTranslation({ title: "Nota em pt sem aprovar", status: "draft" }),
        ],
      });
      const gone = await bw.publishPost("ownerA", {
        translations: [bw.translation({ title: "Nota archivada despues" })],
      });
      expect((await transition(gone.id, "archived")).status).toBe(200);
      await bw.createPost("ownerA", {
        translations: [bw.translation({ title: "Borrador sin publicar" })],
      });
      await bw.publishPost("ownerB", {
        translations: [bw.translation({ title: "Nota de otro tenant" })],
      });

      const res = await bw.pub(`${PUBLIC}/sitemap`);
      expect(res.status).toBe(200);
      const sitemap = SitemapEnvelope.parse(res.body).data;
      const posts = sitemap.posts ?? [];
      expect(posts).toHaveLength(2);
      const byFirstSlug = Object.fromEntries(posts.map((p) => [p.alternates[0]!.slug, p]));
      expect(byFirstSlug[both.slug]!.alternates.map((a) => a.locale)).toEqual(["es", "pt"]);
      expect(byFirstSlug[draftPt.slug]!.alternates.map((a) => a.locale)).toEqual(["es"]);
      expect(byFirstSlug[both.slug]!.updatedAt).toBe(bw.h.clock.now().toISOString());
      const text = JSON.stringify(sitemap);
      for (const forbidden of ["archivada", "Borrador", "otro-tenant", "nota-de-otro", gone.slug]) {
        expect(text, forbidden).not.toContain(forbidden);
      }
      // Sin datos internos: ni ids, ni autor.
      expect(text).not.toContain(both.id);
      expect(text).not.toContain("author");
    });

    it("sin la feature `blog` el sitemap no lleva notas (la clave no se manda)", async () => {
      await bw.publishPost("ownerA");
      bw.features.delete("blog");
      const sitemap = SitemapEnvelope.parse((await bw.pub(`${PUBLIC}/sitemap`)).body).data;
      expect(sitemap.posts).toBeUndefined();
    });

    it("con la feature `blog` y sin notas, `posts` es una lista vacia (listados de publicaciones intactos)", async () => {
      const sitemap = SitemapEnvelope.parse((await bw.pub(`${PUBLIC}/sitemap`)).body).data;
      expect(sitemap.posts).toEqual([]);
      expect(sitemap.listings.length).toBeGreaterThan(0);
    });
  });
});
