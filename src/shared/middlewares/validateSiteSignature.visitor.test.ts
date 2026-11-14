import { randomBytes } from "node:crypto";
import express from "express";
import type { Sequelize } from "sequelize";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../clock/index.js";
import { createAesGcmCipher } from "../crypto/index.js";
import { captureRawBody } from "../http/raw-body.js";
import { createErrorHandler, notFoundHandler } from "./errorHandler.js";
import { canonicalSiteString } from "./validateSiteSignature.protocol.js";
import { SITE_HEADERS, signSiteRequest, validateSiteSignature } from "./validateSiteSignature.js";

/**
 * Extension M6-02 del protocolo: la IP (`x-sp-client-ip`) y el user-agent (`x-sp-user-agent`) del visitante van
 * DENTRO de la firma. Sin ellos la cadena es la de siempre (retrocompatible con el resto de las rutas).
 */
const TENANT = "11111111-1111-4111-8111-111111111111";
const KEY = "site-key-a-0123456789abcdef";
const cipher = createAesGcmCipher([randomBytes(32).toString("base64")]);
const clock = new FakeClock("2026-11-11T12:00:00Z");

const app = express();
app.use(express.json({ verify: captureRawBody }));
app.post(
  "/api/v1/public/echo",
  validateSiteSignature({
    sequelize: {} as Sequelize,
    cipher,
    clock,
    toleranceSeconds: 60,
    lookups: {
      siteKey: () =>
        Promise.resolve({ siteApiKeyEnc: cipher.encrypt(KEY, TENANT), status: "active" }),
    },
  }),
  (req, res) => {
    res.json({
      ip: req.headers[SITE_HEADERS.clientIp] ?? null,
      ua: req.headers[SITE_HEADERS.userAgent] ?? null,
    });
  },
);
app.use(notFoundHandler);
app.use(createErrorHandler({ nodeEnv: "test" }));

const URL_PATH = "/api/v1/public/echo";
const BODY = JSON.stringify({ events: [] });

function signed(
  extra: { clientIp?: string; userAgent?: string },
  headers: Record<string, string> = {},
) {
  const timestamp = Math.floor(clock.now().getTime() / 1000);
  const nonce = randomBytes(16).toString("hex");
  const signature = signSiteRequest(KEY, {
    method: "POST",
    url: URL_PATH,
    timestamp,
    nonce,
    tenantId: TENANT,
    body: BODY,
    ...extra,
  });
  let req = request(app)
    .post(URL_PATH)
    .set(SITE_HEADERS.tenantId, TENANT)
    .set(SITE_HEADERS.timestamp, String(timestamp))
    .set(SITE_HEADERS.nonce, nonce)
    .set(SITE_HEADERS.signature, signature)
    .set("Content-Type", "application/json");
  for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
  return req.send(BODY);
}

describe("validateSiteSignature · IP y user-agent del visitante dentro de la firma", () => {
  it("la cadena firmada sin IP ni user-agent no cambia (retrocompatible)", () => {
    const base = {
      method: "get",
      url: "/x",
      timestamp: 1,
      nonce: "n".repeat(16),
      tenantId: TENANT,
      body: "",
    };
    expect(canonicalSiteString(base).split("\n")).toHaveLength(7);
    expect(canonicalSiteString({ ...base, clientIp: "1.2.3.4" }).split("\n")).toHaveLength(8);
    expect(canonicalSiteString({ ...base, clientIp: "1.2.3.4" })).not.toBe(
      canonicalSiteString({ ...base, userAgent: "1.2.3.4" }),
    );
  });

  it("IP y user-agent firmados: 200 y llegan al handler", async () => {
    const res = await signed(
      { clientIp: "203.0.113.7", userAgent: "Mozilla/5.0 (X11; Linux x86_64), como Gecko" },
      {
        [SITE_HEADERS.clientIp]: "203.0.113.7",
        [SITE_HEADERS.userAgent]: "Mozilla/5.0 (X11; Linux x86_64), como Gecko",
      },
    );
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      ip: "203.0.113.7",
      ua: "Mozilla/5.0 (X11; Linux x86_64), como Gecko",
    });
  });

  it("solo la IP firmada: 200", async () => {
    const res = await signed(
      { clientIp: "203.0.113.7" },
      { [SITE_HEADERS.clientIp]: "203.0.113.7" },
    );
    expect(res.status).toBe(200);
  });

  it("un intermediario que CAMBIA la IP firmada -> 401", async () => {
    const res = await signed(
      { clientIp: "203.0.113.7" },
      { [SITE_HEADERS.clientIp]: "198.51.100.9" },
    );
    expect(res.status).toBe(401);
  });

  it("un intermediario que AGREGA una IP a un request firmado sin ella -> 401", async () => {
    const res = await signed({}, { [SITE_HEADERS.clientIp]: "198.51.100.9" });
    expect(res.status).toBe(401);
  });

  it("un intermediario que QUITA la IP de un request firmado con ella -> 401", async () => {
    const res = await signed({ clientIp: "203.0.113.7" });
    expect(res.status).toBe(401);
  });

  it("cambiar o agregar el user-agent firmado -> 401", async () => {
    expect((await signed({ userAgent: "A" }, { [SITE_HEADERS.userAgent]: "B" })).status).toBe(401);
    expect((await signed({}, { [SITE_HEADERS.userAgent]: "B" })).status).toBe(401);
  });
});
