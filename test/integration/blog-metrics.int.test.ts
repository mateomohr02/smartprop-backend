import { randomUUID } from "node:crypto";
import { MetricsRangeDtoSchema } from "@smartprop/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { PostMetricsResponseSchema } from "../../src/modules/blog/blog.metrics.js";
import {
  startMetricsPanelWorld,
  type MetricsPanelWorld,
} from "../../test-utils/metrics-panel-world.js";

const CORDOBA = "America/Argentina/Cordoba";
const NOW = "2026-11-14T12:00:00Z"; // 09:00 del 14 en Cordoba
const RANGE = "from=2026-11-10&to=2026-11-12";

/**
 * `GET /metrics/posts` (M7-02, P6, D3): vistas, interacciones y compartidos por nota, en TIEMPO REAL: los dias resumidos
 * (el job nocturno real) mas el dia en curso agregado en vivo, en los dias de `Tenant.timezone`. Postgres real con RLS, dos tenants y un `FeatureGate` falso SIN ninguna feature de
 * metricas (el blog esta en todos los planes). El DTO es local del modulo hasta que `packages/shared` lo defina.
 */
describe("metricas por nota: GET /metrics/posts (M7-02)", () => {
  let w: MetricsPanelWorld;

  beforeAll(async () => {
    w = await startMetricsPanelWorld({
      partitions: { from: "2026-11-01", to: "2026-11-20" },
      security: { blog: { metricsMaxRows: 3 } },
    });
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });
  beforeEach(async () => {
    await w.clearMetrics();
    await w.q(`DELETE FROM "Post"`);
    await w.setTimezone("a", CORDOBA);
    await w.setTimezone("b", CORDOBA);
    w.features.clear();
    w.h.clock.set(NOW);
  });

  /** Nota sembrada como `migrator` (con titulo en es) en el estado pedido. */
  async function post(
    tenant: "a" | "b",
    title: string,
    status: "draft" | "published" | "archived" = "published",
  ): Promise<string> {
    const tenantId = w.tenantId[tenant];
    const [row] = await w.q<{ id: string }>(
      `INSERT INTO "Post" ("tenantId") VALUES ($1) RETURNING "id"`,
      [tenantId],
    );
    const id = row!.id;
    await w.q(
      `INSERT INTO "PostTranslation" ("postId","tenantId","locale","slug","title","contentJson")
       VALUES ($1,$2,'es',$3,$4,'{"type":"doc","content":[{"type":"paragraph"}]}'::jsonb)`,
      [id, tenantId, `slug-${randomUUID().slice(0, 8)}`, title],
    );
    if (status !== "draft") {
      await w.q(`UPDATE "Post" SET "status" = 'published', "publishedAt" = now() WHERE "id" = $1`, [
        id,
      ]);
    }
    if (status === "archived")
      await w.q(`UPDATE "Post" SET "status" = 'archived' WHERE "id" = $1`, [id]);
    return id;
  }

  const view = (
    tenant: "a" | "b",
    postId: string,
    at: string,
    visitor: string,
    type = "post_view",
  ) => w.event(tenant, at, { eventType: type, pageType: "post_detail", postId, visitor });

  async function scenario(): Promise<{
    one: string;
    two: string;
    draft: string;
    archived: string;
    ofB: string;
  }> {
    const one = await post("a", "Nota uno");
    const two = await post("a", "Nota dos");
    const draft = await post("a", "Nota borrador", "draft");
    const archived = await post("a", "Nota archivada", "archived");
    const ofB = await post("b", "Nota de la otra inmobiliaria");
    // Nota uno: 3 vistas el 10 y 1 el 11, 1 interaccion, 2 compartidos.
    await view("a", one, "2026-11-10T13:00:00Z", "v1");
    await view("a", one, "2026-11-10T14:00:00Z", "v2");
    await view("a", one, "2026-11-10T15:00:00Z", "v3");
    await view("a", one, "2026-11-11T15:00:00Z", "v1");
    await view("a", one, "2026-11-10T16:00:00Z", "v1", "post_interaction");
    await view("a", one, "2026-11-10T17:00:00Z", "v1", "post_share");
    await view("a", one, "2026-11-11T17:00:00Z", "v2", "post_share");
    // Nota dos: 1 vista. Archivada: 2 vistas (conserva su historial). Fuera del rango: 1 vista el 13 (resumida, pero fuera de 10 a 12).
    await view("a", two, "2026-11-10T13:00:00Z", "v1");
    await view("a", archived, "2026-11-10T13:00:00Z", "v1");
    await view("a", archived, "2026-11-11T13:00:00Z", "v2");
    await view("a", two, "2026-11-13T13:00:00Z", "v9");
    // La nota de B nunca aparece en A.
    await view("b", ofB, "2026-11-10T13:00:00Z", "v1");
    await view("b", ofB, "2026-11-10T14:00:00Z", "v2");
    await w.summarize("2026-11-14T12:00:00Z");
    return { one, two, draft, archived, ofB };
  }

  it("devuelve vistas, interacciones y compartidos por nota (de mas a menos vistas) y el total del rango; DTO valido", async () => {
    const ids = await scenario();
    const res = await w.get("ownerA", `/api/v1/metrics/posts?${RANGE}`);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("private, no-store");
    const dto = PostMetricsResponseSchema.parse(res.body).data;
    MetricsRangeDtoSchema.parse(dto.range);
    expect(dto.range).toEqual({
      from: "2026-11-10",
      to: "2026-11-12",
      granularity: "day",
      timezone: CORDOBA,
    });
    expect(dto.items).toEqual([
      {
        postId: ids.one,
        title: "Nota uno",
        status: "published",
        views: 4,
        interactions: 1,
        shares: 2,
      },
      {
        postId: ids.archived,
        title: "Nota archivada",
        status: "archived",
        views: 2,
        interactions: 0,
        shares: 0,
      },
      {
        postId: ids.two,
        title: "Nota dos",
        status: "published",
        views: 1,
        interactions: 0,
        shares: 0,
      },
    ]);
    expect(dto.totals).toEqual({ views: 7, interactions: 1, shares: 2 });
    expect(dto.hasMore).toBe(false);
    // Un borrador sin eventos no figura; la nota de B jamas.
    const text = JSON.stringify(res.body);
    expect(text).not.toContain(ids.draft);
    expect(text).not.toContain(ids.ofB);
    expect(text).not.toContain("otra inmobiliaria");
    expect(text).not.toContain(w.tenantId.a);
  });

  it("sin features de metricas igual responde (el blog esta en todos los planes) y todos los roles pueden leerlo", async () => {
    await scenario();
    for (const user of ["ownerA", "adminA", "agentA"] as const) {
      expect((await w.get(user, `/api/v1/metrics/posts?${RANGE}`)).status, user).toBe(200);
    }
    expect((await w.get("ownerA", `/api/v1/metrics/overview?${RANGE}`)).status).toBe(200);
  });

  it("tiempo real: el dia en curso (sin resumir) cuenta al instante, combinado con los dias resumidos, en la zona horaria del tenant", async () => {
    const ids = await scenario();
    // Un evento nuevo de hoy (sin resumir) se suma en la respuesta siguiente.
    await view("a", ids.one, "2026-11-14T10:00:00Z", "v7");
    await view("a", ids.one, "2026-11-14T10:05:00Z", "v7", "post_share");
    const dto = PostMetricsResponseSchema.parse(
      (await w.get("ownerA", "/api/v1/metrics/posts?from=2026-11-10&to=2026-11-14")).body,
    ).data;
    expect(dto.items.find((i) => i.postId === ids.one)).toMatchObject({ views: 5, shares: 3 });
    // El total del rango incluye la vista y el compartido de hoy (7 + 1 y 2 + 1; la vista del 13 de la nota dos tambien).
    expect(dto.totals).toEqual({ views: 9, interactions: 1, shares: 3 });
    // Un dia entero sin resumir (cron caido) tambien sale en vivo.
    expect(
      PostMetricsResponseSchema.parse(
        (await w.get("ownerA", "/api/v1/metrics/posts?from=2026-11-14&to=2026-11-14")).body,
      ).data.totals,
    ).toEqual({ views: 1, interactions: 0, shares: 1 });
    // El dia 13 ya esta resumido: su unica vista de la nota dos si cuenta.
    // El dia 13 ya esta resumido: su unica vista de la nota dos si cuenta.
    const day13 = PostMetricsResponseSchema.parse(
      (await w.get("ownerA", "/api/v1/metrics/posts?from=2026-11-13&to=2026-11-13")).body,
    ).data;
    expect(day13.items.find((i) => i.postId === ids.two)?.views).toBe(1);
  });

  it("MET-06: vivo == resumen; el numero por nota es el mismo antes y despues de que el cron resuma el dia, y B no entra", async () => {
    const one = await post("a", "Nota en vivo");
    const ofB = await post("b", "Nota ajena");
    await view("a", one, "2026-11-13T13:00:00Z", "v1");
    await view("a", one, "2026-11-13T14:00:00Z", "v2");
    await view("a", one, "2026-11-13T15:00:00Z", "v1", "post_interaction");
    await view("a", one, "2026-11-14T10:00:00Z", "v3", "post_share");
    await view("b", ofB, "2026-11-13T13:00:00Z", "v1");
    const get = async () =>
      PostMetricsResponseSchema.parse(
        (await w.get("ownerA", "/api/v1/metrics/posts?from=2026-11-12&to=2026-11-14")).body,
      ).data;
    const live = await get(); // nada resumido todavia
    expect(
      await w.q(`SELECT 1 FROM "MetricSummaryDay" WHERE "tenantId" = $1`, [w.tenantId.a]),
    ).toHaveLength(0);
    expect(live.totals).toEqual({ views: 2, interactions: 1, shares: 1 });
    expect(JSON.stringify(live)).not.toContain(ofB);
    await w.summarize(NOW); // resume el 13; el 14 sigue abierto
    expect(await get()).toEqual(live);
  });

  it("acepta un preset en lugar de fechas y rechaza rangos invalidos (422)", async () => {
    await scenario();
    const preset = await w.get("ownerA", "/api/v1/metrics/posts?preset=last_7_days");
    expect(preset.status).toBe(200);
    expect(PostMetricsResponseSchema.parse(preset.body).data.range).toMatchObject({
      from: "2026-11-08",
      to: "2026-11-14",
    });
    for (const query of [
      "from=2026-11-12&to=2026-11-10",
      "from=2026-11-10",
      "from=ayer&to=hoy",
      "preset=last_year",
      `preset=last_7_days&${RANGE}`,
      "from=2024-01-01&to=2026-11-14",
    ]) {
      const res = await w.get("ownerA", `/api/v1/metrics/posts?${query}`);
      expect(res.status, query).toBe(422);
    }
  });

  it("muestra las notas de mas vistas y avisa si hay mas (tope configurable)", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const id = await post("a", `Nota numero ${String(i)}`);
      ids.push(id);
      for (let v = 0; v <= i; v += 1) await view("a", id, "2026-11-10T13:00:00Z", `v${String(v)}`);
    }
    await w.summarize("2026-11-14T12:00:00Z");
    const dto = PostMetricsResponseSchema.parse(
      (await w.get("ownerA", `/api/v1/metrics/posts?${RANGE}`)).body,
    ).data;
    expect(dto.items).toHaveLength(3);
    expect(dto.items.map((i) => i.views)).toEqual([5, 4, 3]);
    expect(dto.hasMore).toBe(true);
    // El total incluye TODAS las notas, no solo las listadas.
    expect(dto.totals.views).toBe(15);
  });

  it("aislamiento: B ve solo lo suyo y A no ve lo de B", async () => {
    const ids = await scenario();
    const b = PostMetricsResponseSchema.parse(
      (await w.get("ownerB", `/api/v1/metrics/posts?${RANGE}`)).body,
    ).data;
    expect(b.items).toEqual([
      {
        postId: ids.ofB,
        title: "Nota de la otra inmobiliaria",
        status: "published",
        views: 2,
        interactions: 0,
        shares: 0,
      },
    ]);
    expect(b.totals.views).toBe(2);
  });

  it("`totals` solo suma eventos de notas REALES del tenant: un id inventado o de otro tenant no cuenta", async () => {
    const ids = await scenario();
    await view("a", randomUUID(), "2026-11-10T13:00:00Z", "v1");
    await view("a", ids.ofB, "2026-11-10T13:00:00Z", "v1");
    await w.summarize("2026-11-14T12:00:00Z");
    const dto = PostMetricsResponseSchema.parse(
      (await w.get("ownerA", `/api/v1/metrics/posts?${RANGE}`)).body,
    ).data;
    expect(dto.totals).toEqual({ views: 7, interactions: 1, shares: 2 });
  });
});
