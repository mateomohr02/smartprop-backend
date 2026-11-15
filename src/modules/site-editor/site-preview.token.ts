import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from "node:crypto";
import {
  PREVIEW_TOKEN_TTL_SECONDS,
  PreviewTokenClaimsSchema,
  PreviewTokenSchema,
  buildPreviewClaims,
  type PreviewTokenClaims,
} from "@smartprop/shared";

/**
 * Token de la vista previa protegida (L07, D1.5 punto 3): `<claims en base64url>.<HMAC-SHA256 en base64url>`.
 * Lo firma la API (superadmin, `POST /admin/tenants/:id/site/preview`) y lo verifica la API cuando el SITIO lo canjea
 * (`POST /public/site/preview`, firma HMAC del sitio). Lleva solo tenant, `jti` y vigencia: sin datos personales.
 * El "un solo uso" lo da la tabla `SitePreviewUse` (guarda el `jti` al canjear).
 *
 * La clave se deriva (HKDF-SHA256, con etiqueta propia) de `SITE_PREVIEW_SECRET`: un secreto PROPIO de la vista previa
 * (>= 32 caracteres, distinto de los demas, obligatorio fuera de `NODE_ENV=test`; no hay clave derivada de otro secreto).
 * La firma ademas cubre el tipo y la audiencia: un token de vista previa nunca es valido como otra credencial ni al reves.
 */

const KEY_LABEL = "smartprop:site-preview:v1";

export function derivePreviewKey(secret: string): Buffer {
  return Buffer.from(hkdfSync("sha256", secret, "smartprop-api", KEY_LABEL, 32));
}

/**
 * La firma cubre `typ` y `aud` ademas del contenido (`site-preview` / `smartprop-site`): un token de este tipo nunca vale
 * para otra audiencia o proposito aunque se reuse la clave. Van en el mensaje firmado y no en las claims porque el contrato
 * (`PreviewTokenClaimsSchema`) es estricto.
 */
const SIGNED_PREFIX = "typ=site-preview;aud=smartprop-site;";

function sign(key: Buffer, payload: string): string {
  return createHmac("sha256", key).update(SIGNED_PREFIX).update(payload).digest("base64url");
}

export interface IssuedPreviewToken {
  token: string;
  claims: PreviewTokenClaims;
}

export function issuePreviewToken(input: {
  key: Buffer;
  tenantId: string;
  now: Date;
  ttlSeconds?: number;
  jti?: string;
}): IssuedPreviewToken {
  const claims = buildPreviewClaims({
    tenantId: input.tenantId,
    jti: input.jti ?? randomUUID(),
    now: input.now,
    ttlSeconds: input.ttlSeconds ?? PREVIEW_TOKEN_TTL_SECONDS,
  });
  const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
  return { token: `${payload}.${sign(input.key, payload)}`, claims };
}

/**
 * Claims de un token con firma valida y forma correcta, o `null`. No dice POR QUE falla (el sitio recibe 401 generico).
 * La vigencia, el tenant y el uso unico los comprueba quien llama (`checkPreviewClaims` + `SitePreviewUse`).
 */
export function verifyPreviewToken(key: Buffer, token: string): PreviewTokenClaims | null {
  if (!PreviewTokenSchema.safeParse(token).success) return null;
  const dot = token.indexOf(".");
  const payload = token.slice(0, dot);
  const given = Buffer.from(token.slice(dot + 1), "base64url");
  const expected = Buffer.from(sign(key, payload), "base64url");
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  let json: unknown;
  try {
    json = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  const claims = PreviewTokenClaimsSchema.safeParse(json);
  return claims.success ? claims.data : null;
}
