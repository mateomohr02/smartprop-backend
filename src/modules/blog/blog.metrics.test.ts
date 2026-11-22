import type { Transaction } from "sequelize";
import { describe, expect, it, vi } from "vitest";
import type {
  PostMetricsRepository,
  PostMetricsRow,
} from "../../db/repositories/post-metrics.repository.js";
import { runWithContext } from "../../shared/tenancy/context.js";
import { PostMetricsDtoSchema, createPostMetricsService } from "./blog.metrics.js";

const TENANT = "3f2b8c1e-5d4a-4b6e-9a7c-1d2e3f4a5b6c";

// `loadTenantInfo` lee `Tenant` con el modelo: se reemplaza por la zona horaria fija de la prueba.
vi.mock("../listing/listing.loaders.js", () => ({
  loadTenantInfo: () =>
    Promise.resolve({ timezone: "America/Argentina/Cordoba", brokerLicense: null }),
}));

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

const row = (n: number): PostMetricsRow => ({
  postId: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`,
  status: "published",
  title: `Nota ${String(n)}`,
  views: 10 - n,
  interactions: n,
  shares: 0,
});

function service(rows: PostMetricsRow[], maxRows = 2, truncated = false) {
  const calls: unknown[][] = [];
  const repository: PostMetricsRepository = {
    byPost: (...args: unknown[]) => {
      calls.push(args);
      return Promise.resolve({ rows, totals: { views: 99, interactions: 7, shares: 3 } });
    },
  };
  const window = {
    day: "2026-11-12",
    timezone: "America/Argentina/Cordoba",
    windowStart: new Date("2026-11-12T03:00:00Z"),
    windowEnd: new Date("2026-11-13T03:00:00Z"),
  };
  const openWindows = () => Promise.resolve({ windows: [window], truncated });
  return { svc: createPostMetricsService({ repository, maxRows, openWindows }), calls, window };
}

describe("metricas por nota (servicio)", () => {
  it("pide una fila de mas al repositorio para saber si hubo mas, y recorta a `maxRows`", async () => {
    const { svc, calls, window } = service([row(1), row(2), row(3)]);
    const dto = await inContext(() => svc.byPost({ from: "2026-11-10", to: "2026-11-12" }));
    PostMetricsDtoSchema.parse(dto);
    expect(dto.items.map((i) => i.title)).toEqual(["Nota 1", "Nota 2"]);
    expect(dto.hasMore).toBe(true);
    // (tenantId del contexto, from, to, maxRows, dias abiertos en vivo): el repositorio suma 1 por su cuenta.
    expect(calls[0]).toEqual([TENANT, "2026-11-10", "2026-11-12", 2, [window]]);
  });

  it("sin mas filas que el tope: hasMore es false; el total viene del repositorio (todas las notas)", async () => {
    const { svc } = service([row(1)]);
    const dto = await inContext(() => svc.byPost({ from: "2026-11-10", to: "2026-11-12" }));
    expect(dto.hasMore).toBe(false);
    expect(dto.totals).toEqual({ views: 99, interactions: 7, shares: 3 });
  });

  it("el rango sale con la zona horaria del tenant y granularidad diaria; sin notas la lista es vacia", async () => {
    const { svc } = service([]);
    const dto = await inContext(() => svc.byPost({ from: "2026-11-10", to: "2026-11-12" }));
    expect(dto.range).toEqual({
      from: "2026-11-10",
      to: "2026-11-12",
      granularity: "day",
      timezone: "America/Argentina/Cordoba",
    });
    expect(dto.items).toEqual([]);
  });

  it("hasPendingDays solo se informa cuando hay dias abiertos mas viejos que el tope del calculo en vivo", async () => {
    const full = service([row(1)], 2, true);
    const pending = await inContext(() =>
      full.svc.byPost({ from: "2026-10-01", to: "2026-11-12" }),
    );
    expect(pending.range.hasPendingDays).toBe(true);
    PostMetricsDtoSchema.parse(pending);
    const ok = await inContext(() =>
      service([row(1)]).svc.byPost({ from: "2026-11-10", to: "2026-11-12" }),
    );
    expect(ok.range).not.toHaveProperty("hasPendingDays");
  });

  it("el tenant sale del CONTEXTO: sin contexto falla en vez de consultar sin tenant", async () => {
    const { svc } = service([]);
    await expect(svc.byPost({ from: "2026-11-10", to: "2026-11-12" })).rejects.toThrow();
  });
});
