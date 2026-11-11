import { afterEach, describe, expect, it, vi } from "vitest";
import { FakeClock } from "../shared/clock/index.js";
import { InMemoryAdvisoryLocker, lockKeyFor } from "./advisory-lock.js";
import { runCron } from "./cron.js";
import { createScheduler, cronTask } from "./scheduler.js";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("lockKeyFor", () => {
  it("es estable, entero de 32 bits y distinto por nombre", () => {
    expect(lockKeyFor("cron:a")).toBe(lockKeyFor("cron:a"));
    expect(lockKeyFor("cron:a")).not.toBe(lockKeyFor("cron:b"));
    expect(Number.isInteger(lockKeyFor("cron:a"))).toBe(true);
    expect(Math.abs(lockKeyFor("cron:a"))).toBeLessThanOrEqual(2 ** 31);
  });
});

describe("runCron (candado en memoria)", () => {
  it("dos instancias simultaneas: solo una ejecuta la tarea", async () => {
    const held = new Set<string>();
    const one = new InMemoryAdvisoryLocker(held);
    const two = new InMemoryAdvisoryLocker(held);
    const clock = new FakeClock();
    const gate = deferred();
    let runs = 0;
    const task = async () => {
      runs += 1;
      await gate.promise;
    };

    const first = runCron("daily-summary", clock, task, { locker: one });
    const second = await runCron("daily-summary", clock, task, { locker: two });
    expect(second).toEqual({ ran: false, reason: "locked" });
    gate.resolve();
    expect(await first).toEqual({ ran: true });
    expect(runs).toBe(1);

    // Liberado: ahora otra instancia puede correrlo.
    expect(await runCron("daily-summary", clock, async () => undefined, { locker: two })).toEqual({
      ran: true,
    });
  });

  it("nombres distintos no se bloquean entre si", async () => {
    const held = new Set<string>();
    const locker = new InMemoryAdvisoryLocker(held);
    const gate = deferred();
    const clock = new FakeClock();
    const long = runCron("a", clock, () => gate.promise, { locker });
    expect(await runCron("b", clock, async () => undefined, { locker })).toEqual({ ran: true });
    gate.resolve();
    await long;
  });

  it("suelta el candado aunque la tarea falle y propaga el error", async () => {
    const locker = new InMemoryAdvisoryLocker();
    const clock = new FakeClock();
    await expect(
      runCron("boom", clock, () => Promise.reject(new Error("fallo")), { locker }),
    ).rejects.toThrow("fallo");
    expect(await runCron("boom", clock, async () => undefined, { locker })).toEqual({ ran: true });
  });

  it("la tarea recibe el reloj inyectado", async () => {
    const clock = new FakeClock("2026-05-01T00:00:00.000Z");
    let seen: string | undefined;
    await runCron(
      "t",
      clock,
      async (c) => {
        seen = c.now().toISOString();
      },
      { locker: new InMemoryAdvisoryLocker() },
    );
    expect(seen).toBe("2026-05-01T00:00:00.000Z");
  });
});

describe("createScheduler", () => {
  afterEach(() => vi.useRealTimers());

  it("ejecuta al iniciar y luego cada everyMs, sin solaparse", async () => {
    vi.useFakeTimers();
    const gate = deferred();
    let running = 0;
    let maxRunning = 0;
    let runs = 0;
    const scheduler = createScheduler([
      {
        name: "t",
        everyMs: 1_000,
        async run() {
          runs += 1;
          running += 1;
          maxRunning = Math.max(maxRunning, running);
          if (runs === 1) await gate.promise;
          running -= 1;
        },
      },
    ]);
    scheduler.start();
    expect(runs).toBe(1);
    await vi.advanceTimersByTimeAsync(5_000); // la primera sigue en curso: no se programa otra
    expect(runs).toBe(1);
    gate.resolve();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs).toBe(2);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs).toBe(3);
    expect(maxRunning).toBe(1);
    await scheduler.stop();
  });

  it("un error no corta el bucle y se registra sin datos sensibles", async () => {
    vi.useFakeTimers();
    const errors: Record<string, unknown>[] = [];
    let runs = 0;
    const scheduler = createScheduler(
      [
        {
          name: "t",
          everyMs: 100,
          async run() {
            runs += 1;
            throw new Error("fallo con ana@example.com");
          },
        },
      ],
      { info() {}, warn() {}, error: (obj) => void errors.push(obj) },
    );
    scheduler.start();
    await vi.advanceTimersByTimeAsync(250);
    expect(runs).toBe(3);
    expect(JSON.stringify(errors)).not.toContain("ana@example.com");
    await scheduler.stop();
  });

  it("stop espera la ejecucion en curso y no programa mas", async () => {
    vi.useFakeTimers();
    const gate = deferred();
    let finished = false;
    let runs = 0;
    const scheduler = createScheduler([
      {
        name: "t",
        everyMs: 100,
        async run() {
          runs += 1;
          await gate.promise;
          finished = true;
        },
      },
    ]);
    scheduler.start();
    const stopping = scheduler.stop();
    let stopped = false;
    void stopping.then(() => {
      stopped = true;
    });
    await vi.advanceTimersByTimeAsync(500);
    expect(stopped).toBe(false); // espera a la tarea en curso
    gate.resolve();
    await stopping;
    expect(finished).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(runs).toBe(1);
  });

  it("cronTask corre bajo candado: con otra instancia que lo tiene, no ejecuta", async () => {
    const held = new Set<string>();
    const other = new InMemoryAdvisoryLocker(held);
    const mine = new InMemoryAdvisoryLocker(held);
    await other.tryAcquire("cron:nightly");
    let runs = 0;
    const task = cronTask(
      "nightly",
      1_000,
      new FakeClock(),
      async () => {
        runs += 1;
      },
      { locker: mine },
    );
    expect(task.name).toBe("cron:nightly");
    await task.run();
    expect(runs).toBe(0);
  });
});
