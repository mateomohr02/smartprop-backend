import type { DayKey } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import type {
  ActiveLocality,
  DayMarker,
  DayTotals,
  MetricSummaryRepository,
  RawSearchGroup,
  SearchSummaryUpsert,
} from "../../db/repositories/metric-summary.repository.js";
import { createMetricSummaryService } from "./metrics.summary.service.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const TZ = "America/Argentina/Cordoba";
const ID = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

interface FakeState {
  markers: DayMarker[];
  earliest: Date | null;
  eventUpserts: DayMarker[];
  searchGroups: RawSearchGroup[];
  /** Cantidad de ventanas de cada consulta de busquedas (una consulta por llamada). */
  searchGroupCalls: number[];
  searchUpserts: Array<{ day: DayKey; rows: SearchSummaryUpsert[] }>;
  propertyTypes: Map<string, string>;
  active: ActiveLocality[];
  catalogLocalities: Map<string, string[]>;
  neighborhoods: Map<string, string>;
  retained: DayKey[];
  totals: DayTotals;
}

function fake(initial: Partial<FakeState> = {}) {
  const state: FakeState = {
    markers: [],
    earliest: null,
    eventUpserts: [],
    searchGroups: [],
    searchGroupCalls: [],
    searchUpserts: [],
    propertyTypes: new Map(),
    active: [],
    catalogLocalities: new Map(),
    neighborhoods: new Map(),
    retained: [],
    totals: { events: 3, searches: 0, uniqueVisitors: 2 },
    ...initial,
  };
  const repository: MetricSummaryRepository = {
    lastMarker: () =>
      Promise.resolve([...state.markers].sort((a, b) => b.day.localeCompare(a.day))[0] ?? null),
    marker: (_t, day) => Promise.resolve(state.markers.find((m) => m.day === day) ?? null),
    earliestEvent: () => Promise.resolve(state.earliest),
    upsertEventSummary: (_t, window) => {
      state.eventUpserts.push(window);
      return Promise.resolve(1);
    },
    dayTotals: () => Promise.resolve(state.totals),
    searchGroups: (_t, windows) => {
      state.searchGroupCalls.push(windows.length);
      return Promise.resolve(state.searchGroups);
    },
    upsertSearchSummary: (_t, day, rows) => {
      state.searchUpserts.push({ day, rows: [...rows] });
      return Promise.resolve();
    },
    saveMarker: (_t, window) => {
      state.markers = [...state.markers.filter((m) => m.day !== window.day), { ...window }];
      return Promise.resolve();
    },
    propertyTypeIds: () => Promise.resolve(state.propertyTypes),
    activeLocalities: () => Promise.resolve(state.active),
    catalogLocalityIds: () => Promise.resolve(state.catalogLocalities),
    neighborhoodIds: () => Promise.resolve(state.neighborhoods),
    deleteSummarizedRaw: (_t, keepFromDay) => {
      state.retained.push(keepFromDay);
      return Promise.resolve({ events: 0, searches: 0 });
    },
  };
  return { state, repository };
}

const NOW = new Date("2026-11-15T06:00:00Z"); // 03:00 del 15 en Cordoba: vencido hasta el 14

describe("resumen nocturno de un tenant (L06)", () => {
  it("sin eventos no hay nada que resumir: ni dias ni marcadores", async () => {
    const { repository, state } = fake();
    const result = await createMetricSummaryService({ repository }).summarizeTenant(
      TENANT,
      TZ,
      NOW,
    );
    expect(result).toEqual({ days: [], unresolvedSearches: 0, backlogDays: 0 });
    expect(state.markers).toEqual([]);
  });

  it("la primera vez resume desde el dia del evento mas antiguo (en la zona del tenant) hasta el ultimo vencido, en orden y contiguos", async () => {
    // 2026-11-11 23:30 en Cordoba = 02:30Z del 12: pertenece al dia 11, no al 12 (MET-05).
    const { repository, state } = fake({ earliest: new Date("2026-11-12T02:30:00Z") });
    const result = await createMetricSummaryService({ repository }).summarizeTenant(
      TENANT,
      TZ,
      NOW,
    );
    expect(result.days).toEqual(["2026-11-11", "2026-11-12", "2026-11-13", "2026-11-14"]);
    expect(state.markers.map((m) => m.day).sort()).toEqual(result.days);
    const ordered = [...state.markers].sort((a, b) => a.day.localeCompare(b.day));
    for (let i = 1; i < ordered.length; i += 1) {
      expect(ordered[i]!.windowStart.getTime()).toBe(ordered[i - 1]!.windowEnd.getTime());
    }
    expect(ordered[0]!.windowStart.toISOString()).toBe("2026-11-11T03:00:00.000Z");
    expect(ordered.at(-1)!.windowEnd.toISOString()).toBe("2026-11-15T03:00:00.000Z");
    // El evento de las 23:30 del 11 queda dentro de la ventana del dia 11.
    expect(new Date("2026-11-12T02:30:00Z").getTime()).toBeLessThan(
      ordered[0]!.windowEnd.getTime(),
    );
    expect(ordered[0]!.windowEnd.toISOString()).toBe("2026-11-12T03:00:00.000Z");
  });

  it("MET-06: correrlo dos veces no recalcula nada (un dia con marcador no se vuelve a resumir)", async () => {
    const { repository, state } = fake({ earliest: new Date("2026-11-13T10:00:00Z") });
    const service = createMetricSummaryService({ repository });
    await service.summarizeTenant(TENANT, TZ, NOW);
    const upserts = state.eventUpserts.length;
    const markers = JSON.stringify(state.markers);
    const again = await service.summarizeTenant(TENANT, TZ, NOW);
    expect(again.days).toEqual([]);
    expect(state.eventUpserts).toHaveLength(upserts);
    expect(JSON.stringify(state.markers)).toBe(markers);
  });

  it("backlogDays cuenta los dias vencidos sin resumir al empezar (cron con atraso); con el cron al dia es 0", async () => {
    const { repository } = fake({ earliest: new Date("2026-11-10T10:00:00Z") });
    const service = createMetricSummaryService({ repository });
    const late = await service.summarizeTenant(TENANT, TZ, NOW); // del 10 al 14
    expect(late.backlogDays).toBe(5);
    expect(late.days).toHaveLength(5);
    const nextDay = new Date("2026-11-16T06:00:00Z"); // 03:00 del 16: vence el 15
    expect((await service.summarizeTenant(TENANT, TZ, nextDay)).backlogDays).toBe(1);
    expect((await service.summarizeTenant(TENANT, TZ, nextDay)).backlogDays).toBe(0);
  });

  it("todavia no vence el dia de ayer antes de las 03:00 locales", async () => {
    const { repository } = fake({ earliest: new Date("2026-11-13T10:00:00Z") });
    const before = new Date("2026-11-15T05:59:00Z"); // 02:59 en Cordoba
    const result = await createMetricSummaryService({ repository }).summarizeTenant(
      TENANT,
      TZ,
      before,
    );
    expect(result.days).toEqual(["2026-11-13"]);
  });

  it("MET-07: con el cron caido 3 dias, la corrida siguiente alcanza los atrasados en orden, sin saltear ninguno", async () => {
    const { repository, state } = fake({ earliest: new Date("2026-11-10T10:00:00Z") });
    const service = createMetricSummaryService({ repository });
    await service.summarizeTenant(TENANT, TZ, new Date("2026-11-12T06:00:00Z")); // hasta el 11
    expect(state.markers.map((m) => m.day).sort()).toEqual(["2026-11-10", "2026-11-11"]);
    // El cron no corre el 12, 13 y 14: vuelve el 15 y alcanza todo.
    const result = await service.summarizeTenant(TENANT, TZ, new Date("2026-11-15T06:00:00Z"));
    expect(result.days).toEqual(["2026-11-12", "2026-11-13", "2026-11-14"]);
  });

  it("acota el trabajo por corrida (`maxDaysPerRun`) y sigue en la proxima", async () => {
    const { repository } = fake({ earliest: new Date("2026-11-01T10:00:00Z") });
    const service = createMetricSummaryService({ repository, maxDaysPerRun: 3 });
    const first = await service.summarizeTenant(TENANT, TZ, NOW);
    expect(first.days).toEqual(["2026-11-01", "2026-11-02", "2026-11-03"]);
    const second = await service.summarizeTenant(TENANT, TZ, NOW);
    expect(second.days[0]).toBe("2026-11-04");
  });

  it("un cambio de zona horaria no deja huecos ni solapes: la ventana nueva arranca donde termino la anterior", async () => {
    const { repository, state } = fake({ earliest: new Date("2026-11-12T10:00:00Z") });
    const service = createMetricSummaryService({ repository });
    await service.summarizeTenant(TENANT, TZ, new Date("2026-11-13T06:00:00Z")); // dias 12 (Cordoba)
    const lastEnd = state.markers.find((m) => m.day === "2026-11-12")!.windowEnd;
    // El tenant pasa a Madrid y se resumen los dias siguientes.
    await service.summarizeTenant(TENANT, "Europe/Madrid", new Date("2026-11-15T06:00:00Z"));
    const thirteenth = state.markers.find((m) => m.day === "2026-11-13")!;
    expect(thirteenth.timezone).toBe("Europe/Madrid");
    expect(thirteenth.windowStart.getTime()).toBe(lastEnd.getTime());
    // Y el dia 12, ya resumido, conserva su zona original.
    expect(state.markers.find((m) => m.day === "2026-11-12")!.timezone).toBe(TZ);
  });
});

describe("busquedas en rangos y demanda insatisfecha", () => {
  const group = (overrides: Partial<RawSearchGroup>): RawSearchGroup => ({
    operation: "sale",
    propertyType: null,
    locality: null,
    neighborhood: null,
    currency: null,
    priceMin: null,
    priceMax: null,
    bedrooms: null,
    searches: 1,
    zeroResults: 0,
    ...overrides,
  });
  const run = async (state: Partial<FakeState>) => {
    const f = fake({ earliest: new Date("2026-11-14T10:00:00Z"), ...state });
    const result = await createMetricSummaryService({ repository: f.repository }).summarizeTenant(
      TENANT,
      TZ,
      NOW,
    );
    return { ...f, result, rows: f.state.searchUpserts.flatMap((u) => u.rows) };
  };

  it("resuelve slugs a ids, arma los rangos y cuenta las de 0 resultados", async () => {
    const { rows } = await run({
      searchGroups: [
        group({
          propertyType: "casa",
          locality: "oro-verde",
          bedrooms: 2,
          currency: "USD",
          priceMax: 8_000_000,
          searches: 4,
          zeroResults: 3,
        }),
      ],
      propertyTypes: new Map([["casa", ID(1)]]),
      active: [
        {
          localityId: ID(2),
          slug: "oro-verde",
          provinceSlug: "entre-rios",
          departmentSlug: "parana",
        },
      ],
    });
    expect(rows).toEqual([
      {
        operation: "sale",
        propertyTypeId: ID(1),
        localityId: ID(2),
        neighborhoodId: null,
        bedroomsBucket: "2",
        currency: "USD",
        priceMin: 5_000_000,
        priceMax: 10_000_000,
        searches: 4,
        zeroResults: 3,
      },
    ]);
  });

  it("agrupa busquedas distintas que caen en el mismo rango (4 y 6 dormitorios -> 4_plus, 80.000 y 90.000 USD)", async () => {
    const { rows } = await run({
      searchGroups: [
        group({ bedrooms: 4, currency: "USD", priceMax: 8_000_000, searches: 2, zeroResults: 1 }),
        group({ bedrooms: 6, currency: "USD", priceMax: 9_000_000, searches: 3, zeroResults: 3 }),
      ],
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ bedroomsBucket: "4_plus", searches: 5, zeroResults: 4 });
  });

  it("un barrio resuelve al destino si estaba fusionado (el mapa ya trae el id vigente)", async () => {
    const { rows } = await run({
      searchGroups: [
        group({ locality: "oro-verde", neighborhood: "centro", searches: 1, zeroResults: 1 }),
      ],
      active: [
        {
          localityId: ID(2),
          slug: "oro-verde",
          provinceSlug: "entre-rios",
          departmentSlug: "parana",
        },
      ],
      neighborhoods: new Map([[`${ID(2)}|centro`, ID(9)]]),
    });
    expect(rows[0]).toMatchObject({ localityId: ID(2), neighborhoodId: ID(9) });
  });

  it("localidad sin publicaciones activas: sirve el slug del catalogo solo si es inequivoco", async () => {
    const unique = await run({
      searchGroups: [group({ locality: "rosario", zeroResults: 1 })],
      catalogLocalities: new Map([["rosario", [ID(5)]]]),
    });
    expect(unique.rows[0]).toMatchObject({ localityId: ID(5) });
    const ambiguous = await run({
      searchGroups: [group({ locality: "concordia", searches: 2, zeroResults: 2 })],
      catalogLocalities: new Map([["concordia", [ID(6), ID(7)]]]),
    });
    expect(ambiguous.rows).toEqual([]);
    expect(ambiguous.result.unresolvedSearches).toBe(2);
  });

  it("un slug que no resuelve (tipo, localidad o barrio) no entra al resumen y se cuenta", async () => {
    const { rows, result } = await run({
      searchGroups: [
        group({ propertyType: "inexistente", searches: 3, zeroResults: 3 }),
        group({ locality: "no-existe", searches: 2, zeroResults: 2 }),
        group({ locality: "oro-verde", neighborhood: "no-existe", searches: 1, zeroResults: 1 }),
      ],
      active: [
        {
          localityId: ID(2),
          slug: "oro-verde",
          provinceSlug: "entre-rios",
          departmentSlug: "parana",
        },
      ],
    });
    expect(rows).toEqual([]);
    expect(result.unresolvedSearches).toBe(6);
  });

  it("sin filtros de precio ni de dormitorios: rango nulo y `any`", async () => {
    const { rows } = await run({ searchGroups: [group({ zeroResults: 1 })] });
    expect(rows[0]).toMatchObject({
      bedroomsBucket: "any",
      currency: null,
      priceMin: null,
      priceMax: null,
    });
  });
});

describe("recalculo y retencion", () => {
  it("MET-06: recalcular un dia ya resumido usa SU ventana guardada y deja el mismo marcador", async () => {
    const { repository, state } = fake({ earliest: new Date("2026-11-13T10:00:00Z") });
    const service = createMetricSummaryService({ repository });
    await service.summarizeTenant(TENANT, TZ, NOW);
    const before = JSON.stringify(state.markers.find((m) => m.day === "2026-11-13"));
    const calls = state.eventUpserts.length;
    await service.recomputeDay(TENANT, "2026-11-13", NOW);
    expect(state.eventUpserts).toHaveLength(calls + 1);
    expect(JSON.stringify(state.markers.find((m) => m.day === "2026-11-13"))).toBe(before);
  });

  it("no recalcula un dia sin resumir ni uno cuyo crudo pudo borrarse (pisaria el permanente con menos)", async () => {
    const { repository } = fake({ earliest: new Date("2026-11-13T10:00:00Z") });
    const service = createMetricSummaryService({ repository });
    await service.summarizeTenant(TENANT, TZ, NOW);
    await expect(service.recomputeDay(TENANT, "2026-11-20", NOW)).rejects.toThrow(
      /no fue resumido/,
    );
    await expect(
      service.recomputeDay(TENANT, "2026-11-13", new Date("2027-01-15T06:00:00Z")),
    ).rejects.toThrow(/no se recalcula/);
  });

  it("la retencion pide borrar el crudo de mas de 30 dias (dia UTC) con resumen", async () => {
    const { repository, state } = fake();
    await createMetricSummaryService({ repository }).retainRaw(TENANT, NOW);
    expect(state.retained).toEqual(["2026-10-16"]);
  });
});

describe("busquedas en vivo de los dias sin resumir (tiempo real del panel)", () => {
  const raw: RawSearchGroup = {
    operation: "sale",
    propertyType: "casa",
    locality: "oro-verde",
    neighborhood: null,
    currency: "USD",
    priceMin: null,
    priceMax: 8_000_000,
    bedrooms: 2,
    searches: 4,
    zeroResults: 3,
  };
  const state: Partial<FakeState> = {
    searchGroups: [raw],
    propertyTypes: new Map([["casa", ID(1)]]),
    active: [
      {
        localityId: ID(2),
        slug: "oro-verde",
        provinceSlug: "entre-rios",
        departmentSlug: "parana",
      },
    ],
  };
  const window: DayMarker = {
    day: "2026-11-14",
    timezone: TZ,
    windowStart: new Date("2026-11-14T03:00:00Z"),
    windowEnd: new Date("2026-11-15T03:00:00Z"),
  };

  it("MET-06: da exactamente las filas que el resumen nocturno escribiria para el mismo crudo", async () => {
    const live = fake(state);
    const liveRows = await createMetricSummaryService({
      repository: live.repository,
    }).liveSearchSummary(TENANT, [window]);
    const nightly = fake({ ...state, earliest: new Date("2026-11-14T10:00:00Z") });
    await createMetricSummaryService({ repository: nightly.repository }).summarizeTenant(
      TENANT,
      TZ,
      NOW,
    );
    expect(liveRows).toEqual(nightly.state.searchUpserts.flatMap((u) => u.rows));
    expect(liveRows).toHaveLength(1);
    // En vivo no escribe nada: ni resumen ni marcador.
    expect(live.state.searchUpserts).toEqual([]);
    expect(live.state.markers).toEqual([]);
  });

  it("varias ventanas abiertas salen de UNA sola consulta (no una por ventana)", async () => {
    const f = fake(state);
    const second: DayMarker = {
      ...window,
      day: "2026-11-15",
      windowStart: window.windowEnd,
      windowEnd: new Date("2026-11-16T03:00:00Z"),
    };
    await createMetricSummaryService({ repository: f.repository }).liveSearchSummary(TENANT, [
      window,
      second,
    ]);
    expect(f.state.searchGroupCalls).toEqual([2]);
  });

  it("sin ventanas abiertas no hay busquedas en vivo; lo que no resuelve a ids se descarta como en el resumen", async () => {
    const f = fake({ ...state, propertyTypes: new Map() });
    const service = createMetricSummaryService({ repository: f.repository });
    expect(await service.liveSearchSummary(TENANT, [])).toEqual([]);
    expect(await service.liveSearchSummary(TENANT, [window])).toEqual([]);
  });
});
