import { describe, expect, it } from "vitest";
import {
  eventAggregateSelect,
  manyWindows,
  singleWindow,
  utcBounds,
  withSummarySource,
  type OpenWindow,
} from "./metric-aggregate.sql.js";

const window = (day: string, start: string, end: string): OpenWindow => ({
  day,
  windowStart: new Date(start),
  windowEnd: new Date(end),
});

describe("SQL de agregacion compartido entre el resumen y el panel en vivo", () => {
  it("el resumen nocturno y el panel usan el MISMO texto de agregacion (solo cambia la fuente de ventanas)", () => {
    const params = { tenant: "$1", fromDay: "$3", toDay: "$4" };
    const nightly = eventAggregateSelect(singleWindow("$2", "$5", "$6"), params);
    const live = eventAggregateSelect(manyWindows("$2", "$5", "$6"), params);
    const body = (sql: string): string => sql.slice(sql.indexOf("JOIN"));
    expect(body(nightly)).toBe(body(live));
    expect(nightly.slice(0, nightly.indexOf("FROM"))).toBe(live.slice(0, live.indexOf("FROM")));
    // Las reglas del resumen: unicos por hash del dia; entradas = page_view de ENTRADA con canal (D34: los eventos internos de
    // la visita tambien llevan canal); visitas (D33) = page_view con `entry` verdadero o ausente.
    expect(nightly).toContain(`count(DISTINCT e."visitorDayHash")`);
    expect(nightly).toContain(
      `e."eventType" = 'page_view' AND e."entry" IS NOT FALSE AND e."channel" IS NOT NULL`,
    );
    expect(nightly).toContain(
      `e."eventType" = 'page_view' AND e."entry" IS NOT FALSE))::int AS "visits"`,
    );
    // Siempre acotado al tenant y a la ventana.
    expect(nightly).toContain(`e."tenantId" = $1::uuid`);
    expect(nightly).toContain(
      `e."occurredAt" >= w."windowStart" AND e."occurredAt" < w."windowEnd"`,
    );
  });

  it("utcBounds: el menor y el mayor dia UTC que tocan las ventanas (poda de particiones)", () => {
    expect(
      utcBounds([
        window("2026-11-13", "2026-11-13T03:00:00Z", "2026-11-14T03:00:00Z"),
        window("2026-11-14", "2026-11-14T03:00:00Z", "2026-11-15T03:00:00Z"),
      ]),
    ).toEqual(["2026-11-13", "2026-11-15"]);
  });

  it("sin dias abiertos la fuente es solo MetricSummary (sin lectura del crudo)", () => {
    const bind: unknown[] = ["tenant", "2026-11-01", "2026-11-14"];
    const sql = withSummarySource([], bind);
    expect(sql).toContain(`FROM "MetricSummary"`);
    expect(sql).not.toContain("MetricEvent");
    expect(bind).toHaveLength(3);
  });

  it("con dias abiertos suma la agregacion en vivo y agrega sus parametros al final, sin pisar los de la consulta", () => {
    const bind: unknown[] = ["tenant", "2026-11-01", "2026-11-14", "page_view"];
    const open = [window("2026-11-14", "2026-11-14T03:00:00Z", "2026-11-15T03:00:00Z")];
    const sql = withSummarySource(open, bind);
    expect(sql).toContain(`FROM "MetricSummary"`);
    expect(sql).toContain("UNION ALL");
    expect(sql).toContain(`FROM "MetricEvent"`.replace("FROM ", "JOIN "));
    expect(bind.slice(0, 4)).toEqual(["tenant", "2026-11-01", "2026-11-14", "page_view"]);
    expect(bind[4]).toEqual(["2026-11-14"]);
    expect(bind[5]).toEqual([new Date("2026-11-14T03:00:00Z")]);
    expect(bind[6]).toEqual([new Date("2026-11-15T03:00:00Z")]);
    expect([bind[7], bind[8]]).toEqual(["2026-11-14", "2026-11-15"]);
    // Los parametros se referencian por su posicion real ($5 a $9) y el tenant es siempre $1.
    expect(sql).toContain("unnest($5::date[], $6::timestamptz[], $7::timestamptz[])");
    expect(sql).toContain("BETWEEN $8::date AND $9::date");
    expect(sql).toContain(`e."tenantId" = $1::uuid`);
    // Un dia nunca se cuenta dos veces: la parte almacenada excluye los dias abiertos (el mismo arreglo de dias, $5).
    expect(sql).toContain('AND "day" <> ALL($5::date[])');
  });
});
