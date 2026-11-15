import type { DayKey } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../shared/clock/index.js";
import {
  DEFAULT_PARTITION_HORIZON_DAYS,
  PARTITION_BATCH_DAYS,
  ensureMetricPartitions,
  type PartitionAdmin,
} from "./ensure-metric-partitions.js";
import {
  METRIC_PARTITION_NAME_REGEX,
  metricPartitionDays,
  metricPartitionName,
  metricPartitionStatements,
  metricPartitionsDdl,
} from "./metric-partitions.js";

function fakeAdmin(existing: DayKey[] = [], failTimes = 0) {
  const days = new Set<DayKey>(existing);
  const created: DayKey[][] = [];
  let failures = failTimes;
  let calls = 0;
  const admin: PartitionAdmin = {
    existingDays: () => Promise.resolve([...days]),
    createPartitions: (toCreate) => {
      calls += 1;
      if (failures > 0) {
        failures -= 1;
        return Promise.reject(new Error("lock_timeout"));
      }
      created.push([...toCreate]);
      for (const day of toCreate) days.add(day);
      return Promise.resolve();
    },
  };
  return { admin, created, days, calls: () => calls };
}

const noSleep = () => Promise.resolve();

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
    // M6-03: DELETE solo para la retencion del crudo (bajo RLS, por tenant); UPDATE sigue sin concederse.
    expect(grant).toBe(`GRANT SELECT, INSERT, DELETE ON "MetricEvent_20261231" TO app`);
    expect(grant).not.toMatch(/UPDATE/);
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
    expect(ddl.match(/GRANT SELECT, INSERT, DELETE/g)).toHaveLength(2);
  });
});

describe("ensureMetricPartitions (db:ensure-partitions)", () => {
  it("por defecto deja ayer + hoy + 365 dias (UTC), en lotes", async () => {
    const { admin, created, days } = fakeAdmin();
    const summary = await ensureMetricPartitions({ admin }, new FakeClock("2026-11-14T15:00:00Z"));
    expect(DEFAULT_PARTITION_HORIZON_DAYS).toBe(365);
    expect(days.size).toBe(367);
    expect(days.has("2026-11-13")).toBe(true);
    expect(days.has("2027-11-14")).toBe(true); // hoy + 365
    expect(days.has("2027-11-15")).toBe(false);
    expect(created.every((batch) => batch.length <= PARTITION_BATCH_DAYS)).toBe(true);
    expect(created.length).toBe(Math.ceil(367 / PARTITION_BATCH_DAYS));
    expect(summary).toEqual({ created: created.flat(), existing: 0 });
  });

  it("es idempotente: la segunda corrida no crea nada", async () => {
    const { admin, calls } = fakeAdmin();
    const clock = new FakeClock("2026-11-14T15:00:00Z");
    await ensureMetricPartitions({ admin }, clock);
    const before = calls();
    const again = await ensureMetricPartitions({ admin }, clock);
    expect(again).toEqual({ created: [], existing: 367 });
    expect(calls()).toBe(before);
  });

  it("solo crea los dias faltantes cuando el reloj avanza (un despliegue por dia mantiene el horizonte)", async () => {
    const { admin } = fakeAdmin();
    const clock = new FakeClock("2026-11-14T15:00:00Z");
    await ensureMetricPartitions({ admin }, clock);
    clock.advance(2 * 24 * 3600 * 1000);
    const next = await ensureMetricPartitions({ admin }, clock);
    expect(next.created).toEqual(["2027-11-15", "2027-11-16"]);
  });

  it("corta el dia en UTC, no en la hora local: 23:30 en Cordoba ya es el dia siguiente", async () => {
    const { admin, created } = fakeAdmin();
    await ensureMetricPartitions({ admin, horizonDays: 2 }, new FakeClock("2026-11-15T02:30:00Z"));
    expect(created.flat()).toEqual(["2026-11-14", "2026-11-15", "2026-11-16", "2026-11-17"]);
  });

  it("respeta el horizonte configurado", async () => {
    const { admin, created } = fakeAdmin();
    await ensureMetricPartitions({ admin, horizonDays: 2 }, new FakeClock("2026-11-14T00:00:00Z"));
    expect(created[0]).toEqual(["2026-11-13", "2026-11-14", "2026-11-15", "2026-11-16"]);
  });

  it("nunca borra particiones (el borrado del crudo es del resumen nocturno)", async () => {
    const { admin, days } = fakeAdmin(["2026-01-01"]);
    await ensureMetricPartitions({ admin, horizonDays: 2 }, new FakeClock("2026-11-14T15:00:00Z"));
    expect(days.has("2026-01-01")).toBe(true);
  });

  it("reintenta un lote que falla (p. ej. lock_timeout) con espera creciente y termina", async () => {
    const { admin, days } = fakeAdmin([], 2);
    const sleeps: number[] = [];
    const retries: number[] = [];
    await ensureMetricPartitions(
      {
        admin,
        horizonDays: 2,
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        },
        onRetry: ({ attempt }) => retries.push(attempt),
      },
      new FakeClock("2026-11-14T15:00:00Z"),
    );
    expect(sleeps).toEqual([500, 1000]);
    expect(retries).toEqual([1, 2]);
    expect(days.size).toBe(4);
  });

  it("si agota los intentos propaga el error (el despliegue falla en vez de colgarse)", async () => {
    const { admin, calls } = fakeAdmin([], 99);
    await expect(
      ensureMetricPartitions(
        { admin, horizonDays: 2, attempts: 3, sleep: noSleep },
        new FakeClock("2026-11-14T15:00:00Z"),
      ),
    ).rejects.toThrow("lock_timeout");
    expect(calls()).toBe(3);
  });

  it("un lote que ya se creo no se repite si falla el siguiente (reanuda donde quedo)", async () => {
    const days = new Set<DayKey>();
    let calls = 0;
    const admin: PartitionAdmin = {
      existingDays: () => Promise.resolve([...days]),
      createPartitions: (batch) => {
        calls += 1;
        if (calls === 2) return Promise.reject(new Error("lock_timeout"));
        for (const day of batch) days.add(day);
        return Promise.resolve();
      },
    };
    const clock = new FakeClock("2026-11-14T15:00:00Z");
    await expect(
      ensureMetricPartitions({ admin, horizonDays: 40, attempts: 1, sleep: noSleep }, clock),
    ).rejects.toThrow("lock_timeout");
    expect(days.size).toBe(PARTITION_BATCH_DAYS);
    const resumed = await ensureMetricPartitions({ admin, horizonDays: 40, sleep: noSleep }, clock);
    expect(resumed.existing).toBe(PARTITION_BATCH_DAYS);
    expect(days.size).toBe(42);
  });
});
