import type { DayKey } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import type { DailySaltRepository } from "../../db/repositories/daily-salt.repository.js";
import { DbDailySaltProvider, isValidClientIp, visitorDayHash } from "./metrics.visitor.js";

const TENANT = "11111111-1111-4111-8111-111111111111";

/** Repositorio en memoria con la misma semantica que la tabla: una sola sal por dia, la primera que llega. */
function fakeRepo(shared?: Map<DayKey, string>) {
  const rows = shared ?? new Map<DayKey, string>();
  const calls = { getOrCreate: 0, deleteBefore: [] as DayKey[] };
  const repository: DailySaltRepository = {
    getOrCreate: (day, candidate) => {
      calls.getOrCreate += 1;
      if (!rows.has(day)) rows.set(day, candidate);
      return Promise.resolve(rows.get(day)!);
    },
    deleteBefore: (keepFrom) => {
      calls.deleteBefore.push(keepFrom);
      let n = 0;
      for (const day of [...rows.keys()]) {
        if (day < keepFrom) {
          rows.delete(day);
          n += 1;
        }
      }
      return Promise.resolve(n);
    },
  };
  return { repository, rows, calls };
}

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("hash diario del visitante", () => {
  const salt = "a".repeat(64);
  const other = "b".repeat(64);
  const base = { ip: "203.0.113.7", userAgent: "Mozilla/5.0 (X11; Linux)", tenantId: TENANT };

  it("es sha256 en hex, determinista y sin la IP en claro", () => {
    const hash = visitorDayHash({ ...base, salt });
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hash).toBe(visitorDayHash({ ...base, salt }));
    expect(hash).not.toContain("203");
  });

  it("cambia con la sal (el dia), el tenant, la IP y el user-agent", () => {
    const ref = visitorDayHash({ ...base, salt });
    expect(visitorDayHash({ ...base, salt: other })).not.toBe(ref);
    expect(
      visitorDayHash({ ...base, tenantId: "22222222-2222-4222-8222-222222222222", salt }),
    ).not.toBe(ref);
    expect(visitorDayHash({ ...base, ip: "203.0.113.8", salt })).not.toBe(ref);
    expect(visitorDayHash({ ...base, userAgent: "Otro", salt })).not.toBe(ref);
  });

  it("no colisiona por concatenacion (los campos se separan)", () => {
    expect(visitorDayHash({ ip: "1.1.1.1", userAgent: "ab", tenantId: TENANT, salt })).not.toBe(
      visitorDayHash({ ip: "1.1.1.1a", userAgent: "b", tenantId: TENANT, salt }),
    );
  });

  it("valida la IP del visitante (v4 y v6) y rechaza basura", () => {
    expect(isValidClientIp("203.0.113.7")).toBe(true);
    expect(isValidClientIp("2001:db8::1")).toBe(true);
    for (const bad of ["", "no-es-ip", "999.1.1.1", "1.1.1.1, 2.2.2.2", "1.1.1.1\n", undefined]) {
      expect(isValidClientIp(bad), String(bad)).toBe(false);
    }
  });
});

describe("DbDailySaltProvider · sal aleatoria por dia en DailySalt", () => {
  it("la sal es de 32 bytes aleatorios (64 hex) y distinta cada dia", async () => {
    const { repository } = fakeRepo();
    const provider = new DbDailySaltProvider(repository);
    const a = await provider.saltFor("2026-11-14");
    const b = await provider.saltFor("2026-11-15");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(b).toMatch(/^[0-9a-f]{64}$/);
    expect(a).not.toBe(b);
  });

  it("misma sal entre replicas el mismo dia: gana la primera y las demas la leen", async () => {
    const shared = new Map<DayKey, string>();
    const replicaA = new DbDailySaltProvider(fakeRepo(shared).repository);
    const replicaB = new DbDailySaltProvider(fakeRepo(shared).repository);
    const [a, b] = await Promise.all([
      replicaA.saltFor("2026-11-14"),
      replicaB.saltFor("2026-11-14"),
    ]);
    expect(a).toBe(b);
    expect(shared.size).toBe(1);
  });

  it("cachea en memoria: un dia ya leido no vuelve a la base (ni con pedidos simultaneos)", async () => {
    const { repository, calls } = fakeRepo();
    const provider = new DbDailySaltProvider(repository);
    await Promise.all([provider.saltFor("2026-11-14"), provider.saltFor("2026-11-14")]);
    await provider.saltFor("2026-11-14");
    expect(calls.getOrCreate).toBe(1);
  });

  it("al estrenar un dia nuevo borra las sales de antes de ayer (queda hoy y ayer) y las saca del cache", async () => {
    const { repository, rows, calls } = fakeRepo();
    const provider = new DbDailySaltProvider(repository);
    const old = await provider.saltFor("2026-11-12");
    await provider.saltFor("2026-11-13");
    await flush();
    await provider.saltFor("2026-11-14");
    await flush();
    expect(calls.deleteBefore.at(-1)).toBe("2026-11-13");
    expect([...rows.keys()].sort()).toEqual(["2026-11-13", "2026-11-14"]);
    // La sal del dia borrado no se recupera: pedirla de nuevo genera OTRA (la anterior ya no existe en ningun lado).
    const again = await provider.saltFor("2026-11-12");
    expect(again).not.toBe(old);
  });

  it("un dia anterior al mas nuevo conocido no dispara limpieza", async () => {
    const { repository, calls } = fakeRepo();
    const provider = new DbDailySaltProvider(repository);
    await provider.saltFor("2026-11-14");
    await flush();
    const before = calls.deleteBefore.length;
    await provider.saltFor("2026-11-13");
    await flush();
    expect(calls.deleteBefore.length).toBe(before);
  });

  it("un fallo de la base no se cachea (el proximo pedido reintenta) y un fallo de la limpieza no frena la ingesta", async () => {
    let fail = true;
    const repository: DailySaltRepository = {
      getOrCreate: (_day, candidate) =>
        fail ? Promise.reject(new Error("db caida")) : Promise.resolve(candidate),
      deleteBefore: () => Promise.reject(new Error("sin permiso")),
    };
    const provider = new DbDailySaltProvider(repository);
    await expect(provider.saltFor("2026-11-14")).rejects.toThrow("db caida");
    fail = false;
    await expect(provider.saltFor("2026-11-14")).resolves.toMatch(/^[0-9a-f]{64}$/);
    await flush(); // la limpieza fallida no produce un rechazo sin manejar
  });
});
