import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startBlogWorld, doc, paragraph, type BlogWorld } from "../../test-utils/blog-world.js";

type Saved = { data: { translations: Array<{ locale: string; status: string }> } };

/** Correcciones de la revision de seguridad de M7-02. */
describe("blog: correcciones de la revision de seguridad", () => {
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

  const pt = (overrides: Record<string, unknown> = {}) =>
    bw.translation({
      locale: "pt",
      title: "Como calcular o valor da sua casa",
      excerpt: "Um guia curto.",
      coverAlt: "Frente de uma casa",
      ...overrides,
    });
  const PT_URL = "/api/v1/public/posts/pt/como-calcular-o-valor-da-sua-casa";

  it("PUT sin `status` conserva el de la traduccion: una `approved` sigue aprobada y publica", async () => {
    const post = await bw.createPost("ownerA", {
      translations: [bw.translation(), pt({ status: "approved" })],
    });
    expect(
      (await bw.post("ownerA", `/api/v1/posts/${post.id}/transition`, { to: "published" })).status,
    ).toBe(200);
    expect((await bw.pub(PT_URL)).status).toBe(200);

    const edit = pt({ excerpt: "Resumo editado sem mandar o status." });
    delete edit.status;
    const res = await bw.put("ownerA", `/api/v1/posts/${post.id}`, { translations: [edit] });
    expect(res.status).toBe(200);
    const saved = (res.body as Saved).data.translations;
    expect(saved.find((t) => t.locale === "pt")?.status).toBe("approved");
    expect((await bw.pub(PT_URL)).status).toBe(200);

    // Un `status` explicito si lo cambia.
    const back = await bw.put("ownerA", `/api/v1/posts/${post.id}`, {
      translations: [pt({ status: "draft" })],
    });
    expect(back.status).toBe(200);
    expect((await bw.pub(PT_URL)).status).toBe(404);
  });

  it("una traduccion NUEVA creada por PUT sin `status` nace draft", async () => {
    const post = await bw.createPost("ownerA");
    const t = pt();
    delete t.status;
    const res = await bw.put("ownerA", `/api/v1/posts/${post.id}`, { translations: [t] });
    expect((res.body as Saved).data.translations.find((x) => x.locale === "pt")?.status).toBe(
      "draft",
    );
  });

  it("el detalle publico no incluye tarjetas de publicaciones fuera de las visibles (ni su id)", async () => {
    const live = await bw.w.publishableListing("ownerA", "a");
    const hidden = await bw.w.publishableListing("ownerA", "a");
    expect(
      (
        await bw.post("ownerA", `/api/v1/listings/${live.listingId}/transition`, {
          to: "published",
        })
      ).status,
    ).toBe(200);
    const card = (listingId: string) => ({ type: "listingCard", attrs: { listingId } });
    const post = await bw.publishPost("ownerA", {
      listingIds: [live.listingId, hidden.listingId],
      translations: [
        bw.translation({
          contentJson: doc(
            paragraph("a".repeat(120)),
            card(live.listingId),
            card(hidden.listingId),
          ),
        }),
      ],
    });
    const res = await bw.pub(`/api/v1/public/posts/es/${post.slug}`);
    expect(res.status).toBe(200);
    const data = (
      res.body as {
        data: {
          contentJson: { content: Array<{ type: string; attrs?: { listingId: string } }> };
          listings: Array<{ id: string }>;
        };
      }
    ).data;
    expect(data.listings.map((l) => l.id)).toEqual([live.listingId]);
    expect(
      data.contentJson.content
        .filter((b) => b.type === "listingCard")
        .map((b) => b.attrs?.listingId),
    ).toEqual([live.listingId]);
    expect(res.text).not.toContain(hidden.listingId);
  });
});
