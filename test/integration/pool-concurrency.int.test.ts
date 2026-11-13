import type request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";
import { prepareInventoryWorld, type InventoryWorld } from "../../test-utils/inventory-fixtures.js";

/** Pool de la API en estas pruebas. Las rafagas superan 4 veces este tamano. */
const POOL = 3;
const BURST = POOL * 4;

/**
 * M3-08 · Agotamiento del pool por espera circular. Cada request autenticado retiene UNA conexion durante toda su
 * transaccion; si el limitador de escritura pidiera otra al MISMO pool, con >= POOL requests en vuelo todos
 * retendrian una y esperarian otra (hasta el timeout de adquisicion). El limitador usa un pool aparte (como
 * `server.ts`): la rafaga debe terminar entera, sin 500 y sin esperar el timeout. Postgres real con RLS.
 */
describe("pool de conexiones: rafagas de escritura concurrentes mayores al pool (M3-08)", () => {
  let h: AuthHarness;
  let w: InventoryWorld;
  beforeAll(async () => {
    // acquireMs corto: si hubiera espera circular, la prueba falla en segundos y no en 60 s.
    h = await startAuthHarness({ poolMax: POOL, acquireMs: 4_000 });
  }, 240_000);
  beforeEach(async () => {
    await h.reset();
    w = await prepareInventoryWorld(h);
  });
  afterAll(async () => {
    await h?.close();
  });

  it("escrituras con limitador como middleware (inmuebles): todas terminan en 201, sin 5xx", async () => {
    const started = Date.now();
    const results = await Promise.all(
      Array.from({ length: BURST }, () => w.post("ownerA", "/api/v1/properties", w.propertyBody())),
    );
    expect(results.map((res) => res.status)).toEqual(Array<number>(BURST).fill(201));
    // Mucho antes del timeout de adquisicion: nadie espero una conexion retenida por otro request.
    expect(Date.now() - started).toBeLessThan(3_500);
  });

  it("firma de medios (limitador como middleware de la ruta, con recurso por ID): todas 200", async () => {
    const propertyId = await w.createProperty("ownerA");
    const results = await Promise.all(
      Array.from({ length: BURST }, () =>
        w
          .post("ownerA", `/api/v1/properties/${propertyId}/media/sign`, {
            type: "image",
            contentType: "image/jpeg",
            sizeBytes: 5000,
          })
          .then((res) => res.status),
      ),
    );
    expect(results).toEqual(Array<number>(BURST).fill(200));
  });

  it("consumo del limitador DENTRO del handler (invitaciones): todas terminan en 201, sin 5xx", async () => {
    const results = await Promise.all(
      Array.from({ length: BURST }, (_, index) =>
        w
          .post("ownerA", "/api/v1/users", {
            email: `nuevo${index}@example.com`,
            name: `Nuevo ${index}`,
            role: "agent",
          })
          .then((res) => res.status),
      ),
    );
    expect(results).toEqual(Array<number>(BURST).fill(201));
  });

  it("rafaga mixta de varios tenants y usuarios: ninguna falla y el limite sigue cortando (429 con Retry-After)", async () => {
    const mixed = await Promise.all([
      ...Array.from({ length: BURST }, () =>
        w.post("ownerA", "/api/v1/properties", w.propertyBody()),
      ),
      ...Array.from({ length: BURST }, () =>
        w.post("agentB", "/api/v1/properties", w.propertyBody()),
      ),
    ]);
    expect(mixed.every((res) => res.status === 201)).toBe(true);

    // El limite por usuario (120/min por defecto) se sigue aplicando con ventana deslizante: se agota y corta.
    // La rafaga va en olas de BURST requests (4 veces el pool, como el resto del archivo) y NO las 130 de golpe:
    // el limite por usuario se consume DESPUES de autenticar, o sea con una conexion del pool principal, y 130
    // requests a la vez contra un pool de 3 con `acquireMs` de 4 s dependen de la velocidad de la maquina (bajo
    // carga una parte vence por timeout de adquisicion con 500 antes de llegar al limitador y el contador nunca
    // pasa de 120). Con olas, el total sigue siendo 130 > 120 y la prueba no depende del reloj de pared.
    const flood: request.Response[] = [];
    for (let sent = 0; sent < 130; sent += BURST) {
      flood.push(
        ...(await Promise.all(
          Array.from({ length: Math.min(BURST, 130 - sent) }, () =>
            w.post("agentA", "/api/v1/properties", w.propertyBody()),
          ),
        )),
      );
    }
    const limited = flood.filter((res) => res.status === 429);
    const histogram: Record<string, number> = {};
    for (const res of flood)
      histogram[String(res.status)] = (histogram[String(res.status)] ?? 0) + 1;
    // Diagnostico: si hubo 5xx, el motivo guardado en ErrorLog (solo tipo y mensaje, sin datos personales).
    const failures =
      limited.length === 0
        ? (
            await h.migrator.query<{ errorType: string; message: string; n: string }>(
              `SELECT "errorType", left("message", 160) AS message, count(*)::text AS n FROM "ErrorLog" GROUP BY 1, 2`,
            )
          ).rows
        : [];
    expect(
      limited.length,
      `estados de la rafaga: ${JSON.stringify(histogram)}; ErrorLog: ${JSON.stringify(failures)}`,
    ).toBeGreaterThan(0);
    expect(flood.every((res) => res.status === 201 || res.status === 429)).toBe(true);
    for (const res of limited) {
      expect(Number(res.headers["retry-after"])).toBeGreaterThanOrEqual(1);
    }
  });
});

/**
 * Control negativo: demuestra que la prueba de arriba detecta el defecto. Con el limitador compartiendo el pool
 * de las transacciones (como antes del arreglo) la misma rafaga se queda sin conexiones y falla por timeout.
 */
describe("pool de conexiones: control negativo con el limitador en el pool compartido (M3-08)", () => {
  let h: AuthHarness;
  let w: InventoryWorld;
  beforeAll(async () => {
    h = await startAuthHarness({
      poolMax: POOL,
      acquireMs: 1_500,
      sharedRateLimitPool: true,
    });
  }, 240_000);
  beforeEach(async () => {
    await h.reset();
    w = await prepareInventoryWorld(h);
  });
  afterAll(async () => {
    await h?.close();
  });

  it("con el pool compartido, la rafaga mayor al pool deja requests fallando por timeout de adquisicion", async () => {
    const results: request.Response[] = await Promise.all(
      Array.from({ length: BURST }, () => w.post("ownerA", "/api/v1/properties", w.propertyBody())),
    );
    expect(results.some((res) => res.status >= 500)).toBe(true);
  }, 60_000);
});
