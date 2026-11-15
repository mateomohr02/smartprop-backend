import {
  ApiErrorResponseSchema,
  MediaSignResponseDtoSchema,
  PostDetailDtoSchema,
  PostListItemDtoSchema,
  apiSuccessSchema,
  paginatedSchema,
  type PostDetailDto,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startBlogWorld, doc, paragraph, type BlogWorld } from "../../test-utils/blog-world.js";
import { UUID_NOT_FOUND } from "../../test-utils/inventory-fixtures.js";

const DetailEnvelope = apiSuccessSchema(PostDetailDtoSchema);
const PageEnvelope = apiSuccessSchema(paginatedSchema(PostListItemDtoSchema));
const SignEnvelope = apiSuccessSchema(MediaSignResponseDtoSchema);

const TITLE = "Como calcular el valor de tu casa";
const SLUG = "como-calcular-el-valor-de-tu-casa";

/**
 * Modulo `blog` (M7-02), API del panel: alta, edicion por idioma, publicar / archivar / reabrir, portada, menciones, firma
 * de subida y sanitizacion server-side del contenido (SEC-06). Postgres real con RLS (rol `app`), dos tenants (A y B),
 * Cloudinary falso y un `FeatureGate` falso. Cada rama del flujo de una nota tiene su prueba.
 */
describe("modulo blog: /posts (D1.4, D5, D10, D17, L08)", () => {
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

  const detail = (res: request.Response): PostDetailDto => DetailEnvelope.parse(res.body).data;
  const fail = (res: request.Response) => ApiErrorResponseSchema.parse(res.body);
  const codeOf = (res: request.Response): string | undefined =>
    (res.body as { code?: string }).code;
  const fieldsOf = (res: request.Response): string[] =>
    ((res.body as { errors?: { field: string }[] }).errors ?? []).map((e) => e.field);
  const jobs = (postId: string) =>
    bw.q<{ tenantId: string; payload: Record<string, string>; idempotencyKey: string }>(
      `SELECT "tenantId","payload","idempotencyKey" FROM "OutboxJob"
       WHERE "type" = 'revalidate' AND "payload"->>'postId' = $1 ORDER BY "createdAt", "id"`,
      [postId],
    );
  const row = async (postId: string) =>
    (
      await bw.q<{ status: string; publishedAt: Date | null; updatedAt: Date }>(
        `SELECT "status","publishedAt","updatedAt" FROM "Post" WHERE "id" = $1`,
        [postId],
      )
    )[0]!;
  const transition = (user: "ownerA" | "agentA" | "ownerB", id: string, to: string) =>
    bw.post(user, `/api/v1/posts/${id}/transition`, { to });

  describe("POST /posts", () => {
    it("crea un borrador (201) con slug, autor {id, name}, contrato valido y sin tenantId ni datos de otro tenant", async () => {
      const res = await bw.post("agentA", "/api/v1/posts", bw.postBody("a"));
      expect(res.status).toBe(201);
      expect(res.headers["cache-control"]).toBe("private, no-store");
      const dto = detail(res);
      expect(dto).toMatchObject({
        status: "draft",
        publishedAt: null,
        author: { id: bw.w.userId.agentA, name: expect.any(String) },
        translations: [
          {
            locale: "es",
            slug: SLUG,
            title: TITLE,
            status: "draft",
            coverAlt: "Frente de una casa con jardin",
          },
        ],
        listings: [],
      });
      expect(dto.cover?.cloudinaryId).toBe(bw.coverId("a"));
      // El tenant solo aparece en el id de la imagen (su carpeta); nunca como campo de la nota.
      expect(JSON.stringify(res.body)).not.toContain('"tenantId"');
      expect(Object.keys(dto.author ?? {}).sort()).toEqual(["id", "name"]);
      // Un borrador no es publico: nada que revalidar.
      expect(await jobs(dto.id)).toEqual([]);
    });

    it("nace SIEMPRE como borrador: ignora `status`, `id`, `tenantId`, `authorId` y `publishedAt` del body", async () => {
      const res = await bw.post("ownerA", "/api/v1/posts", {
        ...bw.postBody("a"),
        id: UUID_NOT_FOUND,
        status: "published",
        tenantId: bw.tenantId.b,
        authorId: bw.w.userId.ownerB,
        publishedAt: "2020-01-01T00:00:00.000Z",
      });
      expect(res.status).toBe(201);
      const dto = detail(res);
      expect(dto.id).not.toBe(UUID_NOT_FOUND);
      expect(dto.status).toBe("draft");
      expect(dto.publishedAt).toBeNull();
      const [stored] = await bw.q<{ tenantId: string; authorId: string }>(
        `SELECT "tenantId","authorId" FROM "Post" WHERE "id" = $1`,
        [dto.id],
      );
      expect(stored).toEqual({ tenantId: bw.tenantId.a, authorId: bw.w.userId.ownerA });
    });

    it("el slug sale del titulo, es unico por tenant + idioma (sufijo -2) y otro tenant puede repetirlo", async () => {
      const first = await bw.createPost("ownerA");
      const second = await bw.createPost("ownerA");
      const other = await bw.createPost("ownerB");
      expect(first.slug).toBe(SLUG);
      expect(second.slug).toBe(`${SLUG}-2`);
      expect(other.slug).toBe(SLUG);
    });

    it("el slug no se acepta del body (lo genera la API)", async () => {
      const res = await bw.post("ownerA", "/api/v1/posts", {
        coverCloudinaryId: null,
        translations: [{ ...bw.translation(), slug: "mi-slug-forzado" }],
      });
      expect(res.status).toBe(201);
      expect(detail(res).translations[0]!.slug).toBe(SLUG);
    });

    it("sin traduccion en espanol -> 422; titulo vacio -> 422; sin token -> 401", async () => {
      const noEs = await bw.post("ownerA", "/api/v1/posts", {
        translations: [bw.translation({ locale: "pt" })],
      });
      expect(noEs.status).toBe(422);
      expect(fail(noEs).code).toBe("VALIDATION_ERROR");
      const noTitle = await bw.post("ownerA", "/api/v1/posts", {
        translations: [bw.translation({ title: "   " })],
      });
      expect(noTitle.status).toBe(422);
      expect((await request(bw.app).post("/api/v1/posts").send(bw.postBody())).status).toBe(401);
    });

    it("todos los roles del tenant operan el blog (agente incluido); el rol no limita alta ni edicion", async () => {
      for (const user of ["ownerA", "adminA", "agentA"] as const) {
        const res = await bw.post(user, "/api/v1/posts", bw.postBody("a"));
        expect(res.status, user).toBe(201);
      }
    });

    it("portada: solo la carpeta del blog del tenant de la SESION (otro tenant, inmuebles, '..' y rutas raras -> 422)", async () => {
      const bad = [
        `smartprop/${bw.tenantId.b}/blog/portada-1`,
        `smartprop/${bw.tenantId.a}/properties/x/portada-1`,
        `smartprop/${bw.tenantId.a}/blog/../../${bw.tenantId.b}/blog/portada-1`,
        `smartprop/${bw.tenantId.a}/blog//portada-1`,
        "portada-1",
        `smartprop/${bw.tenantId.a}/blog/x y`,
      ];
      for (const cover of bad) {
        const res = await bw.post(
          "ownerA",
          "/api/v1/posts",
          bw.postBody("a", { coverCloudinaryId: cover }),
        );
        expect(res.status, cover).toBe(422);
        expect(fieldsOf(res), cover).toContain("coverCloudinaryId");
      }
    });

    it("menciones: publicaciones propias OK; de otro tenant o inexistentes -> 404 identico; mas de 10 o repetidas -> 422", async () => {
      const own = await bw.w.publishableListing("ownerA", "a");
      const foreign = await bw.w.publishableListing("ownerB", "b");
      const ok = await bw.post(
        "ownerA",
        "/api/v1/posts",
        bw.postBody("a", { listingIds: [own.listingId] }),
      );
      expect(ok.status).toBe(201);
      expect(detail(ok).listings).toEqual([
        { id: own.listingId, title: expect.any(String), status: "draft" },
      ]);
      const crossed = await bw.post(
        "ownerA",
        "/api/v1/posts",
        bw.postBody("a", { listingIds: [foreign.listingId] }),
      );
      const missing = await bw.post(
        "ownerA",
        "/api/v1/posts",
        bw.postBody("a", { listingIds: [UUID_NOT_FOUND] }),
      );
      expect(crossed.status).toBe(404);
      expect(missing.status).toBe(404);
      expect(crossed.body).toEqual(missing.body);
      const many = await bw.post(
        "ownerA",
        "/api/v1/posts",
        bw.postBody("a", {
          listingIds: Array.from(
            { length: 11 },
            (_, i) => `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`,
          ),
        }),
      );
      expect(many.status).toBe(422);
      const repeated = await bw.post(
        "ownerA",
        "/api/v1/posts",
        bw.postBody("a", { listingIds: [own.listingId, own.listingId] }),
      );
      expect(repeated.status).toBe(422);
      // Nada de B cambio ni se filtro.
      expect(JSON.stringify(crossed.body)).not.toContain(foreign.listingId);
    });

    it("una tarjeta de publicacion en el cuerpo tiene que estar entre las mencionadas (422 con la ruta por idioma)", async () => {
      const own = await bw.w.publishableListing("ownerA", "a");
      const card = { type: "listingCard", attrs: { listingId: own.listingId } };
      const bad = await bw.post(
        "ownerA",
        "/api/v1/posts",
        bw.postBody("a", {
          translations: [bw.translation({ contentJson: doc(paragraph("a".repeat(120)), card) })],
        }),
      );
      expect(bad.status).toBe(422);
      expect(fieldsOf(bad)).toEqual(["translations.es.contentJson"]);
      const good = await bw.post(
        "ownerA",
        "/api/v1/posts",
        bw.postBody("a", {
          listingIds: [own.listingId],
          translations: [bw.translation({ contentJson: doc(paragraph("a".repeat(120)), card) })],
        }),
      );
      expect(good.status).toBe(201);
    });

    it("guarda SOLO la salida normalizada: enlaces con rel forzado, marcas ordenadas, texto vacio descartado, tabs a espacio", async () => {
      const res = await bw.post("ownerA", "/api/v1/posts", {
        translations: [
          bw.translation({
            contentJson: {
              type: "doc",
              content: [
                {
                  type: "paragraph",
                  content: [
                    { type: "text", text: "" },
                    {
                      type: "text",
                      text: "con\tenlace",
                      marks: [
                        {
                          type: "link",
                          attrs: { href: "HTTPS://Ejemplo.com/a", target: "_blank" },
                        },
                        { type: "bold" },
                      ],
                    },
                  ],
                },
              ],
            },
          }),
        ],
      });
      expect(res.status).toBe(201);
      const [stored] = await bw.q<{ contentJson: unknown }>(
        `SELECT "contentJson" FROM "PostTranslation" WHERE "postId" = $1`,
        [detail(res).id],
      );
      expect(stored!.contentJson).toEqual({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              {
                type: "text",
                text: "con enlace",
                marks: [
                  { type: "bold" },
                  {
                    type: "link",
                    attrs: {
                      href: "https://Ejemplo.com/a",
                      target: "_blank",
                      rel: "noopener noreferrer",
                    },
                  },
                ],
              },
            ],
          },
        ],
      });
    });

    it("sin la feature `blog` del plan -> 403 FEATURE_NOT_AVAILABLE en todas las rutas del panel (falla cerrado)", async () => {
      const created = await bw.createPost("ownerA");
      bw.features.delete("blog");
      const calls = [
        await bw.get("ownerA", "/api/v1/posts"),
        await bw.post("ownerA", "/api/v1/posts", bw.postBody("a")),
        await bw.get("ownerA", `/api/v1/posts/${created.id}`),
        await bw.put("ownerA", `/api/v1/posts/${created.id}`, { listingIds: [] }),
        await transition("ownerA", created.id, "archived"),
        await bw.post("ownerA", "/api/v1/posts/media/sign", {
          type: "image",
          contentType: "image/png",
          sizeBytes: 100,
        }),
      ];
      for (const res of calls) {
        expect(res.status).toBe(403);
        expect(codeOf(res)).toBe("FEATURE_NOT_AVAILABLE");
      }
      // El contenido no se borra: al reactivar la feature todo sigue ahi (D1.1).
      bw.features.add("blog");
      expect((await bw.get("ownerA", `/api/v1/posts/${created.id}`)).status).toBe(200);
    });
  });

  describe("SEC-06 · contenido hostil (sanitizacion server-side)", () => {
    const withContent = (content: unknown) =>
      bw.postBody("a", { translations: [bw.translation({ contentJson: content })] });
    const para = (...children: unknown[]) => ({ type: "paragraph", content: children });
    const text = (value: string, marks?: unknown[]) => ({
      type: "text",
      text: value,
      ...(marks ? { marks } : {}),
    });
    const body = (...blocks: unknown[]) => ({ type: "doc", content: blocks });

    const HOSTILE: Array<[string, unknown, string]> = [
      [
        "nodo <script> fuera de la lista",
        body({ type: "script", content: [text("alert(1)")] }),
        "script",
      ],
      ["nodo iframe", body({ type: "iframe", attrs: { src: "https://evil.example" } }), "iframe"],
      ["tabla (nodo fuera de la lista)", body({ type: "table", content: [] }), "table"],
      [
        "atributo onclick en un parrafo",
        body({ type: "paragraph", attrs: { onclick: "alert(1)" }, content: [text("hola")] }),
        "alert(1)",
      ],
      [
        "imagen con onerror y src",
        body({
          type: "image",
          attrs: {
            cloudinaryId: "smartprop/x/blog/a",
            alt: "x",
            onerror: "alert(1)",
            src: "javascript:alert(1)",
          },
        }),
        "alert(1)",
      ],
      [
        "enlace javascript:",
        body(para(text("click", [{ type: "link", attrs: { href: "javascript:alert(1)" } }]))),
        "javascript",
      ],
      [
        "enlace JaVaScRiPt: con mayusculas y espacios",
        body(para(text("click", [{ type: "link", attrs: { href: " JaVaScRiPt:alert(1)" } }]))),
        "alert",
      ],
      [
        "enlace con salto de linea dentro del esquema",
        body(para(text("click", [{ type: "link", attrs: { href: "java\nscript:alert(1)" } }]))),
        "alert",
      ],
      [
        "enlace data:",
        body(
          para(
            text("click", [
              { type: "link", attrs: { href: "data:text/html,<script>alert(1)</script>" } },
            ]),
          ),
        ),
        "<script>",
      ],
      [
        "enlace vbscript:",
        body(para(text("click", [{ type: "link", attrs: { href: "vbscript:msgbox(1)" } }]))),
        "msgbox",
      ],
      [
        "enlace relativo y protocolo relativo",
        body(para(text("click", [{ type: "link", attrs: { href: "//evil.example/x" } }]))),
        "evil.example",
      ],
      [
        "marca fuera de la lista (style)",
        body(para(text("hola", [{ type: "textStyle", attrs: { style: "color:red" } }]))),
        "textStyle",
      ],
      [
        "imagen con URL en vez de cloudinaryId",
        body({ type: "image", attrs: { src: "https://evil.example/x.png", alt: "x" } }),
        "evil.example",
      ],
      [
        "imagen de OTRO tenant",
        body({
          type: "image",
          attrs: {
            cloudinaryId: "smartprop/00000000-0000-4000-8000-00000000000b/blog/x",
            alt: "x",
          },
        }),
        "00000000-0000-4000-8000-00000000000b",
      ],
      [
        "heading h1 (solo h2 y h3)",
        body({ type: "heading", attrs: { level: 1 }, content: [text("titulo")] }),
        "level",
      ],
      ["no es un documento", { type: "paragraph" }, "paragraph"],
    ];

    for (const [label, content, leak] of HOSTILE) {
      it(`rechaza con 422 y la ruta del problema, sin repetir el valor: ${label}`, async () => {
        const create = await bw.post("ownerA", "/api/v1/posts", withContent(content));
        expect(create.status, JSON.stringify(create.body)).toBe(422);
        expect(fail(create).code).toBe("VALIDATION_ERROR");
        expect(fieldsOf(create).some((f) => f.startsWith("translations.0.contentJson"))).toBe(true);
        // El valor hostil no vuelve en la respuesta.
        if (!["script", "iframe", "table", "paragraph", "level", "textStyle"].includes(leak)) {
          expect(create.text).not.toContain(leak);
        }
        expect(create.text).not.toContain("<script>");
        // Tampoco por la via de edicion.
        const post = await bw.createPost("ownerA");
        const update = await bw.put("ownerA", `/api/v1/posts/${post.id}`, {
          translations: [bw.translation({ contentJson: content })],
        });
        expect(update.status).toBe(422);
        expect(fieldsOf(update).some((f) => f.startsWith("translations.0.contentJson"))).toBe(true);
        // Nada se guardo: el contenido del borrador sigue siendo el valido.
        const [stored] = await bw.q<{ n: string }>(
          `SELECT count(*)::text AS n FROM "PostTranslation" WHERE "contentJson"::text LIKE '%alert(1)%'`,
        );
        expect(stored!.n).toBe("0");
      });
    }

    it("un <script> dentro de un nodo `text` es texto inofensivo: se guarda como literal (la nota puede nombrarlo)", async () => {
      const literal = "<script>alert(1)</script> " + "a".repeat(100);
      const res = await bw.post("ownerA", "/api/v1/posts", withContent(body(para(text(literal)))));
      expect(res.status).toBe(201);
      const stored = detail(res).translations[0]!.contentJson;
      expect(stored.content[0]).toEqual({
        type: "paragraph",
        content: [{ type: "text", text: literal }],
      });
    });

    it("contenido gigante: un cuerpo de mas de 100 KB se corta antes de validar (413) y nada se guarda", async () => {
      const before = await bw.q<{ n: string }>(`SELECT count(*)::text AS n FROM "Post"`);
      const res = await bw.post(
        "ownerA",
        "/api/v1/posts",
        withContent(body(para(text("x".repeat(150_000))))),
      );
      expect(res.status).toBe(413);
      expect(res.text).not.toContain("xxxxxxxxxx");
      expect(await bw.q(`SELECT count(*)::text AS n FROM "Post"`)).toEqual(before);
    });

    it("demasiados nodos (aunque el cuerpo sea chico) -> 422; arbol demasiado profundo -> 422 sin desbordar la pila", async () => {
      const manyNodes = body(...Array.from({ length: 3_100 }, () => ({ type: "paragraph" })));
      const nodes = await bw.post("ownerA", "/api/v1/posts", withContent(manyNodes));
      expect(nodes.status).toBe(422);
      let nested: unknown = para(text("hondo"));
      for (let i = 0; i < 2_000; i += 1) {
        nested = { type: "blockquote", content: [nested] };
      }
      const deep = await bw.post("ownerA", "/api/v1/posts", withContent(body(nested)));
      expect([400, 413, 422]).toContain(deep.status);
      const smallDeep = (() => {
        let node: unknown = para(text("hondo"));
        for (let i = 0; i < 30; i += 1)
          node = { type: "bulletList", content: [{ type: "listItem", content: [node] }] };
        return body(node);
      })();
      const tooDeep = await bw.post("ownerA", "/api/v1/posts", withContent(smallDeep));
      expect(tooDeep.status).toBe(422);
    });

    it("la portada y las imagenes del cuerpo se validan contra el tenant de la SESION, no contra lo que diga el body", async () => {
      const own = {
        type: "image",
        attrs: { cloudinaryId: bw.coverId("a", "cuerpo-1"), alt: "Plano" },
      };
      const ok = await bw.post(
        "ownerA",
        "/api/v1/posts",
        withContent(body(paragraph("a".repeat(120)), own)),
      );
      expect(ok.status).toBe(201);
      // El mismo documento con la sesion de B es una imagen de OTRO tenant.
      const crossed = await bw.post("ownerB", "/api/v1/posts", {
        coverCloudinaryId: null,
        translations: [bw.translation({ contentJson: body(paragraph("a".repeat(120)), own) })],
      });
      expect(crossed.status).toBe(422);
      expect(fieldsOf(crossed).some((f) => f.startsWith("translations.0.contentJson"))).toBe(true);
    });
  });

  describe("PUT /posts/:id", () => {
    it("upsert por idioma: agrega `pt` y conserva `es`; reemplaza portada y menciones solo si viajan", async () => {
      const own = await bw.w.publishableListing("ownerA", "a");
      const created = await bw.createPost("ownerA");
      const res = await bw.put("ownerA", `/api/v1/posts/${created.id}`, {
        translations: [
          bw.translation({ locale: "pt", title: "Como calcular o valor da sua casa" }),
        ],
        listingIds: [own.listingId],
      });
      expect(res.status).toBe(200);
      const dto = detail(res);
      expect(dto.translations.map((t) => [t.locale, t.slug])).toEqual([
        ["es", SLUG],
        ["pt", "como-calcular-o-valor-da-sua-casa"],
      ]);
      expect(dto.listings.map((l) => l.id)).toEqual([own.listingId]);
      expect(dto.cover?.cloudinaryId).toBe(bw.coverId("a"));
      // Cambiar la portada sin tocar nada mas; quitarla con null; las menciones se conservan.
      const cover = await bw.put("ownerA", `/api/v1/posts/${created.id}`, {
        coverCloudinaryId: null,
      });
      expect(detail(cover).cover).toBeNull();
      expect(detail(cover).listings).toHaveLength(1);
      const cleared = await bw.put("ownerA", `/api/v1/posts/${created.id}`, { listingIds: [] });
      expect(detail(cleared).listings).toEqual([]);
    });

    it("en un borrador el slug se regenera si cambia el titulo; una vez publicada (aunque se archive) se CONSERVA", async () => {
      const created = await bw.createPost("ownerA");
      const renamed = await bw.put("ownerA", `/api/v1/posts/${created.id}`, {
        translations: [bw.translation({ title: "Un titulo completamente distinto" })],
      });
      expect(detail(renamed).translations[0]!.slug).toBe("un-titulo-completamente-distinto");
      expect((await transition("ownerA", created.id, "published")).status).toBe(200);
      const published = await bw.put("ownerA", `/api/v1/posts/${created.id}`, {
        translations: [bw.translation({ title: "Otro titulo mas despues de publicar" })],
      });
      expect(published.status).toBe(200);
      expect(detail(published).translations[0]).toMatchObject({
        slug: "un-titulo-completamente-distinto",
        title: "Otro titulo mas despues de publicar",
      });
      expect((await transition("ownerA", created.id, "archived")).status).toBe(200);
      expect((await transition("ownerA", created.id, "draft")).status).toBe(200);
      const reopened = await bw.put("ownerA", `/api/v1/posts/${created.id}`, {
        translations: [bw.translation({ title: "Y otro titulo con la nota reabierta" })],
      });
      expect(detail(reopened).translations[0]!.slug).toBe("un-titulo-completamente-distinto");
    });

    it("una nota publicada tiene que seguir siendo publicable: vaciar el resumen -> 422 y NADA cambia (rollback)", async () => {
      const post = await bw.publishPost("ownerA");
      const before = await bw.q(
        `SELECT "excerpt","updatedAt" FROM "PostTranslation" WHERE "postId" = $1`,
        [post.id],
      );
      const jobsBefore = (await jobs(post.id)).length;
      bw.h.clock.advance(60_000);
      const res = await bw.put("ownerA", `/api/v1/posts/${post.id}`, {
        translations: [bw.translation({ excerpt: "" })],
      });
      expect(res.status).toBe(422);
      expect(codeOf(res)).toBe("PUBLISH_VALIDATION_FAILED");
      expect((res.body as { errors: Array<{ code: string }> }).errors.map((e) => e.code)).toEqual([
        "EXCERPT_REQUIRED",
      ]);
      expect(
        await bw.q(`SELECT "excerpt","updatedAt" FROM "PostTranslation" WHERE "postId" = $1`, [
          post.id,
        ]),
      ).toEqual(before);
      expect((await jobs(post.id)).length).toBe(jobsBefore);
    });

    it("editar una nota PUBLICADA encola `revalidate` {postId, event: post.updated} con la clave unica del cambio; un borrador no", async () => {
      const draft = await bw.createPost("ownerA");
      expect((await bw.put("ownerA", `/api/v1/posts/${draft.id}`, { listingIds: [] })).status).toBe(
        200,
      );
      expect(await jobs(draft.id)).toEqual([]);
      const post = await bw.publishPost("ownerA");
      expect((await jobs(post.id)).map((j) => j.payload.event)).toEqual(["post.published"]);
      for (let i = 0; i < 2; i += 1) {
        // Mismo reloj fijo: cada cambio sigue siendo UN job (la clave lleva un UUID propio).
        expect(
          (
            await bw.put("agentA", `/api/v1/posts/${post.id}`, {
              translations: [bw.translation({ excerpt: `Resumen numero ${String(i)}` })],
            })
          ).status,
        ).toBe(200);
      }
      const all = await jobs(post.id);
      expect(all.map((j) => j.payload.event)).toEqual([
        "post.published",
        "post.updated",
        "post.updated",
      ]);
      expect(new Set(all.map((j) => j.idempotencyKey)).size).toBe(3);
      for (const job of all) {
        expect(job.tenantId).toBe(bw.tenantId.a);
        // El outbox guarda IDs y una etiqueta: ni titulo, ni texto, ni autor, ni tenant.
        expect(Object.keys(job.payload).sort()).toEqual(["event", "postId"]);
      }
    });

    it("`updatedAt` de la nota se mueve en TODA edicion (es el lastModified del sitemap) con el reloj inyectado", async () => {
      const post = await bw.createPost("ownerA");
      const before = (await row(post.id)).updatedAt.getTime();
      bw.h.clock.advance(3_600_000);
      expect(
        (
          await bw.put("ownerA", `/api/v1/posts/${post.id}`, {
            translations: [bw.translation({ excerpt: "Cambio solo el resumen" })],
          })
        ).status,
      ).toBe(200);
      expect((await row(post.id)).updatedAt.getTime()).toBe(before + 3_600_000);
    });

    it("una nota archivada tambien se puede editar (no hay efecto publico: no encola revalidacion)", async () => {
      const post = await bw.publishPost("ownerA");
      expect((await transition("ownerA", post.id, "archived")).status).toBe(200);
      const jobsBefore = (await jobs(post.id)).length;
      const res = await bw.put("ownerA", `/api/v1/posts/${post.id}`, { coverCloudinaryId: null });
      expect(res.status).toBe(200);
      expect((await jobs(post.id)).length).toBe(jobsBefore);
    });

    it("un body sin nada para actualizar -> 422; un id invalido -> 404; el estado no se cambia por PUT", async () => {
      const post = await bw.createPost("ownerA");
      expect((await bw.put("ownerA", `/api/v1/posts/${post.id}`, {})).status).toBe(422);
      const res = await bw.put("ownerA", `/api/v1/posts/${post.id}`, {
        status: "published",
        listingIds: [],
      });
      expect(res.status).toBe(200);
      expect(detail(res).status).toBe("draft");
      expect(
        (await bw.put("ownerA", `/api/v1/posts/${UUID_NOT_FOUND}`, { listingIds: [] })).status,
      ).toBe(404);
      expect((await bw.put("ownerA", "/api/v1/posts/no-es-uuid", { listingIds: [] })).status).toBe(
        404,
      );
    });
  });

  describe("POST /posts/:id/transition (publicar, archivar, reabrir)", () => {
    it("draft -> published: publishedAt del reloj, un job post.published, auditoria sin contenido y estado en el DTO", async () => {
      const created = await bw.createPost("agentA");
      bw.h.clock.advance(1_000);
      const res = await transition("agentA", created.id, "published");
      expect(res.status).toBe(200);
      const dto = detail(res);
      expect(dto.status).toBe("published");
      expect(dto.publishedAt).toBe(bw.h.clock.now().toISOString());
      expect((await row(created.id)).status).toBe("published");
      expect((await jobs(created.id)).map((j) => [j.tenantId, j.payload])).toEqual([
        [bw.tenantId.a, { postId: created.id, event: "post.published" }],
      ]);
      const audit = await bw.q<{ action: string; before: unknown; after: unknown; userId: string }>(
        `SELECT "action","before","after","userId" FROM "AuditLog" WHERE "entity" = 'Post' AND "entityId" = $1 ORDER BY "createdAt","id"`,
        [created.id],
      );
      expect(audit.map((a) => a.action)).toEqual(["post.create", "post.transition"]);
      expect(audit[1]).toMatchObject({
        before: { status: "draft" },
        after: { status: "published" },
        userId: bw.w.userId.agentA,
      });
      // La auditoria no lleva titulo, resumen ni contenido.
      expect(JSON.stringify(audit)).not.toContain(TITLE);
      expect(JSON.stringify(audit)).not.toContain("Calcular el valor");
    });

    it("publicar una nota incompleta -> 422 PUBLISH_VALIDATION_FAILED con la lista por campo y NADA cambia", async () => {
      const created = await bw.createPost("ownerA", {
        coverCloudinaryId: null,
        translations: [
          bw.translation({
            title: "Corto",
            excerpt: "",
            coverAlt: null,
            contentJson: doc(paragraph("muy poco")),
          }),
        ],
      });
      const res = await transition("ownerA", created.id, "published");
      expect(res.status).toBe(422);
      expect(codeOf(res)).toBe("PUBLISH_VALIDATION_FAILED");
      const codes = (res.body as { errors: Array<{ code: string }> }).errors
        .map((e) => e.code)
        .sort();
      expect(codes).toEqual(
        ["CONTENT_TOO_SHORT", "COVER_REQUIRED", "EXCERPT_REQUIRED", "TITLE_TOO_SHORT"].sort(),
      );
      expect((await row(created.id)).status).toBe("draft");
      expect((await row(created.id)).publishedAt).toBeNull();
      expect(await jobs(created.id)).toEqual([]);
    });

    it("la portada sin texto alternativo en el idioma principal tampoco se publica; una traduccion aprobada a medias tampoco", async () => {
      const noAlt = await bw.createPost("ownerA", {
        translations: [bw.translation({ coverAlt: "" })],
      });
      const res = await transition("ownerA", noAlt.id, "published");
      expect(res.status).toBe(422);
      expect((res.body as { errors: Array<{ code: string }> }).errors.map((e) => e.code)).toEqual([
        "COVER_ALT_REQUIRED",
      ]);
      const half = await bw.createPost("ownerA", {
        translations: [
          bw.translation(),
          bw.translation({
            locale: "pt",
            title: "Titulo em portugues",
            excerpt: "",
            status: "approved",
          }),
        ],
      });
      const halfRes = await transition("ownerA", half.id, "published");
      expect(halfRes.status).toBe(422);
      expect(
        (halfRes.body as { errors: Array<{ code: string }> }).errors.map((e) => e.code),
      ).toContain("TRANSLATION_INCOMPLETE");
    });

    it("published -> archived encola post.archived; draft -> archived no encola nada (nunca fue publica)", async () => {
      const post = await bw.publishPost("ownerA");
      expect((await transition("ownerA", post.id, "archived")).status).toBe(200);
      expect((await jobs(post.id)).map((j) => j.payload.event)).toEqual([
        "post.published",
        "post.archived",
      ]);
      const draft = await bw.createPost("ownerA");
      expect((await transition("ownerA", draft.id, "archived")).status).toBe(200);
      expect(await jobs(draft.id)).toEqual([]);
    });

    it("archived -> draft -> published reabre la nota y CONSERVA el primer publishedAt (nuevo job al republicar)", async () => {
      const post = await bw.publishPost("ownerA");
      const first = (await row(post.id)).publishedAt!.toISOString();
      expect((await transition("ownerA", post.id, "archived")).status).toBe(200);
      bw.h.clock.advance(86_400_000);
      const reopened = await transition("ownerA", post.id, "draft");
      expect(reopened.status).toBe(200);
      expect(detail(reopened).publishedAt).toBe(first);
      bw.h.clock.advance(86_400_000);
      const again = await transition("ownerA", post.id, "published");
      expect(again.status).toBe(200);
      expect(detail(again).publishedAt).toBe(first);
      expect((await jobs(post.id)).map((j) => j.payload.event)).toEqual([
        "post.published",
        "post.archived",
        "post.published",
      ]);
    });

    it("aristas que no existen -> 409 INVALID_TRANSITION (published -> draft, published -> published, archived -> published, draft -> draft)", async () => {
      const post = await bw.publishPost("ownerA");
      for (const to of ["draft", "published"]) {
        const res = await transition("ownerA", post.id, to);
        expect(res.status, to).toBe(409);
        expect(codeOf(res)).toBe("INVALID_TRANSITION");
      }
      expect((await transition("ownerA", post.id, "archived")).status).toBe(200);
      expect(codeOf(await transition("ownerA", post.id, "published"))).toBe("INVALID_TRANSITION");
      const draft = await bw.createPost("ownerA");
      expect(codeOf(await transition("ownerA", draft.id, "draft"))).toBe("INVALID_TRANSITION");
      // El destino tiene que ser un estado conocido.
      expect((await transition("ownerA", draft.id, "deleted")).status).toBe(422);
    });

    it("dos publicaciones simultaneas: una gana (200) y la otra ve el estado nuevo (409); un solo job y un solo publishedAt", async () => {
      const created = await bw.createPost("ownerA");
      const [one, two] = await Promise.all([
        transition("ownerA", created.id, "published"),
        transition("agentA", created.id, "published"),
      ]);
      expect([one.status, two.status].sort()).toEqual([200, 409]);
      expect((await jobs(created.id)).map((j) => j.payload.event)).toEqual(["post.published"]);
    });

    it("la nota de otro tenant responde 404 identico al de un id inexistente (nunca 403) y B no cambia", async () => {
      const foreign = await bw.createPost("ownerB");
      const before = await row(foreign.id);
      const crossed = await transition("ownerA", foreign.id, "published");
      const missing = await transition("ownerA", UUID_NOT_FOUND, "published");
      expect(crossed.status).toBe(404);
      expect(crossed.body).toEqual(missing.body);
      expect(await row(foreign.id)).toEqual(before);
      expect(await jobs(foreign.id)).toEqual([]);
    });
  });

  describe("GET /posts y GET /posts/:id", () => {
    it("lista paginada del tenant: contrato, idiomas con su estado, autor, filtros por estado, idioma y titulo sin acentos", async () => {
      const a = await bw.createPost("ownerA", {
        translations: [
          bw.translation({ title: "Cómo valorar una casa en 2026" }),
          bw.translation({
            locale: "pt",
            title: "Como valorizar uma casa em 2026",
            status: "approved",
          }),
        ],
      });
      const b = await bw.publishPost("agentA", {
        translations: [bw.translation({ title: "Guia para vender tu departamento" })],
      });
      await bw.createPost("ownerB", {
        translations: [bw.translation({ title: "Nota exclusiva de B" })],
      });

      const all = PageEnvelope.parse((await bw.get("ownerA", "/api/v1/posts")).body).data;
      expect(all.total).toBe(2);
      expect(all.items.map((i) => i.id).sort()).toEqual([a.id, b.id].sort());
      expect(all.items.every((i) => i.author?.id !== undefined)).toBe(true);
      const withPt = all.items.find((i) => i.id === a.id)!;
      expect(withPt.locales).toEqual([
        { locale: "es", status: "draft" },
        { locale: "pt", status: "approved" },
      ]);
      expect(withPt.title).toBe("Cómo valorar una casa en 2026");
      expect(withPt.cover?.url).toMatch(/^https?:\/\//);

      const published = PageEnvelope.parse(
        (await bw.get("ownerA", "/api/v1/posts?status=published")).body,
      ).data;
      expect(published.items.map((i) => i.id)).toEqual([b.id]);
      const pt = PageEnvelope.parse((await bw.get("ownerA", "/api/v1/posts?locale=pt")).body).data;
      expect(pt.items.map((i) => i.id)).toEqual([a.id]);
      const q = PageEnvelope.parse((await bw.get("ownerA", "/api/v1/posts?q=VALORAR")).body).data;
      expect(q.items.map((i) => i.id)).toEqual([a.id]);
      const accents = PageEnvelope.parse(
        (await bw.get("ownerA", "/api/v1/posts?q=como%20valorar")).body,
      ).data;
      expect(accents.items.map((i) => i.id)).toEqual([a.id]);
      const paged = PageEnvelope.parse(
        (await bw.get("ownerA", "/api/v1/posts?pageSize=1&page=2&sort=createdAt&order=asc")).body,
      ).data;
      expect(paged).toMatchObject({ page: 2, pageSize: 1, total: 2, totalPages: 2 });
      expect(JSON.stringify(all)).not.toContain("Nota exclusiva de B");
      expect((await bw.get("ownerA", "/api/v1/posts?status=otro")).status).toBe(422);
      expect((await bw.get("ownerA", "/api/v1/posts?page=1001")).status).toBe(422);
    });

    it("detalle: todas las traducciones con su documento; el de otro tenant es 404 identico al inexistente", async () => {
      const own = await bw.createPost("ownerA");
      const foreign = await bw.createPost("ownerB");
      const res = await bw.get("agentA", `/api/v1/posts/${own.id}`);
      expect(res.status).toBe(200);
      expect(detail(res).translations[0]!.contentJson.type).toBe("doc");
      const crossed = await bw.get("ownerA", `/api/v1/posts/${foreign.id}`);
      const missing = await bw.get("ownerA", `/api/v1/posts/${UUID_NOT_FOUND}`);
      expect(crossed.status).toBe(404);
      expect(crossed.body).toEqual(missing.body);
      expect(JSON.stringify(crossed.body)).not.toContain(foreign.id);
    });
  });

  describe("POST /posts/media/sign", () => {
    const signBody = { type: "image", contentType: "image/jpeg", sizeBytes: 50_000 };

    it("firma una subida DIRECTA a Cloudinary restringida a smartprop/<tenantId>/blog, solo imagenes, sin el secreto", async () => {
      const res = await bw.post("agentA", "/api/v1/posts/media/sign", signBody);
      expect(res.status).toBe(200);
      const signed = SignEnvelope.parse(res.body).data;
      expect(signed.folder).toBe(`smartprop/${bw.tenantId.a}/blog`);
      expect(signed.resourceType).toBe("image");
      expect(signed.allowedFormats).toBe("jpg,png,webp");
      expect(res.text).not.toMatch(/secret/i);
      // B recibe SU carpeta; el body no puede cambiarla.
      const other = await bw.post("ownerB", "/api/v1/posts/media/sign", {
        ...signBody,
        folder: `smartprop/${bw.tenantId.a}/blog`,
      });
      expect(SignEnvelope.parse(other.body).data.folder).toBe(`smartprop/${bw.tenantId.b}/blog`);
    });

    it("solo imagenes jpg, png y webp dentro del tope de tamano; un video, un pdf o un archivo enorme -> 422", async () => {
      for (const body of [
        { type: "video", contentType: "video/mp4", sizeBytes: 1000 },
        { type: "floorplan", contentType: "image/png", sizeBytes: 1000 },
        { type: "image", contentType: "application/pdf", sizeBytes: 1000 },
        { type: "image", contentType: "image/png", sizeBytes: 999_999_999 },
        { type: "image", contentType: "image/png", sizeBytes: 0 },
      ]) {
        expect(
          (await bw.post("ownerA", "/api/v1/posts/media/sign", body)).status,
          JSON.stringify(body),
        ).toBe(422);
      }
    });

    it("sin sesion -> 401; con la feature apagada -> 403", async () => {
      expect((await request(bw.app).post("/api/v1/posts/media/sign").send(signBody)).status).toBe(
        401,
      );
      bw.features.delete("blog");
      expect((await bw.post("ownerA", "/api/v1/posts/media/sign", signBody)).status).toBe(403);
    });
  });
});
