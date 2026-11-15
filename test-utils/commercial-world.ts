import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import type { CommercialConfig } from "../src/modules/commercial/commercial.config.js";
import {
  FAKE_TURNSTILE_TOKENS,
  FakeTurnstileVerifier,
} from "../src/integrations/turnstile/index.js";
import { CLIENT_IP_HEADERS, signClientIp } from "../src/shared/http/client-ip.js";
import { startAuthHarness, type AuthHarness } from "./auth-harness.js";
import { ensureSessions } from "./sessions.js";

/** Clave del servidor del sitio comercial (`SMARTPROP_SERVER_SECRET`) de las pruebas. */
export const COMMERCIAL_SERVER_SECRET = ["commercial", "server", "key", "0123456789abcdef"].join(
  "-",
);
export const COMMERCIAL_PATH = "/api/v1/public/commercial-inquiries";

export interface InquirySeed {
  id?: string;
  name?: string | null;
  email?: string | null;
  phone?: string | null;
  message?: string | null;
  createdAt?: string;
  readAt?: string | null;
  archivedAt?: string | null;
  anonymizedAt?: string | null;
}

export interface CommercialWorld {
  readonly h: AuthHarness;
  readonly app: Express;
  readonly turnstile: FakeTurnstileVerifier;
  q<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  /** Cuerpo valido del formulario (token de Turnstile valido). */
  body(overrides?: Record<string, unknown>): Record<string, unknown>;
  /** Headers de la IP del visitante firmada por el servidor de SmartProp. */
  ipHeaders(ip?: string, options?: { secret?: string; timestamp?: number }): Record<string, string>;
  /** `POST /public/commercial-inquiries` con la IP firmada (por defecto `203.0.113.7`). */
  submit(
    body?: Record<string, unknown> | string,
    options?: { ip?: string | null; headers?: Record<string, string> },
  ): request.Test;
  /** Siembra una consulta como `system` (el unico rol que inserta, trigger de la base). */
  seed(input?: InquirySeed): Promise<string>;
  adminToken(): string;
  admin: {
    get(url: string): request.Test;
    post(url: string, body?: object): request.Test;
  };
  reset(): Promise<void>;
  close(): Promise<void>;
}

export async function startCommercialWorld(
  options: { config?: Partial<CommercialConfig> } = {},
): Promise<CommercialWorld> {
  const h = await startAuthHarness();
  const turnstile = new FakeTurnstileVerifier();
  const { app } = h.build({}, undefined, {
    smartpropServerSecrets: [COMMERCIAL_SERVER_SECRET],
    // Por defecto limites holgados (una prueba manda muchos pedidos desde la misma IP); las del limite piden los suyos.
    commercial: { turnstile, config: { ipPerHour: 1000, emailPerHour: 1000, ...options.config } },
  });
  let sessions = new Map<string, string>();

  const q = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> => (await h.migrator.query(sql, params)).rows as T[];

  const clean = async (): Promise<void> => {
    await h.migrator.query(`DELETE FROM "CommercialInquiry"`);
    sessions = await ensureSessions(h.migrator);
  };
  await clean();

  const ipHeaders: CommercialWorld["ipHeaders"] = (ip = "203.0.113.7", opts = {}) => {
    const timestamp = opts.timestamp ?? Math.floor(h.clock.now().getTime() / 1000);
    return {
      [CLIENT_IP_HEADERS.ip]: ip,
      [CLIENT_IP_HEADERS.ts]: String(timestamp),
      [CLIENT_IP_HEADERS.sig]: signClientIp(opts.secret ?? COMMERCIAL_SERVER_SECRET, ip, timestamp),
    };
  };

  const adminToken = (): string => {
    const userId = h.seed.superadminId;
    return h.jwt.sign({
      sub: userId,
      sid: sessions.get(userId)!,
      tid: null,
      role: "superadmin",
      mfa: true,
    });
  };

  const world: CommercialWorld = {
    h,
    app,
    turnstile,
    q,
    body: (overrides = {}) => ({
      name: "Lucía Fernández",
      email: "lucia@example.com",
      phone: "+54 9 343 400 0001",
      message: "Hola, quiero conocer los planes para mi inmobiliaria.",
      consent: true,
      consentTextVersion: 1,
      turnstileToken: FAKE_TURNSTILE_TOKENS.valid,
      ...overrides,
    }),
    ipHeaders,
    submit(body, opts = {}) {
      let req = request(app).post(COMMERCIAL_PATH);
      const headers = opts.headers ?? (opts.ip === null ? {} : ipHeaders(opts.ip));
      for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
      if (typeof body === "string") return req.set("Content-Type", "application/json").send(body);
      return req.send(body ?? world.body());
    },
    async seed(input = {}) {
      const id = input.id ?? randomUUID();
      const anonymized = input.anonymizedAt !== undefined && input.anonymizedAt !== null;
      await h.migrator.query("BEGIN");
      try {
        await h.migrator.query(`SELECT set_config('app.role', 'system', true)`);
        await h.migrator.query(
          `INSERT INTO "CommercialInquiry" ("id","name","email","phone","message","consentTextVersion","createdAt","updatedAt")
           VALUES ($1,$2,$3,$4,$5,1,$6,$6)`,
          [
            id,
            input.name ?? "Persona de prueba",
            input.email ?? `persona-${id.slice(0, 6)}@example.com`,
            input.phone ?? null,
            input.message ?? "Mensaje de prueba de la consulta.",
            input.createdAt ?? h.clock.now().toISOString(),
          ],
        );
        await h.migrator.query("COMMIT");
      } catch (error) {
        await h.migrator.query("ROLLBACK");
        throw error;
      }
      // Estado y anonimizacion se fijan con el rol de cada actor (el trigger separa quien cambia que).
      if (input.readAt || input.archivedAt) {
        await h.migrator.query("BEGIN");
        await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
        await h.migrator.query(
          `UPDATE "CommercialInquiry" SET "readAt" = $2, "archivedAt" = $3 WHERE "id" = $1`,
          [id, input.readAt ?? input.archivedAt, input.archivedAt ?? null],
        );
        await h.migrator.query("COMMIT");
      }
      if (anonymized) {
        await h.migrator.query("BEGIN");
        await h.migrator.query(`SELECT set_config('app.role', 'system', true)`);
        await h.migrator.query(
          `UPDATE "CommercialInquiry" SET "name" = NULL, "email" = NULL, "phone" = NULL, "message" = NULL, "anonymizedAt" = $2 WHERE "id" = $1`,
          [id, input.anonymizedAt],
        );
        await h.migrator.query("COMMIT");
      }
      return id;
    },
    adminToken,
    admin: {
      get: (url) => request(app).get(url).set("Authorization", `Bearer ${adminToken()}`),
      post: (url, body = {}) =>
        request(app).post(url).set("Authorization", `Bearer ${adminToken()}`).send(body),
    },
    async reset() {
      await h.reset();
      turnstile.reset();
      await clean();
    },
    close: () => h.close(),
  };
  return world;
}
