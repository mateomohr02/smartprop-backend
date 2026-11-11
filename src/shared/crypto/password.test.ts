import { afterEach, describe, expect, it } from "vitest";
import {
  configurePasswordHashing,
  DEFAULT_PASSWORD_HASH_CONCURRENCY,
  exceedsPasswordBytes,
  getDummyPasswordHash,
  getPasswordHashingStats,
  hashPassword,
  PASSWORD_MAX_BYTES,
  PasswordTooLongError,
  verifyPassword,
  warmUpPasswordHashing,
} from "./password.js";
import { Semaphore } from "./semaphore.js";

/** Costo bajo SOLO en pruebas. */
const COST = 4;

afterEach(() => configurePasswordHashing({ maxConcurrency: DEFAULT_PASSWORD_HASH_CONCURRENCY }));

describe("contrasenas de hasta 72 bytes UTF-8 (B1)", () => {
  it("cuenta BYTES, no caracteres: 72 bytes pasan y 73 no, con ASCII y con multibyte", () => {
    expect(exceedsPasswordBytes("a".repeat(72))).toBe(false);
    expect(exceedsPasswordBytes("a".repeat(73))).toBe(true);
    // 'ñ' = 2 bytes: 36 caracteres son 72 bytes; 37 caracteres ya son 74.
    expect(exceedsPasswordBytes("ñ".repeat(36))).toBe(false);
    expect(exceedsPasswordBytes("ñ".repeat(37))).toBe(true);
    // Un emoji = 4 bytes: 18 emojis son 72 bytes; 19 son 76 (aunque sean pocos caracteres).
    expect(exceedsPasswordBytes("😀".repeat(18))).toBe(false);
    expect(exceedsPasswordBytes("😀".repeat(19))).toBe(true);
    // Mezcla: 70 ASCII + 'ñ' = 72; 71 ASCII + 'ñ' = 73.
    expect(exceedsPasswordBytes(`${"a".repeat(70)}ñ`)).toBe(false);
    expect(exceedsPasswordBytes(`${"a".repeat(71)}ñ`)).toBe(true);
    expect(PASSWORD_MAX_BYTES).toBe(72);
  });

  it("hashPassword rechaza lo que excede en vez de truncarlo en silencio", async () => {
    await expect(hashPassword("😀".repeat(19), COST)).rejects.toBeInstanceOf(PasswordTooLongError);
    await expect(hashPassword("a".repeat(73), COST)).rejects.toBeInstanceOf(PasswordTooLongError);
  });

  it("un hash de 72 bytes multibyte verifica; sin truncar: cambiar el ultimo caracter lo invalida", async () => {
    const password = "ñ".repeat(36);
    const hash = await hashPassword(password, COST);
    expect(await verifyPassword(password, hash)).toBe(true);
    expect(await verifyPassword(`${"ñ".repeat(35)}n`, hash)).toBe(false);
  });

  it("verifyPassword da false (sin lanzar) para mas de 72 bytes, aunque coincida el prefijo", async () => {
    const hash = await hashPassword("a".repeat(72), COST);
    expect(await verifyPassword("a".repeat(72), hash)).toBe(true);
    expect(await verifyPassword(`${"a".repeat(72)}b`, hash)).toBe(false);
  });
});

describe("hashes bcrypt acotados por un semaforo (M4)", () => {
  it("el semaforo nunca supera el limite y deja pasar a todos en orden", async () => {
    const semaphore = new Semaphore(2);
    const order: number[] = [];
    let running = 0;
    let peak = 0;
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        semaphore.run(async () => {
          running += 1;
          peak = Math.max(peak, running);
          await new Promise((resolve) => setTimeout(resolve, 5));
          order.push(index);
          running -= 1;
        }),
      ),
    );
    expect(peak).toBe(2);
    expect(order).toHaveLength(8);
    expect(semaphore.stats).toMatchObject({ active: 0, queued: 0, peak: 2, limit: 2 });
  });

  it("libera el cupo aunque la tarea falle", async () => {
    const semaphore = new Semaphore(1);
    await expect(semaphore.run(() => Promise.reject(new Error("boom")))).rejects.toThrow("boom");
    await expect(semaphore.run(() => Promise.resolve(7))).resolves.toBe(7);
    expect(semaphore.stats.active).toBe(0);
  });

  it("rechaza limites invalidos", () => {
    expect(() => new Semaphore(0)).toThrow();
    expect(() => new Semaphore(1.5)).toThrow();
  });

  it("hashPassword y verifyPassword pasan por el semaforo configurado: nunca mas de N a la vez", async () => {
    configurePasswordHashing({ maxConcurrency: 2 });
    const hash = await hashPassword("clave-de-prueba-1", COST);
    await Promise.all([
      ...Array.from({ length: 6 }, (_, i) => hashPassword(`clave-de-prueba-${i}`, COST)),
      ...Array.from({ length: 6 }, () => verifyPassword("clave-de-prueba-1", hash)),
    ]);
    const stats = getPasswordHashingStats();
    expect(stats.limit).toBe(2);
    expect(stats.peak).toBe(2);
    expect(stats.active).toBe(0);
    expect(stats.queued).toBe(0);
  });

  it("warmUpPasswordHashing deja calculado el hash ficticio (el primer login inexistente no lo paga)", async () => {
    await warmUpPasswordHashing(COST);
    const first = await getDummyPasswordHash(COST);
    expect(await getDummyPasswordHash(COST)).toBe(first);
    expect(first).toMatch(/^\$2[aby]\$04\$/);
  });
});
