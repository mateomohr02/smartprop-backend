import { type ChildProcess, spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const FAKES_ENTRY = fileURLToPath(new URL("../../../infra/fakes/src/server.ts", import.meta.url));
const API_ROOT = fileURLToPath(new URL("..", import.meta.url));

export interface FakesServer {
  /** Origen del servidor, por ejemplo `http://127.0.0.1:41234`. */
  readonly origin: string;
  /** Base de la API Georef falsa (`<origen>/georef/api`). */
  readonly georefBaseUrl: string;
  /** Base de la API de Localidades del IBGE falsa. */
  readonly ibgeBaseUrl: string;
  /** Raiz de la API de Cloudinary falsa (`<origen>/cloudinary`; el cliente agrega `/v1_1/...`). */
  readonly cloudinaryBaseUrl: string;
  /** Modo de carpetas de la cuenta de Cloudinary falsa: `fixed` (por defecto) o `dynamic` (el public_id NO lleva la carpeta). */
  setCloudinaryFolderMode(mode: "fixed" | "dynamic"): Promise<void>;
  /** Subidas, borrados, consultas y rechazos que registro el fake de Cloudinary. */
  inspectCloudinary(): Promise<{
    uploads: { public_id: string; bytes: number; format: string; resource_type: string }[];
    destroyed: { public_id: string; resource_type: string; result: string }[];
    lookups: { public_id: string; resource_type: string; found: boolean }[];
    rejected: { reason: string }[];
  }>;
  /** Falla las proximas `times` respuestas del servicio con `status` (0 = hasta limpiar). */
  injectFault(
    service: "georef" | "ibge" | "cloudinary",
    status: number,
    times?: number,
  ): Promise<void>;
  /** Agrega latencia a cada respuesta del servicio (0 la quita). */
  setLatency(service: "georef" | "ibge" | "cloudinary", ms: number): Promise<void>;
  /** Vacia las fallas y la latencia inyectadas. */
  reset(): Promise<void>;
  /** Pedidos que recibio el servicio (del registro del fake). */
  requests(
    service: "georef" | "ibge" | "cloudinary",
  ): Promise<{ method: string; path: string; status: number }[]>;
  stop(): Promise<void>;
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => {
        resolve(port);
      });
    });
  });
}

/**
 * Levanta el servidor de fakes de `infra/fakes` (el mismo del Compose de pruebas) como proceso hijo en
 * un puerto libre. No usa ningun servicio externo real. Las pruebas lo detienen con `stop()`.
 */
export async function startFakesServer(): Promise<FakesServer> {
  const port = await freePort();
  const origin = `http://127.0.0.1:${String(port)}`;
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", FAKES_ENTRY], {
    cwd: API_ROOT,
    env: { ...process.env, PORT: String(port) },
    stdio: "ignore",
  });
  let exited = false;
  child.once("exit", () => {
    exited = true;
  });

  const stop = async (): Promise<void> => {
    if (exited) return;
    child.kill();
    for (let i = 0; i < 50 && !exited; i += 1) await delay(100);
  };

  const call = async (method: string, path: string, body?: unknown): Promise<Response> =>
    fetch(`${origin}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  // Espera a que responda /health (arranque de tsx incluido).
  for (let attempt = 0; attempt < 150; attempt += 1) {
    if (exited) throw new Error("el servidor de fakes termino antes de arrancar");
    try {
      if ((await call("GET", "/health")).ok) break;
    } catch {
      // todavia no escucha
    }
    if (attempt === 149) {
      await stop();
      throw new Error("el servidor de fakes no respondio a tiempo");
    }
    await delay(100);
  }

  return {
    origin,
    georefBaseUrl: `${origin}/georef/api`,
    ibgeBaseUrl: `${origin}/ibge/api/v1/localidades`,
    cloudinaryBaseUrl: `${origin}/cloudinary`,
    async setCloudinaryFolderMode(mode) {
      await call("POST", "/__control/cloudinary/folder-mode", { mode });
    },
    async inspectCloudinary() {
      const res = await call("GET", "/__inspect/cloudinary");
      return (await res.json()) as Awaited<ReturnType<FakesServer["inspectCloudinary"]>>;
    },
    async injectFault(service, status, times) {
      await call("POST", "/__control/faults", { service, status, ...(times ? { times } : {}) });
    },
    async setLatency(service, ms) {
      await call("POST", "/__control/latency", { service, ms });
    },
    async reset() {
      await call("DELETE", "/__control/faults");
      await call("POST", "/__control/latency", { service: "georef", ms: 0 });
      await call("POST", "/__control/latency", { service: "ibge", ms: 0 });
      await call("POST", "/__control/latency", { service: "cloudinary", ms: 0 });
      await call("POST", "/__control/reset");
    },
    async requests(service) {
      const res = await call("GET", "/__inspect/requests");
      const body = (await res.json()) as {
        requests: { service: string; method: string; path: string; status: number }[];
      };
      return body.requests.filter((r) => r.service === service);
    },
    stop,
  };
}
