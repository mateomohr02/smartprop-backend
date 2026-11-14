import { timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import type { RequestHandler } from "express";
import type { Sequelize } from "sequelize";
import { createLookups, type Lookups } from "../../db/lookups/index.js";
import type { Clock } from "../clock/index.js";
import { DecryptionError, type Cipher } from "../crypto/index.js";
import { unauthorized } from "../http/errors.js";
import { getRawBody } from "../http/raw-body.js";
import { isUuid } from "../tenancy/with-context.js";
import { catchAsync } from "../utils/catchAsync.js";
import {
  SITE_HEADERS,
  signSiteRequest,
  type SiteSignatureInput,
} from "./validateSiteSignature.protocol.js";

export { SITE_HEADERS, signSiteRequest } from "./validateSiteSignature.protocol.js";

const NONCE_REGEX = /^[A-Za-z0-9_-]{16,64}$/;
const SIGNATURE_REGEX = /^[0-9a-f]{64}$/;
const TIMESTAMP_REGEX = /^\d{1,12}$/;
/** Tope de nonces recordados por proceso (acota la memoria). */
const MAX_REMEMBERED_NONCES = 50_000;
/** Clave ficticia: con tenant o clave inexistente se calcula igual el HMAC (tiempo parejo). */
const DUMMY_KEY = "0".repeat(32);

/**
 * Anti-repeticion: recuerda cada nonce ya visto durante la ventana de validez de la firma. Vive en
 * memoria de ESTE proceso: con varias replicas, un request capturado puede repetirse una vez por
 * replica dentro de la ventana (limite conocido; ver reporte de M1-05). Solo guarda nonces de
 * requests con firma valida.
 */
export class NonceCache {
  private readonly seen = new Map<string, number>();

  constructor(
    private readonly clock: Clock,
    private readonly ttlMs: number,
  ) {}

  /** `true` si el nonce es nuevo (y lo recuerda); `false` si ya se uso dentro de la ventana. */
  claim(key: string): boolean {
    const now = this.clock.now().getTime();
    const expiresAt = this.seen.get(key);
    if (expiresAt !== undefined && expiresAt > now) return false;
    this.seen.delete(key);
    if (this.seen.size >= MAX_REMEMBERED_NONCES) {
      for (const [stored, expiry] of this.seen) if (expiry <= now) this.seen.delete(stored);
      // Sigue lleno: se descartan los mas viejos (orden de insercion).
      for (const stored of this.seen.keys()) {
        if (this.seen.size < MAX_REMEMBERED_NONCES) break;
        this.seen.delete(stored);
      }
    }
    this.seen.set(key, now + this.ttlMs);
    return true;
  }
}

export interface ValidateSiteSignatureOptions {
  sequelize: Sequelize;
  cipher: Cipher;
  clock: Clock;
  /** Segundos de tolerancia de reloj a cada lado (y ventana anti-repeticion). */
  toleranceSeconds: number;
  /** Solo pruebas: reemplaza la busqueda de la clave. */
  lookups?: Pick<Lookups, "siteKey">;
}

/** IPv4 o IPv6 de largo razonable (`isIP` ya rechaza todo lo demas, incluidas listas y espacios). */
function isClientIp(value: string): boolean {
  return value.length <= 45 && isIP(value) !== 0;
}

function single(value: string | string[] | undefined): string | undefined {
  return typeof value === "string" && !value.includes(",") ? value : undefined;
}

/** Header opcional que va dentro de la firma: ausente = `undefined`; repetido = `null` (invalido). */
function optionalSigned(value: string | string[] | undefined): string | null | undefined {
  if (value === undefined) return undefined;
  return typeof value === "string" ? value : null;
}

/**
 * `validateSiteSignature` (L01, ruta publica). HMAC por tenant + timestamp + nonce sobre
 * metodo+ruta+timestamp+nonce+tenantId+hash del cuerpo. Orden:
 *  1. Forma de los headers y ventana de tiempo (sin tocar la DB).
 *  2. `site_lookup_key(tenantId)` -> clave cifrada y estado del tenant (unica consulta previa al tenant).
 *  3. Descifra con la UUID del tenant como AAD y compara en tiempo constante.
 *  4. Recien con la firma valida: recuerda el nonce y fija `res.locals.site`/`actor`; el `SET LOCAL`
 *     lo hace el middleware de transaccion que sigue.
 * Todo fallo de autenticacion es el mismo 401 (tenant inexistente, firma de A con el tenant de B,
 * vencida, repetida...): no revela cual fue. El `tenantId` declarado jamas se usa sin firma valida.
 */
export function validateSiteSignature(options: ValidateSiteSignatureOptions): RequestHandler {
  const { cipher, clock, toleranceSeconds } = options;
  const lookups = options.lookups ?? createLookups(options.sequelize);
  const nonces = new NonceCache(clock, toleranceSeconds * 2 * 1000);

  return catchAsync(async (req, res, next) => {
    const declaredTenant = single(req.headers[SITE_HEADERS.tenantId])?.toLowerCase();
    const timestampText = single(req.headers[SITE_HEADERS.timestamp]);
    const nonce = single(req.headers[SITE_HEADERS.nonce]);
    const signature = single(req.headers[SITE_HEADERS.signature]);
    const clientIpHeader = req.headers[SITE_HEADERS.clientIp];
    // Opcional, pero si viene tiene que ser UNA IP valida: algo raro es 401 (no se ignora en silencio).
    const clientIp = single(clientIpHeader)?.toLowerCase();
    const clientIpInvalid =
      clientIpHeader !== undefined && (clientIp === undefined || !isClientIp(clientIp));
    if (
      clientIpInvalid ||
      !declaredTenant ||
      !isUuid(declaredTenant) ||
      !timestampText ||
      !TIMESTAMP_REGEX.test(timestampText) ||
      !nonce ||
      !NONCE_REGEX.test(nonce) ||
      !signature ||
      !SIGNATURE_REGEX.test(signature)
    ) {
      next(unauthorized());
      return;
    }

    const userAgent = optionalSigned(req.headers[SITE_HEADERS.userAgent]);
    if (userAgent === null) {
      next(unauthorized());
      return;
    }

    const timestamp = Number(timestampText);
    const nowSeconds = clock.now().getTime() / 1000;
    if (Math.abs(nowSeconds - timestamp) > toleranceSeconds) {
      next(unauthorized());
      return;
    }

    const site = await lookups.siteKey(declaredTenant);
    let key = DUMMY_KEY;
    let keyIsReal = false;
    if (site?.siteApiKeyEnc) {
      try {
        key = cipher.decrypt(site.siteApiKeyEnc, declaredTenant);
        keyIsReal = true;
      } catch (error) {
        if (!(error instanceof DecryptionError)) throw error;
        // Valor corrupto o cifrado para otro tenant: falla de configuracion del servidor (5xx).
        throw new Error("La clave del sitio de un tenant no se puede descifrar");
      }
    }

    const input: SiteSignatureInput = {
      method: req.method,
      url: req.originalUrl,
      timestamp,
      nonce,
      tenantId: declaredTenant,
      body: getRawBody(req),
      clientIp,
      userAgent,
    };
    const expected = Buffer.from(signSiteRequest(key, input), "hex");
    const given = Buffer.from(signature, "hex");
    const matches = given.length === expected.length && timingSafeEqual(given, expected);
    if (!keyIsReal || !matches) {
      next(unauthorized());
      return;
    }

    // Firma valida: ahora si se consume el nonce (una repeticion dentro de la ventana es 401).
    if (!nonces.claim(`${declaredTenant}:${nonce}`)) {
      next(unauthorized());
      return;
    }

    res.locals.site = {
      tenantId: declaredTenant,
      tenantStatus: site?.status ?? "",
      ...(clientIp === undefined ? {} : { clientIp }),
    };
    res.locals.actor = { kind: "tenant", tenantId: declaredTenant };
    next();
  });
}
