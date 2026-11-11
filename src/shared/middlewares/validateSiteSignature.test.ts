import { randomBytes } from "node:crypto";
import { ApiErrorResponseSchema } from "@smartprop/shared";
import express from "express";
import type { Sequelize } from "sequelize";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../clock/index.js";
import { createAesGcmCipher } from "../crypto/index.js";
import { captureRawBody } from "../http/raw-body.js";
import { createErrorHandler, notFoundHandler } from "./errorHandler.js";
import {
  NonceCache,
  SITE_HEADERS,
  signSiteRequest,
  validateSiteSignature,
} from "./validateSiteSignature.js";
import { validateTenant } from "./validateTenant.js";

const TENANT_A = "11111111-1111-4111-8111-111111111111";
const TENANT_B = "22222222-2222-4222-8222-222222222222";
const KEY_A = "site-key-a-0123456789abcdef";
const KEY_B = "site-key-b-0123456789abcdef";
const TOLERANCE = 60;

const cipher = createAesGcmCipher([randomBytes(32).toString("base64")]);

interface Row {
  siteApiKeyEnc: string | null;
  status: string;
}

function setup(rows: Record<string, Row>) {
  const clock = new FakeClock("2026-11-11T12:00:00Z");
  const lookups: string[] = [];
  const app = express();
  app.use(express.json({ verify: captureRawBody }));
  app.all(
    "/api/v1/public/echo",
    validateSiteSignature({
      sequelize: {} as Sequelize,
      cipher,
      clock,
      toleranceSeconds: TOLERANCE,
      lookups: {
        siteKey: (tenantId) => {
          lookups.push(tenantId);
          return Promise.resolve(rows[tenantId] ?? null);
        },
      },
    }),
    validateTenant(),
    (_req, res) => {
      res.json({ status: "success", data: { tenantId: res.locals.site?.tenantId } });
    },
  );
  app.use(notFoundHandler);
  app.use(createErrorHandler({ nodeEnv: "test" }));
  return { app, clock, lookups };
}

const enc = (tenantId: string, key: string): string => cipher.encrypt(key, tenantId);
const rowsOk = (): Record<string, Row> => ({
  [TENANT_A]: { siteApiKeyEnc: enc(TENANT_A, KEY_A), status: "active" },
  [TENANT_B]: { siteApiKeyEnc: enc(TENANT_B, KEY_B), status: "active" },
});

interface SendOptions {
  key?: string;
  declared?: string;
  method?: "get" | "post";
  url?: string;
  body?: object;
  timestamp?: number;
  nonce?: string;
  /** Altera la firma o un header despues de firmar. */
  tamper?: (headers: Record<string, string>) => void;
}

function send(ctx: ReturnType<typeof setup>, options: SendOptions = {}) {
  const {
    key = KEY_A,
    declared = TENANT_A,
    method = "get",
    url = "/api/v1/public/echo?page=2",
    body,
  } = options;
  const timestamp = options.timestamp ?? Math.floor(ctx.clock.now().getTime() / 1000);
  const nonce = options.nonce ?? randomBytes(16).toString("hex");
  const rawBody = body === undefined ? "" : JSON.stringify(body);
  const headers: Record<string, string> = {
    [SITE_HEADERS.tenantId]: declared,
    [SITE_HEADERS.timestamp]: String(timestamp),
    [SITE_HEADERS.nonce]: nonce,
    [SITE_HEADERS.signature]: signSiteRequest(key, {
      method,
      url,
      timestamp,
      nonce,
      tenantId: declared,
      body: rawBody,
    }),
  };
  options.tamper?.(headers);
  let req = request(ctx.app)[method](url);
  for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
  return body === undefined ? req : req.set("Content-Type", "application/json").send(rawBody);
}

describe("validateSiteSignature · HMAC por tenant + timestamp + nonce", () => {
  it("firma valida: 200 y el tenant sale de la firma", async () => {
    const res = await send(setup(rowsOk()));
    expect(res.status).toBe(200);
    expect(res.body.data.tenantId).toBe(TENANT_A);
  });

  it("acepta POST con cuerpo y mayusculas en el tenant declarado", async () => {
    const res = await send(setup(rowsOk()), {
      method: "post",
      body: { name: "Ana" },
      declared: TENANT_A.toUpperCase(),
    });
    expect(res.status).toBe(200);
    expect(res.body.data.tenantId).toBe(TENANT_A);
  });

  it("SEC-02: firma con la clave de A declarando el tenant de B -> 401", async () => {
    const res = await send(setup(rowsOk()), { key: KEY_A, declared: TENANT_B });
    expect(res.status).toBe(401);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code: "UNAUTHORIZED" });
  });

  it("todos los fallos de autenticacion responden exactamente igual", async () => {
    const ctx = setup(rowsOk());
    const cases = [
      await send(ctx, { key: ["otra", "clave", "0123456789abcdef"].join("-") }), // firma incorrecta
      await send(ctx, { declared: "33333333-3333-4333-8333-333333333333", key: KEY_A }), // tenant inexistente
      await send(ctx, { tamper: (h) => void delete h[SITE_HEADERS.signature] }),
      await send(ctx, { timestamp: 1 }), // vencida
    ];
    for (const res of cases) {
      expect(res.status).toBe(401);
      expect(res.body).toEqual(cases[0]!.body);
    }
  });

  it("firma vencida y firma del futuro (ventana +-tolerancia)", async () => {
    const ctx = setup(rowsOk());
    const now = Math.floor(ctx.clock.now().getTime() / 1000);
    expect((await send(ctx, { timestamp: now - TOLERANCE })).status).toBe(200);
    expect((await send(ctx, { timestamp: now - TOLERANCE - 1 })).status).toBe(401);
    expect((await send(ctx, { timestamp: now + TOLERANCE })).status).toBe(200);
    expect((await send(ctx, { timestamp: now + TOLERANCE + 1 })).status).toBe(401);
  });

  it("anti-repeticion: el mismo nonce no se acepta dos veces; uno nuevo si", async () => {
    const ctx = setup(rowsOk());
    const nonce = "n".repeat(20);
    expect((await send(ctx, { nonce })).status).toBe(200);
    expect((await send(ctx, { nonce })).status).toBe(401);
    expect((await send(ctx, { nonce: "m".repeat(20) })).status).toBe(200);
  });

  it("el nonce se recuerda por tenant y se olvida pasada la ventana", async () => {
    const ctx = setup(rowsOk());
    const nonce = "n".repeat(20);
    expect((await send(ctx, { nonce })).status).toBe(200);
    expect((await send(ctx, { nonce, key: KEY_B, declared: TENANT_B })).status).toBe(200);
    ctx.clock.advance(TOLERANCE * 2 * 1000 + 1);
    // Ya vencio el timestamp original, asi que se firma de nuevo con la hora actual y el mismo nonce.
    expect((await send(ctx, { nonce })).status).toBe(200);
  });

  it("un request con firma invalida no consume el nonce", async () => {
    const ctx = setup(rowsOk());
    const nonce = "z".repeat(20);
    expect(
      (await send(ctx, { nonce, key: ["otra", "clave", "0123456789abcdef"].join("-") })).status,
    ).toBe(401);
    expect((await send(ctx, { nonce })).status).toBe(200);
  });

  it("la firma cubre metodo, ruta con query y cuerpo", async () => {
    const ctx = setup(rowsOk());
    const post = await send(ctx, { method: "post", body: { a: 1 } });
    expect(post.status).toBe(200);

    // Cuerpo distinto al firmado.
    const timestamp = Math.floor(ctx.clock.now().getTime() / 1000);
    const sig = signSiteRequest(KEY_A, {
      method: "POST",
      url: "/api/v1/public/echo?page=2",
      timestamp,
      nonce: "q".repeat(20),
      tenantId: TENANT_A,
      body: JSON.stringify({ a: 1 }),
    });
    const tamperedBody = await request(ctx.app)
      .post("/api/v1/public/echo?page=2")
      .set(SITE_HEADERS.tenantId, TENANT_A)
      .set(SITE_HEADERS.timestamp, String(timestamp))
      .set(SITE_HEADERS.nonce, "q".repeat(20))
      .set(SITE_HEADERS.signature, sig)
      .send({ a: 2 });
    expect(tamperedBody.status).toBe(401);

    // Query distinta a la firmada.
    const tamperedQuery = await request(ctx.app)
      .get("/api/v1/public/echo?page=3")
      .set(SITE_HEADERS.tenantId, TENANT_A)
      .set(SITE_HEADERS.timestamp, String(timestamp))
      .set(SITE_HEADERS.nonce, "q".repeat(20))
      .set(SITE_HEADERS.signature, sig);
    expect(tamperedQuery.status).toBe(401);
  });

  it("headers malformados: 401 sin consultar la base", async () => {
    const ctx = setup(rowsOk());
    const bad: Array<(h: Record<string, string>) => void> = [
      (h) => void delete h[SITE_HEADERS.tenantId],
      (h) => void (h[SITE_HEADERS.tenantId] = "no-uuid"),
      (h) => void (h[SITE_HEADERS.tenantId] = `${TENANT_A},${TENANT_B}`),
      (h) => void (h[SITE_HEADERS.timestamp] = "ayer"),
      (h) => void (h[SITE_HEADERS.nonce] = "corto"),
      (h) => void (h[SITE_HEADERS.signature] = "abc"),
      (h) => void (h[SITE_HEADERS.signature] = "z".repeat(64)),
    ];
    for (const tamper of bad) expect((await send(ctx, { tamper })).status).toBe(401);
    expect(ctx.lookups).toEqual([]);
  });

  it("X-Tenant-Id y el body no cuentan: manda el tenant firmado", async () => {
    const ctx = setup(rowsOk());
    const res = await send(ctx, {
      method: "post",
      body: { tenantId: TENANT_B },
      tamper: (h) => (h["x-tenant-id"] = TENANT_B),
    });
    expect(res.status).toBe(200);
    expect(res.body.data.tenantId).toBe(TENANT_A);
    expect(ctx.lookups).toEqual([TENANT_A]);
  });

  it("clave sin cargar (siteApiKeyEnc nulo) -> 401", async () => {
    const rows = rowsOk();
    rows[TENANT_A] = { siteApiKeyEnc: null, status: "provisioning" };
    expect((await send(setup(rows))).status).toBe(401);
  });

  it("valor cifrado para otro tenant (AAD distinto) -> 500 generico, sin detalles", async () => {
    const rows = rowsOk();
    rows[TENANT_A] = { siteApiKeyEnc: enc(TENANT_B, KEY_B), status: "active" };
    const res = await send(setup(rows), { key: KEY_B });
    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain(KEY_B);
    expect(ApiErrorResponseSchema.parse(res.body).status).toBe("error");
  });

  it.each(["site_suspended", "canceled", "purged"])(
    "firma valida con el tenant en %s -> 503",
    async (status) => {
      const rows = rowsOk();
      rows[TENANT_A] = { siteApiKeyEnc: enc(TENANT_A, KEY_A), status };
      const res = await send(setup(rows));
      expect(res.status).toBe(503);
      expect(res.headers["retry-after"]).toBeDefined();
    },
  );

  it("firma invalida con el tenant suspendido sigue siendo 401 (no revela el estado)", async () => {
    const rows = rowsOk();
    rows[TENANT_A] = { siteApiKeyEnc: enc(TENANT_A, KEY_A), status: "canceled" };
    expect(
      (await send(setup(rows), { key: ["otra", "clave", "0123456789abcdef"].join("-") })).status,
    ).toBe(401);
  });
});

describe("NonceCache", () => {
  it("rechaza repetidos dentro del ttl, acepta despues y esta acotado", () => {
    const clock = new FakeClock();
    const cache = new NonceCache(clock, 1_000);
    expect(cache.claim("a")).toBe(true);
    expect(cache.claim("a")).toBe(false);
    clock.advance(1_000);
    expect(cache.claim("a")).toBe(true);
  });
});
