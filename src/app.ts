import { randomBytes } from "node:crypto";
import cors from "cors";
import express, { type Express, type RequestHandler } from "express";
import helmet from "helmet";
import { pinoHttp } from "pino-http";
import type { Logger } from "pino";
import type { Sequelize } from "sequelize";
import type { Env } from "./config/env.js";
import { registerAuthRoutes, type AuthModuleDeps } from "./modules/auth/auth.routes.js";
import { observeClientIp, type AuthObservability } from "./modules/auth/observability.js";
import { registerAdminRoutes } from "./modules/admin/admin.routes.js";
import type { AdminConfig } from "./modules/admin/admin.config.js";
import {
  createSqlAdminBillingSource,
  type AdminBillingSource,
} from "./db/repositories/admin-billing.repository.js";
import { registerSiteEditorRoutes } from "./modules/site-editor/site-editor.routes.js";
import { registerCatalogAdminRoutes } from "./modules/catalog/catalog-admin.routes.js";
import type { CatalogReferenceRegistry } from "./modules/catalog/catalog-references.js";
import type { CatalogConfig } from "./modules/catalog/catalog.config.js";
import { registerCatalogRoutes } from "./modules/catalog/catalog.routes.js";
import type { MediaStorage } from "./integrations/cloudinary/index.js";
import {
  registerBlogMetricsRoutes,
  registerBlogRoutes,
  registerPublicPostRoutes,
  type BlogConfig,
} from "./modules/blog/index.js";
import type { TurnstileVerifier } from "./integrations/turnstile/index.js";
import type { MediaConfig } from "./modules/media/media.config.js";
import { registerMediaRoutes } from "./modules/media/media.routes.js";
import type { LeadsConfig } from "./modules/leads/leads.config.js";
import { registerCommercialRoutes } from "./modules/commercial/commercial.routes.js";
import type { CommercialConfig } from "./modules/commercial/commercial.config.js";
import { registerLeadRoutes } from "./modules/leads/leads.routes.js";
import type { InventoryConfig } from "./modules/listing/listing.config.js";
import { registerListingRoutes } from "./modules/listing/listing.routes.js";
import { registerPropertyRoutes } from "./modules/property/property.routes.js";
import type { ExportStorage } from "./integrations/export-storage/index.js";
import type { MercadoPagoClient } from "./integrations/mercadopago/index.js";
import { registerExportRoutes } from "./modules/export/export.routes.js";
import type { BillingConfig } from "./modules/billing/billing.config.js";
import { createBillingFeatureWiring } from "./modules/billing/billing.features.js";
import { registerBillingRoutes } from "./modules/billing/billing.routes.js";
import {
  denyAllSiteFeatures,
  type PublicSiteConfig,
  type SiteFeatureSource,
} from "./modules/public-site/public-site.config.js";
import { registerPublicSiteRoutes } from "./modules/public-site/public-site.routes.js";
import type { MetricsConfig } from "./modules/metrics/metrics.config.js";
import { registerMetricsPanelRoutes } from "./modules/metrics/metrics.panel.routes.js";
import {
  createRejectionRecorder,
  type RejectionSink,
} from "./modules/metrics/metrics.rejections.js";
import { registerMetricsRoutes } from "./modules/metrics/metrics.routes.js";
import { DbDailySaltProvider } from "./modules/metrics/metrics.visitor.js";
import { createDailySaltRepository } from "./db/repositories/daily-salt.repository.js";
import { registerUserRoutes } from "./modules/user/user.routes.js";
import { createHealthService, type HealthCheck } from "./modules/health/health.service.js";
import { registerHealthRoutes } from "./modules/health/health.routes.js";
import { SystemClock, type Clock } from "./shared/clock/index.js";
import type { Cipher } from "./shared/crypto/index.js";
import { normalizeRoute } from "./shared/errorlog/fingerprint.js";
import type { ErrorRecorder } from "./shared/errorlog/errorlog.service.js";
import { createClientIpResolver, createVerifiedClientIpResolver } from "./shared/http/client-ip.js";
import { unauthorized } from "./shared/http/errors.js";
import { captureRawBody } from "./shared/http/raw-body.js";
import { createRouteRegistry, type RouteRegistry } from "./shared/http/route-registry.js";
import type { ChallengeService, JwtService } from "./shared/jwt/index.js";
import { authenticate } from "./shared/middlewares/authenticate.js";
import { createErrorHandler, notFoundHandler } from "./shared/middlewares/errorHandler.js";
import { validateSiteSignature } from "./shared/middlewares/validateSiteSignature.js";
import { denyAllFeatureGate, type FeatureGate } from "./shared/middlewares/validateSubscription.js";
import type { RateLimiter } from "./shared/ratelimit/rate-limiter.js";
import { createTenantTransactionMiddleware } from "./shared/tenancy/middleware.js";

/** Dependencias de seguridad y tenancy: sin ellas la app solo sirve rutas `internal` (p. ej. /health). */
export interface SecurityDeps {
  /** Conexion del rol `app`. Abre la transaccion con `SET LOCAL app.tenant_id` por request. */
  sequelize: Sequelize;
  jwt: JwtService;
  /** Desafio de 2FA del superadmin (cookie de vida corta entre la contrasena y el codigo). */
  challenge: ChallengeService;
  cipher: Cipher;
  /** Sal del rate limiter (tambien marca los codigos TOTP ya usados). */
  rateLimitSalt: string;
  /** Ajustes del modulo `auth` (limites de login, vida de la sesion, etc.). */
  auth?: AuthModuleDeps["config"];
  /** Inicio de sesion con Google (D28). Sin esto la funcion esta apagada (inicio y callback responden 404). */
  google?: AuthModuleDeps["google"];
  /** Ajustes del modulo `catalog` (cuota de barrios, rate limits, umbrales de busqueda). */
  catalog?: Partial<CatalogConfig>;
  /**
   * Registro de referencias a `Neighborhood` que reasigna la fusion de barrios (M2-05). Por defecto, uno
   * vacio creado al registrar las rutas; los modulos que referencien barrios (M3) registran su tabla ahi.
   */
  catalogReferences?: CatalogReferenceRegistry;
  /**
   * Medios de inmuebles (M3-04): almacen de Cloudinary (real o falso) y ajustes. Sin `storage` las rutas de
   * medios no se registran (los arneses que no las prueban); `server.ts` siempre lo pasa.
   */
  media?: { storage: MediaStorage; config?: Partial<MediaConfig> };
  /** Ajustes de los modulos `property` y `listing` (limites de escritura, base de las URLs de medios). */
  inventory?: Partial<InventoryConfig>;
  /**
   * Rutas publicas de lectura del sitio (M4-02): secreto de desplazamiento de la ubicacion aproximada
   * (obligatorio), features del tenant (por defecto las reales de `Subscription` + `TenantFeature`, M8-02) y limites. Sin esto las rutas
   * `/public/site|listings|locations|sitemap` no se registran (arneses que no las prueban); `server.ts` siempre lo pasa.
   */
  publicSite?: {
    locationKey: Buffer | string;
    /** SOLO PRUEBAS: por defecto, las features reales del tenant (M8-02). */
    features?: SiteFeatureSource;
    config?: Partial<PublicSiteConfig>;
  };
  /**
   * Ingesta de metricas (M6-02): `POST /public/events` y `/public/searches`. La sal diaria del hash del visitante
   * vive en `DailySalt`; `saltSequelize` es la conexion con la que se lee y escribe (por defecto la de la API;
   * `server.ts` pasa la del rate limit para no competir con el pool de las transacciones de tenant). Sin esto las
   * rutas no se registran (arneses que no las prueban); `server.ts` siempre lo pasa.
   */
  metrics?: {
    saltSequelize?: Sequelize;
    config?: Partial<MetricsConfig>;
    /**
     * Destino de los rechazos del formulario de leads (honeypot, Turnstile, limites) -> `MetricRejection` (M6-03). Por
     * defecto, un acumulador con descarga periodica; las pruebas pasan el suyo para descargarlo de forma explicita.
     */
    rejections?: RejectionSink;
  };
  /**
   * CRM de leads (M5-02): formulario publico `POST /public/leads` y rutas del panel. `turnstile` es el verificador
   * de Cloudflare (real o falso). Sin esto las rutas de leads no se registran (arneses que no las prueban);
   * `server.ts` siempre lo pasa.
   */
  leads?: { turnstile: TurnstileVerifier; config?: Partial<LeadsConfig> };
  /**
   * Facturacion (M8-03): rutas `/billing/*` del panel y el webhook de Mercado Pago. `provider` es Mercado Pago (real o
   * falso) y `webhookSecrets` los secretos de la firma `x-signature`. Sin esto las rutas no se registran (arneses que
   * no las prueban); `server.ts` siempre lo pasa.
   */
  billing?: {
    provider: MercadoPagoClient;
    webhookSecrets: readonly string[];
    config?: Partial<BillingConfig>;
  };
  /**
   * Contacto comercial de SmartProp (M10-02): `POST /public/commercial-inquiries` y el backoffice. `turnstile` es el verificador de
   * Cloudflare (real o falso). Exige `smartpropServerSecrets` (el sitio comercial firma la IP del visitante con esa clave); sin
   * eso o sin esto las rutas no se registran (arneses que no las prueban); `server.ts` siempre lo pasa.
   */
  commercial?: { turnstile: TurnstileVerifier; config?: Partial<CommercialConfig> };
  /** Ajustes del modulo `blog` (M7-02: limites de escritura y de firma de imagenes). Opcional: hay valores por defecto. */
  blog?: Partial<BlogConfig>;
  /**
   * Exportacion de datos a pedido (M8-04): rutas `/admin/tenants/:id/export*` del backoffice. `storage` es el almacen privado
   * de los archivos (Cloudinary real o falso). Sin esto las rutas no se registran (arneses que no las prueban);
   * `server.ts` siempre lo pasa.
   */
  exports?: { storage: ExportStorage };
  /**
   * Backoffice de inmobiliarias y editor del sitio (M9-02): `/admin/tenants/**` y `POST /public/site/preview`. `billing`
   * es el puerto a planes y features (por defecto, el adaptador SQL sobre las tablas de M8); `sitePreview.key` firma el token
   * de la vista previa (de SITE_PREVIEW_SECRET; obligatoria salvo `NODE_ENV=test`, que usa una aleatoria).
   */
  admin?: { billing?: AdminBillingSource; config?: Partial<AdminConfig> };
  sitePreview?: { key: Buffer };
  /** Vida de las invitaciones (dias). */
  invitationTtlDays?: number;
  /**
   * Claves con que el servidor de SmartProp firma la IP real del visitante (`X-SP-Client-*`); la vigente
   * primero. Sin ellas los headers se ignoran siempre y la clave de rate limit es `req.ip`.
   */
  smartpropServerSecrets?: readonly string[];
  /** Tolerancia de reloj de la firma del sitio (segundos). */
  siteSignatureToleranceSeconds?: number;
  /**
   * SOLO PRUEBAS / arnes: reemplaza la compuerta real de features (`Subscription` + `TenantFeature`, M8-02). En produccion
   * no se pasa. Sin `security`, `denyAllFeatureGate` (todo cerrado).
   */
  featureGate?: FeatureGate;
  /** SOLO PRUEBAS: reemplaza la busqueda de la clave del sitio. `createApp` lo rechaza en produccion. */
  siteKeyLookup?: Parameters<typeof validateSiteSignature>[0]["lookups"];
}

export interface AppDeps {
  env: Pick<Env, "NODE_ENV" | "CORS_ORIGINS"> & Partial<Pick<Env, "TRUST_PROXY_HOPS">>;
  logger: Logger;
  healthChecks?: HealthCheck[];
  /** Registro nativo de errores 5xx (ErrorLog). Opcional: sin el, solo se loguea tipo y ruta. */
  errorLog?: ErrorRecorder;
  /** Limitador por IP para las rutas que declaran `rateLimit` (T7). */
  rateLimiter?: RateLimiter;
  security?: SecurityDeps;
  clock?: Clock;
  /**
   * Registro de rutas. Si el llamador lo pasa, queda con todas las rutas registradas y puede
   * enumerarlas (`listRoutes`), como hace la suite de aislamiento.
   */
  registry?: RouteRegistry;
  /** Rutas adicionales declaradas con `defineRoute` (pruebas). */
  extraRoutes?: (registry: RouteRegistry) => void;
  /**
   * SOLO PRUEBAS: monta rutas de Express sin pasar por el registro. Esas rutas NO aparecen en
   * `listRoutes()` ni llevan la cadena de L01: `createApp` lo rechaza en produccion.
   */
  registerRoutes?: (app: Express) => void;
}

/** Fuentes de features de la API: la compuerta de `requireFeature` y la del sitio publico. */
export interface BillingFeatureSources {
  gate: FeatureGate;
  site: SiteFeatureSource;
}

/**
 * Punto unico donde cada modulo registra sus rutas. Cada hito agrega aca una linea
 * (`registerXRoutes(registry, ...)`); la suite de aislamiento (M1-09) enumera este mismo registro.
 */
export function registerModuleRoutes(
  registry: RouteRegistry,
  deps: {
    healthChecks?: HealthCheck[];
    /** Sin seguridad (JWT, base, limitador) solo hay rutas `internal`: auth y usuarios no se registran. */
    security?: SecurityDeps;
    rateLimiter?: RateLimiter;
    clock: Clock;
    corsOrigins: readonly string[];
    nodeEnv: string;
    logger: Logger;
    /** Features por tenant (M8-02): `Subscription` + `TenantFeature` reales, salvo que se inyecte otra fuente (pruebas). */
    features: BillingFeatureSources;
    /** Registro nativo de errores (alertas de facturacion sin datos personales). */
    errorLog?: ErrorRecorder | undefined;
  },
): { observability: AuthObservability } | undefined {
  registerHealthRoutes(registry, createHealthService({ checks: deps.healthChecks ?? [] }));
  const { security, rateLimiter } = deps;
  if (!security || !rateLimiter) return undefined;
  const auth = registerAuthRoutes(registry, {
    sequelize: security.sequelize,
    jwt: security.jwt,
    challenge: security.challenge,
    cipher: security.cipher,
    clock: deps.clock,
    limiter: rateLimiter,
    rateLimitSalt: security.rateLimitSalt,
    config: { allowedOrigins: deps.corsOrigins, ...security.auth },
    logger: deps.logger,
    ...(security.google ? { google: security.google } : {}),
  });
  registerUserRoutes(registry, {
    clock: deps.clock,
    invitationTtlDays: security.invitationTtlDays ?? auth.config.invitationTtlDays,
    limiter: rateLimiter,
    invitationLimits: {
      perTenantPerHour: auth.config.invitePerTenantPerHour,
      perUserPerHour: auth.config.invitePerUserPerHour,
      maxPending: auth.config.maxPendingInvitations,
    },
  });
  registerCatalogRoutes(registry, {
    sequelize: security.sequelize,
    clock: deps.clock,
    limiter: rateLimiter,
    ...(security.catalog ? { config: security.catalog } : {}),
  });
  registerCatalogAdminRoutes(registry, {
    sequelize: security.sequelize,
    clock: deps.clock,
    ...(security.catalog ? { config: security.catalog } : {}),
    ...(security.catalogReferences ? { references: security.catalogReferences } : {}),
  });
  const adminBilling = security.admin?.billing ?? createSqlAdminBillingSource(security.sequelize);
  registerAdminRoutes(registry, {
    sequelize: security.sequelize,
    clock: deps.clock,
    billing: adminBilling,
    config: security.admin?.config,
  });
  registerSiteEditorRoutes(registry, {
    sequelize: security.sequelize,
    clock: deps.clock,
    previewKey: resolvePreviewKey(security, deps.nodeEnv),
    billing: adminBilling,
    features: security.publicSite?.features,
    config: security.admin?.config,
  });
  if (security.media) {
    registerMediaRoutes(registry, {
      sequelize: security.sequelize,
      clock: deps.clock,
      limiter: rateLimiter,
      logger: deps.logger,
      storage: security.media.storage,
      ...(security.media.config ? { config: security.media.config } : {}),
    });
  }
  const inventory = {
    sequelize: security.sequelize,
    clock: deps.clock,
    limiter: rateLimiter,
    config: security.inventory,
    readLimits: security.metrics?.config,
  };
  registerListingRoutes(registry, inventory);
  registerPropertyRoutes(registry, inventory);
  if (security.publicSite) {
    registerPublicSiteRoutes(registry, {
      sequelize: security.sequelize,
      clock: deps.clock,
      locationKey: security.publicSite.locationKey,
      features: security.publicSite.features ?? deps.features.site,
      config: security.publicSite.config,
    });
    // Blog publico (M7-02): lista y detalle de notas, con la misma cadena firmada que el resto de `/public/*`.
    registerPublicPostRoutes(registry, {
      sequelize: security.sequelize,
      locationKey: security.publicSite.locationKey,
      features: security.publicSite.features ?? deps.features.site,
      config: security.publicSite.config,
    });
  }
  // Blog del panel (M7-02): notas, traducciones y firma de subida de imagenes (mismo almacen que los medios de inmuebles).
  if (security.media) {
    registerBlogRoutes(registry, {
      sequelize: security.sequelize,
      clock: deps.clock,
      limiter: rateLimiter,
      storage: security.media.storage,
      config: security.blog,
    });
  }
  // M6-03: rechazos del formulario de leads (honeypot, Turnstile, limites) -> `MetricRejection`, con descarga periodica.
  const leadRejections =
    security.metrics?.rejections ??
    (security.metrics && security.leads
      ? createRejectionRecorder({
          sequelize: security.sequelize,
          clock: deps.clock,
          logger: deps.logger,
        })
      : undefined);
  // Una sola instancia de la sal diaria: la ingesta de metricas y el formulario de leads calculan el MISMO hash del
  // visitante (el lead se une a su evento de entrada, BUG-M5-06-1).
  const visitorSalts = security.metrics
    ? new DbDailySaltProvider(
        createDailySaltRepository(security.metrics.saltSequelize ?? security.sequelize, {
          // Solo las pruebas (reloj falso en el pasado) admiten la sal de un dia anterior al de la base (D3).
          allowPastDays: deps.nodeEnv === "test",
        }),
      )
    : undefined;
  if (security.metrics) {
    registerMetricsPanelRoutes(registry, {
      sequelize: security.sequelize,
      clock: deps.clock,
      limiter: rateLimiter,
      featureGate: deps.features.gate,
      config: security.metrics.config,
    });
    // Metricas por nota (M7-02, P6).
    registerBlogMetricsRoutes(registry, {
      sequelize: security.sequelize,
      clock: deps.clock,
      limiter: rateLimiter,
      config: security.metrics.config,
      blog: security.blog,
    });
    if (visitorSalts) {
      registerMetricsRoutes(registry, {
        sequelize: security.sequelize,
        clock: deps.clock,
        salts: visitorSalts,
        config: security.metrics.config,
      });
    }
  }
  if (security.exports) {
    registerExportRoutes(registry, {
      sequelize: security.sequelize,
      clock: deps.clock,
      storage: security.exports.storage,
      cipher: security.cipher,
      limiter: rateLimiter,
      reauth: {
        maxAttempts: auth.config.twoFactorMaxAttempts,
        windowMs: auth.config.twoFactorWindowMs,
        totpWindow: auth.config.totpWindow,
      },
    });
  }
  if (security.billing) {
    registerBillingRoutes(registry, {
      sequelize: security.sequelize,
      clock: deps.clock,
      limiter: rateLimiter,
      provider: security.billing.provider,
      webhookSecrets: security.billing.webhookSecrets,
      config: security.billing.config,
      errorLog: deps.errorLog,
      logger: deps.logger,
    });
  }
  if (security.leads) {
    registerLeadRoutes(registry, {
      sequelize: security.sequelize,
      clock: deps.clock,
      limiter: rateLimiter,
      turnstile: security.leads.turnstile,
      config: security.leads.config,
      rejections: leadRejections,
      salts: visitorSalts,
    });
  }
  // M10-02: contacto comercial de SmartProp (sin tenant): solo con la clave del servidor del sitio comercial.
  if (security.commercial && security.smartpropServerSecrets?.length) {
    registerCommercialRoutes(registry, {
      sequelize: security.sequelize,
      clock: deps.clock,
      limiter: rateLimiter,
      turnstile: security.commercial.turnstile,
      config: security.commercial.config,
    });
  }
  return { observability: auth.observability };
}

/**
 * Clave de la vista previa: la de `security.sitePreview` (SITE_PREVIEW_SECRET). Sin ella solo `NODE_ENV=test` arma una
 * efimera; en cualquier otro entorno no se arranca (no hay fallback derivado de otro secreto).
 */
function resolvePreviewKey(security: SecurityDeps, nodeEnv: string): Buffer {
  if (security.sitePreview) return security.sitePreview.key;
  if (nodeEnv === "test") return randomBytes(32);
  throw new Error("SITE_PREVIEW_SECRET es obligatoria: falta `security.sitePreview`");
}

/** Cuenta (sin datos personales) las cabeceras de IP firmada presentes pero invalidas, si hay modulo de auth. */
function observeIfAvailable(
  resolver: ReturnType<typeof createClientIpResolver>,
  observability: AuthObservability | undefined,
): ReturnType<typeof createClientIpResolver> {
  return observability ? observeClientIp(resolver, observability) : resolver;
}

/** 401 si el pedido no trae la IP del visitante firmada por el servidor de SmartProp; si no, la deja en `res.locals` (solo en memoria). */
function verifySmartpropServer(
  resolver: ReturnType<typeof createVerifiedClientIpResolver>,
): RequestHandler {
  return (req, res, next) => {
    const ip = resolver(req);
    if (ip === undefined) {
      next(unauthorized());
      return;
    }
    res.locals.verifiedClientIp = ip;
    next();
  };
}

/** Construye la app sin escuchar en un puerto (para Supertest). */
export function createApp({
  env,
  logger,
  healthChecks = [],
  errorLog,
  rateLimiter,
  security,
  clock = new SystemClock(),
  registry = createRouteRegistry(),
  extraRoutes,
  registerRoutes,
}: AppDeps): Express {
  // Ganchos de prueba: en produccion un `siteKeyLookup` reemplazaria la clave del sitio de la DB y
  // `registerRoutes` montaria rutas sin la cadena de L01. No hay uso legitimo: se rechaza al arrancar.
  if (env.NODE_ENV === "production" && (security?.siteKeyLookup || registerRoutes)) {
    throw new Error(
      "createApp: siteKeyLookup y registerRoutes son solo de pruebas y no se admiten en produccion",
    );
  }
  // M8-02: las fuentes de features inyectadas (compuerta y sitio) reemplazan a `Subscription` + `TenantFeature`: una permisiva
  // en produccion regalaria funcionalidades de pago. No hay uso legitimo: se rechaza al arrancar.
  if (env.NODE_ENV === "production" && (security?.featureGate || security?.publicSite?.features)) {
    throw new Error(
      "createApp: featureGate y publicSite.features son solo de pruebas y no se admiten en produccion",
    );
  }
  const app = express();
  app.disable("x-powered-by");
  // Numero EXACTO de saltos de proxy (nunca `true`): de ahi sale `req.ip`, la clave del rate limit.
  app.set("trust proxy", env.TRUST_PROXY_HOPS ?? 0);

  app.use(helmet());
  // Sin `credentials`: las cookies las lee el servidor de SmartProp (servidor a servidor), no el navegador
  // contra esta API; ningun origen necesita enviar cookies cross-site.
  app.use(cors({ origin: env.CORS_ORIGINS }));
  // Log de acceso sin datos personales: sin headers, body, query ni IP.
  app.use(
    pinoHttp({
      logger,
      serializers: {
        req: (req: { method: string; url: string }) => ({
          method: req.method,
          // Sin query y con los segmentos que parecen IDs, emails o tokens reemplazados por :id.
          url: normalizeRoute(req.url),
        }),
        res: (res: { statusCode: number }) => ({ statusCode: res.statusCode }),
      },
    }),
  );
  // Se conserva el cuerpo crudo: la firma HMAC del sitio cubre el hash de esos bytes.
  app.use(express.json({ limit: "100kb", verify: captureRawBody }));

  // M8-02: sin una fuente inyectada, las features salen de la base (`Subscription.featuresSnapshot` + `TenantFeature`).
  // Sin `security` (solo rutas internas) no hay base: se cierra todo.
  const real = security ? createBillingFeatureWiring() : undefined;
  const features: BillingFeatureSources = {
    gate: security?.featureGate ?? real?.gate ?? denyAllFeatureGate,
    site: real?.site ?? denyAllSiteFeatures,
  };
  const moduleRoutes = registerModuleRoutes(registry, {
    healthChecks,
    security,
    rateLimiter,
    clock,
    corsOrigins: env.CORS_ORIGINS,
    nodeEnv: env.NODE_ENV,
    logger,
    features,
    errorLog,
  });
  extraRoutes?.(registry);
  registry.mount(app, {
    rateLimiter,
    featureGate: features.gate,
    ...(security?.smartpropServerSecrets?.length
      ? {
          clientIp: observeIfAvailable(
            createClientIpResolver({
              secrets: security.smartpropServerSecrets,
              clock,
            }),
            moduleRoutes?.observability,
          ),
        }
      : {}),
    ...(security?.smartpropServerSecrets?.length
      ? {
          // Contacto comercial: la IP del visitante tiene que venir firmada por el servidor de SmartProp (nunca `req.ip`).
          verifySmartpropServer: verifySmartpropServer(
            createVerifiedClientIpResolver({
              secrets: security.smartpropServerSecrets,
              clock,
            }),
          ),
        }
      : {}),
    ...(security
      ? {
          validateSiteSignature: validateSiteSignature({
            sequelize: security.sequelize,
            cipher: security.cipher,
            clock,
            toleranceSeconds: security.siteSignatureToleranceSeconds ?? 60,
            lookups: security.siteKeyLookup,
          }),
          // El actor lo fijo la firma verificada (`res.locals.actor`), nunca el request.
          tenantTransaction: createTenantTransactionMiddleware({
            sequelize: security.sequelize,
            resolveActor: (_req, res) => res.locals.actor,
          }),
          authenticatePanel: authenticate({
            jwt: security.jwt,
            sequelize: security.sequelize,
            clock,
            audience: "panel",
          }),
          authenticateAdmin: authenticate({
            jwt: security.jwt,
            sequelize: security.sequelize,
            clock,
            audience: "admin",
          }),
        }
      : {}),
  });

  registerRoutes?.(app);

  app.use(notFoundHandler);
  app.use(createErrorHandler({ nodeEnv: env.NODE_ENV, errorLog }));

  return app;
}
