import type { Sequelize } from "sequelize";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../../shared/clock/index.js";
import { createRejectionRecorder } from "./metrics.rejections.js";

const TENANT = "11111111-1111-4111-8111-111111111111";

/**
 * Sequelize falso cuya transaccion siempre falla: la descarga cae en el camino de reintento. Con `hold`, cada intento queda
 * pendiente hasta que la prueba lo rechaza (simula una descarga en vuelo).
 */
function failingSequelize() {
  const state = { attempts: 0, hold: false, rejects: [] as Array<() => void> };
  const sequelize = {
    transaction: () => {
      state.attempts += 1;
      return new Promise((_resolve, reject) => {
        const fail = () => reject(new Error("db caida"));
        if (state.hold) state.rejects.push(fail);
        else fail();
      });
    },
  } as unknown as Sequelize;
  return { sequelize, state };
}

const recorderOf = (sequelize: Sequelize) =>
  createRejectionRecorder({ sequelize, clock: new FakeClock(), flushIntervalMs: 3_600_000 });

describe("acumulador de rechazos del formulario (M6-03)", () => {
  it("un conteo que sigue fallando se abandona tras 5 descargas (no se reintenta para siempre)", async () => {
    const { sequelize, state } = failingSequelize();
    const recorder = recorderOf(sequelize);
    recorder.record(TENANT, "lead_honeypot");
    for (let i = 0; i < 8; i += 1) await recorder.flush();
    recorder.stop();
    expect(state.attempts).toBe(5);
  });

  it("un conteo de la misma clave que entra durante una descarga fallida no reinicia los fallos (el tope sigue en 5 intentos)", async () => {
    const { sequelize, state } = failingSequelize();
    const recorder = recorderOf(sequelize);
    recorder.record(TENANT, "lead_honeypot");
    await recorder.flush(); // fallo 1
    state.hold = true;
    const inFlight = recorder.flush(); // toma el buffer (fallos = 1)
    await new Promise((resolve) => setImmediate(resolve));
    recorder.record(TENANT, "lead_honeypot"); // entra durante la descarga: entrada nueva
    state.hold = false;
    state.rejects.forEach((fail) => fail());
    await inFlight;
    for (let i = 0; i < 8; i += 1) await recorder.flush();
    recorder.stop();
    expect(state.attempts).toBe(5);
  });

  it("`stop()` detiene el temporizador pero `flush()` sigue funcionando (apagado ordenado)", async () => {
    const { sequelize, state } = failingSequelize();
    const recorder = recorderOf(sequelize);
    recorder.record(TENANT, "lead_turnstile");
    recorder.stop();
    await recorder.flush();
    expect(state.attempts).toBe(1);
  });
});
