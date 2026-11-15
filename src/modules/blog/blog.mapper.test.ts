import { PostDetailDtoSchema, PostListItemDtoSchema } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import type { PostModel } from "../../db/models/post.model.js";
import type { PostTranslationModel } from "../../db/models/post-translation.model.js";
import type { PostSearchRow } from "../../db/repositories/post.repository.js";
import { PostContractError, toPostDetailDto, toPostListItemDto } from "./blog.mapper.js";

const TENANT = "3f2b8c1e-5d4a-4b6e-9a7c-1d2e3f4a5b6c";
const POST = "4a3c9d2f-6e5b-4c7f-8b8d-2e3f4a5b6c7d";
const AUTHOR = "5b4d0e3a-7f6c-4d8a-9c9e-3f4a5b6c7d8e";
const COVER = `smartprop/${TENANT}/blog/portada`;
const urls = (id: string) => ({
  url: `https://res.example.com/${id}`,
  thumbnailUrl: `https://res.example.com/t/${id}`,
});
const DOC = { type: "doc", content: [{ type: "paragraph" }] };

const post = (overrides: Partial<Record<string, unknown>> = {}): PostModel =>
  ({
    id: POST,
    tenantId: TENANT,
    authorId: AUTHOR,
    status: "published",
    coverCloudinaryId: COVER,
    publishedAt: new Date("2026-11-01T10:00:00Z"),
    createdAt: new Date("2026-10-30T10:00:00Z"),
    updatedAt: new Date("2026-11-02T10:00:00Z"),
    ...overrides,
  }) as unknown as PostModel;

const translation = (
  locale: string,
  overrides: Record<string, unknown> = {},
): PostTranslationModel =>
  ({
    postId: POST,
    tenantId: TENANT,
    locale,
    slug: `nota-${locale}`,
    title: `Nota ${locale}`,
    excerpt: "Resumen",
    metaTitle: null,
    metaDescription: null,
    coverAlt: null,
    contentJson: DOC,
    status: "draft",
    ...overrides,
  }) as unknown as PostTranslationModel;

describe("toPostDetailDto (lista blanca del panel)", () => {
  it("arma un DTO valido, ordena las traducciones por idioma y NO incluye tenantId ni authorId", () => {
    const dto = toPostDetailDto(
      post(),
      [translation("pt"), translation("es")],
      [{ id: POST, title: "Casa", status: "published" }],
      { id: AUTHOR, name: "Ana" },
      urls,
    );
    PostDetailDtoSchema.parse(dto);
    expect(dto.translations.map((t) => t.locale)).toEqual(["es", "pt"]);
    expect(dto.cover).toEqual({ cloudinaryId: COVER, ...urls(COVER) });
    expect(dto.author).toEqual({ id: AUTHOR, name: "Ana" });
    const text = JSON.stringify(dto);
    expect(text).not.toContain("tenantId");
    expect(text).not.toContain("authorId");
    // El id del tenant solo puede aparecer dentro del id de la imagen (su carpeta en Cloudinary), nunca como campo.
    expect(text.replaceAll(COVER, "")).not.toContain(TENANT);
  });

  it("sin portada ni autor ni fecha de publicacion: nulls", () => {
    const dto = toPostDetailDto(
      post({ coverCloudinaryId: null, publishedAt: null, status: "draft" }),
      [translation("es")],
      [],
      null,
      urls,
    );
    expect([dto.cover, dto.author, dto.publishedAt]).toEqual([null, null, null]);
  });

  it("un documento guardado fuera de la lista blanca es un defecto del servidor (PostContractError, sin el contenido)", () => {
    const bad = translation("es", {
      contentJson: { type: "doc", content: [{ type: "script", secret: "x" }] },
    });
    expect(() => toPostDetailDto(post(), [bad], [], null, urls)).toThrow(PostContractError);
    try {
      toPostDetailDto(post(), [bad], [], null, urls);
    } catch (error) {
      expect((error as Error).message).not.toContain("script");
    }
  });
});

describe("toPostListItemDto", () => {
  const row: PostSearchRow = {
    id: POST,
    status: "draft",
    coverCloudinaryId: null,
    authorId: AUTHOR,
    title: "Mi nota",
    publishedAt: null,
    createdAt: new Date("2026-10-30T10:00:00Z"),
    updatedAt: new Date("2026-10-31T10:00:00Z"),
  };

  it("sin cuerpo (la lista no transporta el documento) y con los idiomas y su estado", () => {
    const dto = toPostListItemDto(
      row,
      [
        { locale: "es", status: "draft" },
        { locale: "pt", status: "approved" },
      ],
      { id: AUTHOR, name: "Ana" },
      urls,
    );
    PostListItemDtoSchema.parse(dto);
    expect(dto.locales).toEqual([
      { locale: "es", status: "draft" },
      { locale: "pt", status: "approved" },
    ]);
    expect(JSON.stringify(dto)).not.toContain("contentJson");
  });

  it("una nota sin traducciones tiene titulo null", () => {
    expect(toPostListItemDto({ ...row, title: null }, [], null, urls).title).toBeNull();
  });
});
