import { randomBytes } from "node:crypto";
import express from "express";
import type { Sequelize } from "sequelize";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { FakeClock } from "../clock/index.js";
import { createAesGcmCipher } from "../crypto/index.js";
import { captureRawBody } from "../http/raw-body.js";
import { createErrorHandler, notFoundHandler } from "./errorHandler.js";
import { SITE_HEADERS, signSiteRequest, validateSiteSignature } from "./validateSiteSignature.js";
import { canonicalSiteString } from "./validateSiteSignature.protocol.js";

/**
 * M5-02: IP del visitante dentro de la firma del sitio (`x-sp-client-ip`, decision del 2026-11-14). Opcional: sin el
 * header la firma es la de siempre; con el, el header entra en la cadena firmada y no se puede quitar, agregar ni
 * cambiar sin la clave del tenant.
 */

const TENANT = "11111111-1111-4111-8111-111111111111";
const KEY = "site-key-a-0123456789abcdef";
const cipher = createAesGcmCipher([randomBytes(32).toString("base64")]);

function setup() {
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
    (_req, res) => {
      res.json({
        status: "success",
        data: { tenantId: res.locals.site?.tenantId, clientIp: res.locals.site?.clientIp ?? null },
      });
    },
  );
  app.use(notFoundHandler);
  app.use(createErrorHandler({ nodeEnv: "test" }));
  return { app, clock };
}

function send(
  ctx: ReturnType<typeof setup>,
  options: {
    signedIp?: string;
    sentIp?: string;
    key?: string;
  } = {},
) {
  const url = "/api/v1/public/echo";
  const timestamp = Math.floor(ctx.clock.now().getTime() / 1000);
  const nonce = randomBytes(16).toString("hex");
  const body = JSON.stringify({ a: 1 });
  const req = request(ctx.app)
    .post(url)
    .set("Content-Type", "application/json")
    .set(SITE_HEADERS.tenantId, TENANT)
    .set(SITE_HEADERS.timestamp, String(timestamp))
    .set(SITE_HEADERS.nonce, nonce)
    .set(
      SITE_HEADERS.signature,
      signSiteRequest(options.key ?? KEY, {
        method: "POST",
        url,
        timestamp,
        nonce,
        tenantId: TENANT,
        body,
        clientIp: options.signedIp,
      }),
    );
  if (options.sentIp !== undefined) {
    req.set(SITE_HEADERS.clientIp, options.sentIp);
  }
  return req.send(body);
}

describe("firma del sitio con IP del visitante", () => {
  it("sin el header la cadena firmada es exactamente la de siempre (compatible con los sitios que no lo mandan)", () => {
    const base = {
      method: "POST",
      url: "/x",
      timestamp: 1,
      nonce: "n".repeat(16),
      tenantId: TENANT,
      body: "{}",
    };
    expect(canonicalSiteString(base).split("\n")).toHaveLength(7);
    expect(canonicalSiteString({ ...base, clientIp: "203.0.113.7" }).split("\n")).toHaveLength(8);
    expect(canonicalSiteString({ ...base, clientIp: "203.0.113.7" })).toContain(
      "client-ip:203.0.113.7",
    );
  });

  it("sin IP: 200 y `clientIp` ausente", async () => {
    const res = await send(setup());
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ tenantId: TENANT, clientIp: null });
  });

  it("IPv4 e IPv6 firmadas: 200 y quedan en `res.locals.site` (en memoria)", async () => {
    for (const ip of ["203.0.113.7", "2001:db8::1"]) {
      const res = await send(setup(), { signedIp: ip, sentIp: ip });
      expect(res.status).toBe(200);
      expect(res.body.data.clientIp).toBe(ip);
    }
  });

  it("el header agregado SIN firmarlo es 401 (nadie suma una IP a un pedido capturado)", async () => {
    expect((await send(setup(), { sentIp: "203.0.113.7" })).status).toBe(401);
  });

  it("quitar el header de un pedido firmado con IP es 401", async () => {
    expect((await send(setup(), { signedIp: "203.0.113.7" })).status).toBe(401);
  });

  it("cambiar la IP del header respecto de la firmada es 401", async () => {
    expect((await send(setup(), { signedIp: "203.0.113.7", sentIp: "198.51.100.9" })).status).toBe(
      401,
    );
  });

  it("firmar con la clave equivocada sigue siendo 401 aunque la IP sea valida", async () => {
    const res = await send(setup(), {
      signedIp: "203.0.113.7",
      sentIp: "203.0.113.7",
      key: ["otra", "clave", "0123456789abcdef"].join("-"),
    });
    expect(res.status).toBe(401);
  });

  it("un header que no es una IP o es una lista es 401 (no se ignora en silencio)", async () => {
    for (const bad of [
      "no-es-una-ip",
      "203.0.113.7, 198.51.100.9",
      "999.1.1.1",
      "203.0.113.7/24",
    ]) {
      const res = await send(setup(), { signedIp: bad, sentIp: bad });
      expect(res.status, bad).toBe(401);
    }
  });

  it("las mayusculas de una IPv6 no cambian la firma (se normaliza a minusculas)", async () => {
    const res = await send(setup(), { signedIp: "2001:DB8::1", sentIp: "2001:DB8::1" });
    expect(res.status).toBe(200);
    expect(res.body.data.clientIp).toBe("2001:db8::1");
  });
});
