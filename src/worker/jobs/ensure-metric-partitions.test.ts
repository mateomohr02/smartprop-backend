import type { DayKey } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import {
  METRIC_PARTITION_NAME_REGEX,
  metricPartitionDays,
  metricPartitionName,
  metricPartitionStatements,
  metricPartitionsDdl,
} from "../../db/metric-partitions.js";
import { FakeClock } from "../../shared/clock/index.js";
import { ensureMetricPartitions, type PartitionAdmin } from "./ensure-metric-partitions.js";

function fakeAdmin(existing: DayKey[] = []) {
  const days = new Set<DayKey>(existing);
  const created: DayKey[][] = [];
  const admin: PartitionAdmin = {
    existingDays: () => Promise.resolve([...days]),
    createPartitions: (toCreate) => {
      created.push([...toCreate]);
      for (const day of toCreate) days.add(day);
      return Promise.resolve();
    },
  };
  return { admin, created, days };
}

describe("DDL de las particiones diarias de MetricEvent", () => {
  it("el nombre sale de un dia valido y solo de ahi", () => {
    expect(metricPartitionName("2026-11-14")).toBe("MetricEvent_20261114");
    expect(metricPartitionName("2026-11-14")).toMatch(METRIC_PARTITION_NAME_REGEX);
    for (const bad of ["2026-13-01", "20261114", "2026-11-14'; DROP TABLE x;--", ""]) {
      expect(() => metricPartitionName(bad), bad).toThrow();
    }
  });

  it("cada particion cubre exactamente un dia UTC y lleva RLS forzado, politica y privilegios del padre", () => {
    const [create, policy, grant] = metricPartitionStatements("2026-12-31");
    expect(create).toContain(`FOR VALUES FROM ('2026-12-31') TO ('2027-01-01')`);
    expect(policy).toContain("ENABLE ROW LEVEL SECURITY");
    expect(policy).toContain("FORCE ROW LEVEL SECURITY");
    expect(policy).toContain("tenant_isolation");
    expect(grant).toBe(`GRANT SELECT, INSERT ON "MetricEvent_20261231" TO app`);
    expect(grant).not.toMatch(/UPDATE|DELETE/);
  });

  it("dias consecutivos, incluidos ambos extremos y el cambio de mes", () => {
    expect(metricPartitionDays("2026-11-29", "2026-12-02")).toEqual([
      "2026-11-29",
      "2026-11-30",
      "2026-12-01",
      "2026-12-02",
    ]);
    expect(metricPartitionDays("2026-11-14", "2026-11-14")).toEqual(["2026-11-14"]);
    expect(metricPartitionDays("2026-11-15", "2026-11-14")).toEqual([]);
  });

  it("el DDL de varios dias es una sola cadena con una sentencia por punto y coma", () => {
    const ddl = metricPartitionsDdl(["2026-11-14", "2026-11-15"]);
    expect(ddl.match(/CREATE TABLE/g)).toHaveLength(2);
    expect(ddl.match(/GRANT SELECT, INSERT/g)).toHaveLength(2);
  });
});

describe("job metrics-partitions · ensureMetricPartitions", () => {
  it("crea de ayer a hoy + 7 (UTC) lo que falta", async () => {
    const { admin, created } = fakeAdmin();
    const summary = await ensureMetricPartitions({ admin }, new FakeClock("2026-11-14T15:00:00Z"));
    expect(created).toHaveLength(1);
    expect(created[0]![0]).toBe("2026-11-13");
    expect(created[0]!.at(-1)).toBe("2026-11-21");
    expect(summary).toEqual({ created: created[0], existing: 0 });
  });

  it("es idempotente: la segunda corrida no crea nada", async () => {
    const { admin, created } = fakeAdmin();
    const clock = new FakeClock("2026-11-14T15:00:00Z");
    await ensureMetricPartitions({ admin }, clock);
    const again = await ensureMetricPartitions({ admin }, clock);
    expect(again).toEqual({ created: [], existing: 9 });
    expect(created).toHaveLength(1);
  });

  it("solo crea los dias faltantes cuando el reloj avanza", async () => {
    const { admin, created } = fakeAdmin();
    const clock = new FakeClock("2026-11-14T15:00:00Z");
    await ensureMetricPartitions({ admin }, clock);
    clock.advance(2 * 24 * 3600 * 1000);
    const next = await ensureMetricPartitions({ admin }, clock);
    expect(next.created).toEqual(["2026-11-22", "2026-11-23"]);
    expect(created).toHaveLength(2);
  });

  it("corta el dia en UTC, no en la hora local: 23:30 en Cordoba ya es el dia siguiente", async () => {
    const { admin, created } = fakeAdmin();
    await ensureMetricPartitions({ admin }, new FakeClock("2026-11-15T02:30:00Z"));
    expect(created[0]![0]).toBe("2026-11-14"); // ayer UTC = 14; hoy UTC = 15
    expect(created[0]!.at(-1)).toBe("2026-11-22");
  });

  it("respeta el horizonte configurado", async () => {
    const { admin, created } = fakeAdmin();
    await ensureMetricPartitions({ admin, horizonDays: 2 }, new FakeClock("2026-11-14T00:00:00Z"));
    expect(created[0]).toEqual(["2026-11-13", "2026-11-14", "2026-11-15", "2026-11-16"]);
  });

  it("nunca borra particiones (el borrado del crudo es del resumen nocturno)", async () => {
    const { admin, days } = fakeAdmin(["2026-01-01"]);
    await ensureMetricPartitions({ admin }, new FakeClock("2026-11-14T15:00:00Z"));
    expect(days.has("2026-01-01")).toBe(true);
  });

  it("propaga el error del administrador (la proxima pasada reintenta)", async () => {
    const admin: PartitionAdmin = {
      existingDays: () => Promise.resolve([]),
      createPartitions: () => Promise.reject(new Error("sin permiso")),
    };
    await expect(
      ensureMetricPartitions({ admin }, new FakeClock("2026-11-14T15:00:00Z")),
    ).rejects.toThrow("sin permiso");
  });
});
