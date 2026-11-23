import {
  ApiErrorResponseSchema,
  PaymentListResponseSchema,
  PostListDtoSchema,
  apiSuccessSchema,
} from "@smartprop/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startBillingWorld, type BillingWorld } from "../../test-utils/billing-world.js";
import { startBlogWorld, type BlogWorld } from "../../test-utils/blog-world.js";

const PostPage = apiSuccessSchema(PostListDtoSchema);

/** D40 · historial de pagos (P8) y notas del blog con orden y filtros por columna en la API. Postgres real con RLS. */
describe("D40 · historial de pagos (GET /billing/payments)", () => {
  let w: BillingWorld;
  const refs: Record<"old" | "mid" | "new", string> = { old: "", mid: "", new: "" };

  beforeAll(async () => {
    w = await startBillingWorld();
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });
  beforeEach(async () => {
    await w.reset();
    // Tres pagos propios con fechas y estados distintos (los siembra el rol `migrator`; el tenant A ya trae uno).
    await w.q(`DELETE FROM "Payment" WHERE "tenantId" = $1`, [w.tenantId.a]);
    const [sub] = await w.q<{ id: string }>(
      `SELECT "id" FROM "Subscription" WHERE "tenantId" = $1`,
      [w.tenantId.a],
    );
    const insert = async (
      key: keyof typeof refs,
      reference: string,
      status: string,
      createdAt: string,
      paidAt: string | null,
    ): Promise<void> => {
      refs[key] = reference;
      await w.q(
        `INSERT INTO "Payment" ("tenantId","subscriptionId","providerPaymentId","status","amount","appliedKey","paidAt","createdAt")
         VALUES ($1,$2,$3,$4,1000000,$5,$6::timestamptz,$7::timestamptz)`,
        [w.tenantId.a, sub!.id, reference, status, `${reference}:${status}`, paidAt, createdAt],
      );
    };
    await insert("old", "mp-100_a", "approved", "2026-09-10T15:00:00Z", "2026-09-10T15:01:00Z");
    await insert("mid", "mp-200-b", "rejected", "2026-10-10T15:00:00Z", null);
    await insert("new", "mp-300_c", "approved", "2026-11-10T02:30:00Z", "2026-11-10T02:31:00Z");
  });

  const payments = async (query: string, user: "ownerA" | "ownerB" = "ownerA") => {
    const res = await w.get(user, `/api/v1/billing/payments?${query}`);
    expect(res.status, res.text).toBe(200);
    return PaymentListResponseSchema.parse(res.body).data!;
  };
  const refsOf = async (query: string, user?: "ownerA" | "ownerB"): Promise<string[]> =>
    (await payments(query, user)).items.map((i) => i.reference);

  it("sin parametros nuevos rige el orden anterior (mas nuevo primero) y `order=asc` lo invierte", async () => {
    expect(await refsOf("")).toEqual([refs.new, refs.mid, refs.old]);
    expect(await refsOf("order=asc")).toEqual([refs.old, refs.mid, refs.new]);
  });

  it("ordena por estado, fecha de creacion y de pago sobre todo el historial (pagina por pagina)", async () => {
    expect(await refsOf("sort=createdAt:asc&pageSize=1&page=2")).toEqual([refs.mid]);
    expect(await refsOf("sort=status:desc,createdAt:desc")).toEqual([refs.mid, refs.new, refs.old]);
    // `paidAt` nulo (el rechazado) va al final en cualquier direccion.
    expect((await refsOf("sort=paidAt:asc")).at(-1)).toBe(refs.mid);
    expect((await refsOf("sort=paidAt:desc")).at(-1)).toBe(refs.mid);
  });

  it("filtra por estado (in), por fecha (dias del tenant, ambos inclusive) y por referencia (contiene, literal)", async () => {
    expect(await refsOf("f.status=in:approved")).toEqual([refs.new, refs.old]);
    expect(await refsOf("f.status=in:rejected,pending")).toEqual([refs.mid]);
    // 2026-11-10T02:30Z es el 9/11 23:30 en Cordoba (UTC-3): el corte de dia es el del tenant, no UTC.
    expect(await refsOf("f.createdAt=between:2026-11-09,2026-11-09")).toEqual([refs.new]);
    expect(await refsOf("f.createdAt=between:2026-11-10,")).toEqual([]);
    expect(await refsOf("f.createdAt=between:2026-10-01,2026-10-31")).toEqual([refs.mid]);
    expect(await refsOf("f.paidAt=between:2026-09-01,2026-09-30")).toEqual([refs.old]);
    expect(await refsOf(`f.reference=contains:${encodeURIComponent("%")}`)).toEqual([]);
    expect(await refsOf(`f.reference=contains:${encodeURIComponent("0_")}`)).toEqual([
      refs.new,
      refs.old,
    ]);
    expect(await refsOf(`f.reference=contains:${encodeURIComponent("0\\")}`)).toEqual([]);
    expect(await refsOf("f.reference=contains:MP-200")).toEqual([refs.mid]);
  });

  it("el total y las paginas siguen a los filtros", async () => {
    const page = await payments("f.status=in:approved&pageSize=1&page=2");
    expect(page).toMatchObject({ total: 2, totalPages: 2, page: 2 });
    expect(page.items.map((i) => i.reference)).toEqual([refs.old]);
  });

  it("columnas fuera de la lista blanca y valores mal formados se rechazan (422)", async () => {
    for (const query of [
      "sort=amount:asc",
      "sort=provider:asc",
      `sort=${encodeURIComponent('status"; DROP TABLE "Payment"; --')}:asc`,
      "f.amount=between:1,2",
      "f.status=in:refunded,hacked",
      "f.reference=in:abc",
      "f.createdAt=between:ayer,hoy",
      // Revision de seguridad D38-D41: una pagina enorme no puede llegar al OFFSET (antes era un 500).
      "page=1001",
      "page=100000000000000000000",
    ]) {
      const res = await w.get("ownerA", `/api/v1/billing/payments?${query}`);
      expect(res.status, query).toBe(422);
      ApiErrorResponseSchema.parse(res.body);
    }
    expect((await w.q(`SELECT count(*)::int AS n FROM "Payment"`))[0]).toMatchObject({ n: 4 });
  });

  it("aislamiento: ningun filtro u orden devuelve pagos de B, y buscar la referencia de B en A da 0 filas", async () => {
    const bRef = w.h.seed.b.providerPaymentId;
    for (const query of [
      "sort=createdAt:asc",
      "f.status=in:approved,rejected,pending,cancelled,refunded,charged_back",
      `f.reference=contains:${encodeURIComponent(bRef)}`,
      "f.createdAt=between:2000-01-01,2100-01-01",
    ]) {
      const page = await payments(`${query}&pageSize=100`);
      expect(
        page.items.map((i) => i.reference),
        query,
      ).not.toContain(bRef);
      expect(page.total, query).toBe(page.items.length);
    }
    expect(await refsOf(`f.reference=contains:${encodeURIComponent(bRef)}`)).toEqual([]);
    // B ve solo lo suyo con los mismos filtros.
    expect(await refsOf("sort=createdAt:asc", "ownerB")).toEqual([bRef]);
  });
});

describe("D40 · notas del blog (GET /posts)", () => {
  let bw: BlogWorld;
  const posts: Record<"alfa" | "beta" | "gama", string> = { alfa: "", beta: "", gama: "" };

  beforeAll(async () => {
    bw = await startBlogWorld();
  }, 240_000);
  afterAll(async () => {
    await bw?.close();
  });
  beforeEach(async () => {
    await bw.reset();
    const make = async (
      label: keyof typeof posts,
      title: string,
      overrides: Record<string, unknown> = {},
    ): Promise<void> => {
      posts[label] = (
        await bw.createPost("ownerA", {
          translations: [bw.translation({ title })],
          ...overrides,
        })
      ).id;
    };
    await make("alfa", "Alfa: tasacion 100%");
    await make("beta", "Beta del barrio");
    await make("gama", "Gama_fotos");
    // Estados y fechas distintos (como migrator): beta publicada, gama archivada.
    await bw.q(
      `UPDATE "Post" SET "status" = 'published', "publishedAt" = '2026-11-02T12:00:00Z' WHERE "id" = $1`,
      [posts.beta],
    );
    await bw.q(
      `UPDATE "Post" SET "status" = 'published', "publishedAt" = '2026-11-05T12:00:00Z' WHERE "id" = $1`,
      [posts.gama],
    );
    await bw.q(`UPDATE "Post" SET "status" = 'archived' WHERE "id" = $1`, [posts.gama]);
    await bw.q(`UPDATE "Post" SET "createdAt" = '2026-10-01T12:00:00Z' WHERE "id" = $1`, [
      posts.alfa,
    ]);
    await bw.q(`UPDATE "Post" SET "createdAt" = '2026-10-15T12:00:00Z' WHERE "id" = $1`, [
      posts.beta,
    ]);
    await bw.q(`UPDATE "Post" SET "createdAt" = '2026-10-30T12:00:00Z' WHERE "id" = $1`, [
      posts.gama,
    ]);
  });

  const labels = async (query: string, user: "ownerA" | "ownerB" = "ownerA"): Promise<string[]> => {
    const res = await bw.get(user, `/api/v1/posts?${query}`);
    expect(res.status, res.text).toBe(200);
    const map = Object.fromEntries(Object.entries(posts).map(([label, id]) => [id, label]));
    return PostPage.parse(res.body).data.items.map((item) => map[item.id] ?? `OTRO:${item.id}`);
  };

  it("ordena por titulo (sin acentos), estado y fechas sobre todo el conjunto", async () => {
    expect(await labels("sort=title:asc")).toEqual(["alfa", "beta", "gama"]);
    expect(await labels("sort=title:desc&pageSize=1&page=1")).toEqual(["gama"]);
    expect(await labels("sort=createdAt:asc")).toEqual(["alfa", "beta", "gama"]);
    expect(await labels("sort=status:asc,title:desc")).toEqual(["gama", "alfa", "beta"]);
    // `publishedAt` nulo (el borrador) va al final.
    expect((await labels("sort=publishedAt:desc")).at(-1)).toBe("alfa");
    // El parametro anterior sigue valiendo.
    expect(await labels("sort=createdAt&order=desc")).toEqual(["gama", "beta", "alfa"]);
  });

  it("filtra por estado, idioma (traduccion existente), titulo (literal) y fecha", async () => {
    expect(await labels("f.status=in:published,archived")).toEqual(
      expect.arrayContaining(["beta", "gama"]),
    );
    expect(await labels("f.status=in:draft")).toEqual(["alfa"]);
    expect(await labels("f.locale=in:es&sort=title:asc")).toEqual(["alfa", "beta", "gama"]);
    expect(await labels("f.locale=in:pt")).toEqual([]);
    expect(await labels(`f.title=contains:${encodeURIComponent("100%")}`)).toEqual(["alfa"]);
    expect(await labels(`f.title=contains:${encodeURIComponent("a_f")}`)).toEqual(["gama"]);
    expect(await labels(`f.title=contains:${encodeURIComponent("TASACION")}`)).toEqual(["alfa"]);
    expect(await labels("f.createdAt=between:2026-10-10,2026-10-20")).toEqual(["beta"]);
    expect(await labels("f.publishedAt=between:2026-11-01,2026-11-03")).toEqual(["beta"]);
    expect(await labels(`f.author=in:${bw.w.userId.ownerA}`)).toHaveLength(3);
  });

  it("se combinan con los parametros anteriores (AND) y el total sigue a los filtros", async () => {
    expect(await labels("status=published&f.title=contains:beta")).toEqual(["beta"]);
    expect(await labels("status=draft&f.title=contains:beta")).toEqual([]);
    const res = await bw.get(
      "ownerA",
      "/api/v1/posts?f.status=in:published,archived&pageSize=1&page=2",
    );
    expect(PostPage.parse(res.body).data).toMatchObject({ total: 2, totalPages: 2, page: 2 });
  });

  it("rechaza columnas y valores fuera de la lista blanca (422)", async () => {
    for (const query of [
      "sort=locale:asc",
      "sort=author:asc",
      "sort=body:asc",
      `sort=${encodeURIComponent('title"; DROP TABLE "Post"; --')}:asc`,
      "f.body=contains:x",
      "f.status=in:published,hacked",
      "f.author=in:no-uuid",
    ]) {
      const res = await bw.get("ownerA", `/api/v1/posts?${query}`);
      expect(res.status, query).toBe(422);
    }
  });

  it("aislamiento: ningun filtro u orden devuelve notas de B ni f.author con un UUID de B devuelve nada", async () => {
    const theirs = await bw.createPost("ownerB");
    for (const query of [
      "sort=title:asc",
      "f.status=in:draft,published,archived",
      "f.locale=in:es",
      "f.title=contains:a",
    ]) {
      const res = await bw.get("ownerA", `/api/v1/posts?${query}&pageSize=100`);
      const page = PostPage.parse(res.body).data;
      expect(
        page.items.map((i) => i.id),
        query,
      ).not.toContain(theirs.id);
      expect(page.total, query).toBe(page.items.length);
    }
    expect(await labels(`f.author=in:${bw.w.userId.ownerB}`)).toEqual([]);
    expect(await labels("sort=title:asc", "ownerB")).toHaveLength(1);
  });
});
