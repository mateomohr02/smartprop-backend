import type { Request } from "express";
import type { Sequelize } from "sequelize";
import { createMetricIngestRepository } from "../../db/repositories/metric-ingest.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { validationError } from "../../shared/http/errors.js";
import type { RouteRateLimit, RouteRegistry } from "../../shared/http/route-registry.js";
import { SITE_HEADERS } from "../../shared/middlewares/validateSiteSignature.protocol.js";
import { requireTenantId } from "../../shared/tenancy/index.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import {
  METRICS_INGEST_IP_SCOPE,
  resolveMetricsConfig,
  type MetricsConfig,
} from "./metrics.config.js";
import { createMetricsIngestService } from "./metrics.ingest.service.js";
import { isValidClientIp, type DailySaltProvider } from "./metrics.visitor.js";

export interface MetricsModuleDeps {
  /** Conexion del rol `app` (las consultas corren en la transaccion de tenant que abre la cadena publica). */
  sequelize: Sequelize;
  clock: Clock;
  /** Fuente de la sal diaria del hash del visitante. */
  salts: DailySaltProvider;
  config?: Partial<MetricsConfig> | undefined;
}

const MINUTE_MS = 60_000;

/** Un header firmado (IP, user-agent) que falta o es invalido: el sitio manda mal el request, no es un evento malo. */
const badSignedHeader = (header: string, message: string) =>
  validationError([{ field: header, message }]);

/**
 * IP del visitante: header `x-sp-client-ip`, que va DENTRO de la firma HMAC del sitio (ya verificada por
 * `validateSiteSignature`). NO es el mecanismo de `shared/http/client-ip.ts` (`X-SP-Client-Ip/Ts/Sig`, la IP firmada
 * por el servidor de SmartProp para auth/panel/admin): son claves, firmas y superficies distintas. Aca la API solo
 * garantiza que el valor es el que el sitio firmo; que sea el del visitante real (y no uno que mande el navegador
 * en el body) es un criterio de aceptacion de `apps/site` (M6-04, ver README del modulo).
 */
function clientIpOf(req: Request): string {
  const value = req.headers[SITE_HEADERS.clientIp];
  if (typeof value !== "string" || !isValidClientIp(value)) {
    throw badSignedHeader(
      SITE_HEADERS.clientIp,
      "La IP del visitante es obligatoria y debe ser valida",
    );
  }
  return value;
}

function userAgentOf(req: Request): string {
  const value = req.headers[SITE_HEADERS.userAgent];
  if (typeof value !== "string" || value.length < 1 || value.length > 512) {
    throw badSignedHeader(SITE_HEADERS.userAgent, "El user-agent del visitante es obligatorio");
  }
  return value;
}

/**
 * Ingesta de metricas (M6-02, L05). Rutas `public` que llama el SERVIDOR de cada sitio (cadena de L01 del
 * registro: rate limit por IP -> firma HMAC -> rate limit por tenant -> `validateTenant` -> transaccion de
 * tenant). El `tenantId` sale SOLO de la firma (`requireTenantId()`); nada del cuerpo ni de los headers lo
 * define. La IP del visitante (`x-sp-client-ip`) va dentro de la firma y se usa solo en memoria.
 *
 * Responden 204 sin cuerpo aunque el evento se descarte (un bot no aprende que filtro lo paro). 422 solo si el
 * request del sitio esta mal armado a nivel protocolo (falta o es invalida la IP del visitante, o el
 * user-agent en las busquedas): no hay evento que contar. El cuerpo invalido de un evento SI se cuenta como
 * rechazo `invalid_payload` y responde 204.
 *
 * El rate limit falla CERRADO (por defecto del registro): la ingesta es mejor esfuerzo y el sitio no espera.
 */
export function registerMetricsRoutes(registry: RouteRegistry, deps: MetricsModuleDeps): void {
  const config = resolveMetricsConfig(deps.config);
  const service = createMetricsIngestService({
    repository: createMetricIngestRepository(deps.sequelize),
    clock: deps.clock,
    salts: deps.salts,
    config,
  });
  const rateLimit: RouteRateLimit = {
    scope: METRICS_INGEST_IP_SCOPE,
    limit: config.ipPerMinute,
    windowMs: MINUTE_MS,
  };
  const common = {
    surface: "public",
    method: "post",
    rateLimit,
    tenantRateLimit: { limit: config.tenantPerMinute, windowMs: MINUTE_MS },
  } as const;

  registry
    .defineRoute({
      ...common,
      path: "/api/v1/public/events",
      handler: catchAsync(async (req, res) => {
        await service.ingestEvents({
          tenantId: requireTenantId(),
          clientIp: clientIpOf(req),
          body: req.body,
        });
        res.status(204).end();
      }),
    })
    .defineRoute({
      ...common,
      path: "/api/v1/public/searches",
      handler: catchAsync(async (req, res) => {
        await service.ingestSearch({
          tenantId: requireTenantId(),
          clientIp: clientIpOf(req),
          userAgent: userAgentOf(req),
          body: req.body,
        });
        res.status(204).end();
      }),
    });
}
