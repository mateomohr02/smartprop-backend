import { describe, expect, it } from "vitest";
import type { RateLimitRepository } from "../../db/repositories/rate-limit.repository.js";
import { createRateLimiter, evaluateSliding, type RateLimiter } from "./rate-limiter.js";

/**
 * D21.2 · contador ponderado de dos ventanas. Sin base de datos: un repositorio en memoria con las mismas
 * semanas que el SQL (contador acotado, ventana anterior = fila `windowStart - windowMs`). La prueba contra
 * Postgres real (atomicidad, limpieza) esta en `test/integration/ratelimit.int.test.ts`.
 */
const SALT = "sal-de-prueba-0123456789abcdef";
const W = 15 * 60 * 1000;
const T0 = Date.parse("2026-11-11T12:00:00Z"); // alineado al inicio de una ventana de 15 min

class MemoryRepository implements RateLimitRepository {
  rows = new Map<string, number>();
  private key = (keyHash: string, windowStart: Date): string =>
    `${keyHash}|${windowStart.getTime()}`;

  async incrementAttempts(input: { keyHash: string; windowStart: Date; cap: number }) {
    const key = this.key(input.keyHash, input.windowStart);
    const next = Math.min((this.rows.get(key) ?? 0) + 1, input.cap);
    this.rows.set(key, next);
    return next;
  }

  async incrementWindow(input: {
    keyHash: string;
    windowStart: Date;
    previousWindowStart: Date;
    cap: number;
  }) {
    const previous = this.rows.get(this.key(input.keyHash, input.previousWindowStart)) ?? 0;
    return { current: await this.incrementAttempts(input), previous };
  }

  async deleteByKeyHash(keyHash: string) {
    for (const key of [...this.rows.keys()])
      if (key.startsWith(`${keyHash}|`)) this.rows.delete(key);
  }

  async deleteWindowsBefore() {
    return 0;
  }

  clone(): MemoryRepository {
    const copy = new MemoryRepository();
    copy.rows = new Map(this.rows);
    return copy;
  }
}

function build(repository: MemoryRepository, nowMs: { value: number }): RateLimiter {
  return createRateLimiter({
    sequelize: undefined as never,
    repository,
    salt: SALT,
    clock: { now: () => new Date(nowMs.value) },
  });
}

describe("evaluateSliding (funcion pura)", () => {
  it("peso = actual + anterior x (1 - transcurrido/ventana); se acepta con peso <= limite", () => {
    // Mitad de la ventana, anterior llena: 10 x 0.5 = 5; con 5 propios llega justo a 10.
    expect(
      evaluateSliding({ limit: 10, windowMs: W, elapsedMs: W / 2, current: 5, previous: 10 }),
    ).toMatchObject({
      allowed: true,
      remaining: 0,
    });
    expect(
      evaluateSliding({ limit: 10, windowMs: W, elapsedMs: W / 2, current: 6, previous: 10 }),
    ).toMatchObject({
      allowed: false,
      remaining: 0,
    });
    expect(
      evaluateSliding({ limit: 10, windowMs: W, elapsedMs: W / 2, current: 1, previous: 10 }),
    ).toMatchObject({
      allowed: true,
      remaining: 4,
    });
  });

  it("sin ventana anterior se comporta como la ventana fija", () => {
    for (let current = 1; current <= 11; current += 1) {
      const result = evaluateSliding({
        limit: 10,
        windowMs: W,
        elapsedMs: 1000,
        current,
        previous: 0,
      });
      expect(result.allowed).toBe(current <= 10);
      expect(result.remaining).toBe(Math.max(0, 10 - current));
    }
  });

  it("Retry-After: minimo 1 s y sin tope de una ventana", () => {
    const blocked = evaluateSliding({
      limit: 10,
      windowMs: W,
      elapsedMs: W - 1,
      current: 11,
      previous: 11,
    });
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfter).toBeGreaterThanOrEqual(1);
    expect(blocked.retryAfter).toBe(164); // 1 ms de ventana restante + 163,637 s de ponderacion
    const saturated = evaluateSliding({
      limit: 10,
      windowMs: W,
      elapsedMs: 0,
      current: 11,
      previous: 11,
    });
    expect(saturated.retryAfter).toBe(1064); // 900 s + 163,637 s: supera la ventana y NO se topa
  });
});

describe("limitador de ventana deslizante con reloj falso", () => {
  it("borde de ventana: 2 x limite - 1 ya no es posible", () => {
    const limit = 10;
    return (async () => {
      const clock = { value: T0 + W - 1000 }; // el ultimo segundo de la ventana 0
      const limiter = build(new MemoryRepository(), clock);
      const results = [];
      for (let i = 0; i < limit; i += 1) {
        results.push(await limiter.consume({ scope: "s", value: "k", limit, windowMs: W }));
      }
      expect(results.every((r) => r.allowed)).toBe(true);
      // Con ventana fija, el primer segundo de la siguiente ventana aceptaba otros 10 (20 en 2 s).
      clock.value = T0 + W;
      let extra = 0;
      for (let i = 0; i < limit; i += 1) {
        if ((await limiter.consume({ scope: "s", value: "k", limit, windowMs: W })).allowed)
          extra += 1;
      }
      expect(extra).toBe(0);
    })();
  });

  /**
   * Bate el limitador hasta que rechaza y comprueba que `Retry-After` es EXACTO: con `r` segundos de espera
   * (sin otro trafico) el pedido siguiente entra, y con `r - 1` todavia no.
   */
  async function expectExactRetryAfter(
    limit: number,
    plan: ReadonlyArray<{ atMs: number; count: number }>,
  ): Promise<number> {
    const clock = { value: T0 };
    const repository = new MemoryRepository();
    const limiter = build(repository, clock);
    let blocked: { retryAfter: number; at: number; repo: MemoryRepository } | undefined;
    for (const step of plan) {
      clock.value = T0 + step.atMs;
      for (let i = 0; i < step.count && !blocked; i += 1) {
        const result = await limiter.consume({ scope: "s", value: "k", limit, windowMs: W });
        if (!result.allowed)
          blocked = { retryAfter: result.retryAfter, at: clock.value, repo: repository.clone() };
      }
    }
    expect(blocked, "el plan debe terminar en un rechazo").toBeDefined();
    const { retryAfter, at, repo } = blocked!;
    expect(retryAfter).toBeGreaterThanOrEqual(1);

    // r - 1 segundos: sigue rechazado.
    if (retryAfter > 1) {
      const early = { value: at + (retryAfter - 1) * 1000 };
      const result = await build(repo.clone(), early).consume({
        scope: "s",
        value: "k",
        limit,
        windowMs: W,
      });
      expect(result.allowed, `a ${retryAfter - 1} s todavia no deberia entrar`).toBe(false);
    }
    // r segundos: entra (la espera es exacta, tambien cuando supera una ventana).
    {
      const onTime = { value: at + retryAfter * 1000 };
      const result = await build(repo.clone(), onTime).consume({
        scope: "s",
        value: "k",
        limit,
        windowMs: W,
      });
      expect(result.allowed, `a ${retryAfter} s deberia entrar`).toBe(true);
    }
    return retryAfter;
  }

  it("Retry-After exacto: contador lleno en la ventana anterior (espera dentro de la actual)", async () => {
    // 10 en la ventana 0 y el primer intento de la 1: la anterior pesa entera y se rechaza.
    const r = await expectExactRetryAfter(10, [
      { atMs: 0, count: 10 },
      { atMs: W, count: 1 },
    ]);
    expect(r).toBe(180); // 2 + 10 x (1 - s/W) <= 10  =>  s >= 0.2 x W
  });

  it("Retry-After exacto: contador saturado en la ventana actual (espera a la siguiente)", async () => {
    const r = await expectExactRetryAfter(10, [{ atMs: 5 * 60 * 1000, count: 11 }]);
    expect(r).toBe(764); // 600 s hasta la ventana siguiente + 164 s de ponderacion de los 11 acumulados
  });

  it("Retry-After exacto en una grilla de escenarios (limites y momentos distintos)", async () => {
    for (const limit of [1, 2, 3, 5, 10]) {
      for (const offset of [0, 1, 1000, W / 3, W / 2, W - 1]) {
        for (const next of [0, 1, W / 4, W / 2]) {
          await expectExactRetryAfter(limit, [
            { atMs: offset, count: limit },
            { atMs: W + next, count: limit + 2 },
          ]);
          // Y el caso en que ya la primera ventana rechaza.
          await expectExactRetryAfter(limit, [{ atMs: offset, count: limit + 2 }]);
        }
      }
    }
  });

  it("limite 1: tras el primer intento rechazado, la espera llega a la ventana subsiguiente (2 ventanas)", async () => {
    const r = await expectExactRetryAfter(1, [{ atMs: 0, count: 2 }]);
    expect(r).toBe((2 * W) / 1000); // exacto, sin tope
  });
});
