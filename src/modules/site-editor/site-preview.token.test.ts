import {
  PREVIEW_TOKEN_MAX_TTL_SECONDS,
  PREVIEW_TOKEN_TTL_SECONDS,
  PreviewTokenSchema,
  checkPreviewClaims,
} from "@smartprop/shared";
import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { derivePreviewKey, issuePreviewToken, verifyPreviewToken } from "./site-preview.token.js";

const TENANT = "0b9f7a54-2a39-4f0e-8f0e-3d6d9a2c1b11";
const NOW = new Date("2026-11-11T12:00:00Z");
const key = derivePreviewKey("secreto-de-prueba-de-al-menos-32-caracteres");

describe("token de la vista previa (L07)", () => {
  it("emite un token con la forma del contrato, 300 s de vida, un jti propio y solo el tenant", () => {
    const { token, claims } = issuePreviewToken({ key, tenantId: TENANT, now: NOW });
    expect(PreviewTokenSchema.safeParse(token).success).toBe(true);
    expect(claims).toMatchObject({ v: 1, scope: "site-preview", tenantId: TENANT });
    expect(claims.exp - claims.iat).toBe(PREVIEW_TOKEN_TTL_SECONDS);
    expect(Object.keys(claims).sort()).toEqual(["exp", "iat", "jti", "scope", "tenantId", "v"]);
    expect(verifyPreviewToken(key, token)).toEqual(claims);
  });

  it("cada token tiene su propio jti (un solo uso por token)", () => {
    const first = issuePreviewToken({ key, tenantId: TENANT, now: NOW });
    const second = issuePreviewToken({ key, tenantId: TENANT, now: NOW });
    expect(first.claims.jti).not.toBe(second.claims.jti);
    expect(first.token).not.toBe(second.token);
  });

  it("rechaza una firma de otra clave, un payload alterado, una firma recortada y basura", () => {
    const { token } = issuePreviewToken({ key, tenantId: TENANT, now: NOW });
    const [payload, signature] = token.split(".") as [string, string];
    expect(
      verifyPreviewToken(derivePreviewKey("otro-secreto-de-prueba-de-32-caracteres!"), token),
    ).toBeNull();
    const forged = Buffer.from(
      JSON.stringify({
        ...JSON.parse(Buffer.from(payload, "base64url").toString()),
        tenantId: "otro",
      }),
    ).toString("base64url");
    expect(verifyPreviewToken(key, `${forged}.${signature}`)).toBeNull();
    expect(verifyPreviewToken(key, `${payload}.${signature.slice(1)}A`)).toBeNull();
    expect(verifyPreviewToken(key, `${payload}.${signature.slice(0, 42)}`)).toBeNull();
    for (const junk of ["", "x", "a.b", `${payload}`, ".".repeat(5)]) {
      expect(verifyPreviewToken(key, junk)).toBeNull();
    }
  });

  it("la clave se deriva con etiqueta propia: no es el secreto de origen y es estable", () => {
    const origen = "secreto-de-prueba-de-al-menos-32-caracteres";
    expect(derivePreviewKey(origen).equals(derivePreviewKey(origen))).toBe(true);
    expect(derivePreviewKey(origen).toString("utf8")).not.toBe(origen);
    expect(derivePreviewKey(origen)).toHaveLength(32);
  });

  it("un token firmado con vida mayor al tope se rechaza aunque la firma sea buena", () => {
    const { token } = issuePreviewToken({
      key,
      tenantId: TENANT,
      now: NOW,
      ttlSeconds: PREVIEW_TOKEN_MAX_TTL_SECONDS + 1,
    });
    expect(verifyPreviewToken(key, token)).toBeNull();
    const ok = issuePreviewToken({
      key,
      tenantId: TENANT,
      now: NOW,
      ttlSeconds: PREVIEW_TOKEN_MAX_TTL_SECONDS,
    });
    expect(verifyPreviewToken(key, ok.token)).not.toBeNull();
  });

  it("las claims se chequean contra el tenant de la firma del sitio y la vigencia (con 30 s de tolerancia)", () => {
    const { claims } = issuePreviewToken({ key, tenantId: TENANT, now: NOW });
    const at = (seconds: number) => ({
      tenantId: TENANT,
      nowSeconds: Math.floor(NOW.getTime() / 1000) + seconds,
    });
    expect(checkPreviewClaims(claims, at(0))).toEqual({ ok: true });
    expect(checkPreviewClaims(claims, at(329))).toEqual({ ok: true });
    expect(checkPreviewClaims(claims, at(330))).toEqual({ ok: false, reason: "expired" });
    expect(checkPreviewClaims(claims, at(-31))).toEqual({ ok: false, reason: "not_yet_valid" });
    expect(checkPreviewClaims(claims, { ...at(0), tenantId: "otro" })).toEqual({
      ok: false,
      reason: "wrong_tenant",
    });
  });

  it("la firma cubre el tipo y la audiencia: un HMAC solo del contenido (sin ellos) no vale", () => {
    const { token } = issuePreviewToken({ key, tenantId: TENANT, now: NOW });
    const payload = token.split(".")[0]!;
    const bare = createHmac("sha256", key).update(payload).digest("base64url");
    expect(verifyPreviewToken(key, `${payload}.${bare}`)).toBeNull();
  });
});
