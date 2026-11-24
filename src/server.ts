import { randomBytes } from "node:crypto";
import { pino } from "pino";
import { createApp } from "./app.js";
import { EnvError, loadEnv, requireSecurityEnv, type Env, type SecurityEnv } from "./config/env.js";
import { initModels } from "./db/models/index.js";
import { createSequelize } from "./db/sequelize.js";
import { SystemClock } from "./shared/clock/index.js";
import {
  configurePasswordHashing,
  createAesGcmCipher,
  warmUpPasswordHashing,
} from "./shared/crypto/index.js";
import { createMediaStorage } from "./integrations/cloudinary/index.js";
import { createExportStorage } from "./integrations/export-storage/index.js";
import { createMercadoPagoClient } from "./integrations/mercadopago/index.js";
import { derivePreviewKey } from "./modules/site-editor/site-preview.token.js";
import { createTurnstileVerifier } from "./integrations/turnstile/index.js";
import { createRejectionRecorder } from "./modules/metrics/metrics.rejections.js";
import { createErrorLogService } from "./shared/errorlog/index.js";
import { createGoogleOAuthProvider } from "./integrations/google-oauth/index.js";
import {
  createChallengeService,
  createJwtService,
  createTicketService,
} from "./shared/jwt/index.js";
import { createRateLimiter } from "./shared/ratelimit/index.js";

function main(): void {
  let env: Env;
  let secrets: SecurityEnv;
  try {
    env = loadEnv();
    secrets = requireSecurityEnv(env);
  } catch (error) {
    if (error instanceof EnvError) {
      console.error(error.message);
      process.exit(1);
    }
    throw error;
  }

  const logger = pino({ level: env.LOG_LEVEL });
  const clock = new SystemClock();
  if (!env.PUBLIC_LOCATION_SECRET) {
    logger.warn(
      "PUBLIC_LOCATION_SECRET sin configurar: se usa uno efimero de este proceso (solo desarrollo)",
    );
  }
  if (!secrets.turnstileSecret) {
    logger.warn(
      "Turnstile sin configurar: se usa el verificador falso en memoria (solo desarrollo)",
    );
  }
  if (!secrets.mercadoPago.credentials) {
    logger.warn(
      "Mercado Pago sin configurar: se usa el cliente falso en memoria (solo desarrollo); los cobros no salen a ningun lado",
    );
  }
  if (!secrets.cloudinary) {
    logger.warn(
      "Cloudinary sin configurar: se usa el almacen de medios falso en memoria (solo desarrollo)",
    );
  }

  // Conexion del rol `app` (RLS activo). Los modelos instalan el guard del ORM.
  const sequelize = createSequelize(env.DATABASE_URL, {
    poolMax: env.DB_POOL_MAX,
    acquireMs: env.DB_POOL_ACQUIRE_MS,
  });
  initModels(sequelize);
  // Pool APARTE para los contadores del rate limit (M3-08). Cada request autenticado retiene una conexion del
  // pool principal durante toda su transaccion; si el limitador pidiera otra al MISMO pool, con N requests
  // en vuelo (N = tamano del pool) todos retendrian una y esperarian otra: espera circular hasta el timeout.
  // Con pool propio el limitador nunca espera algo que retenga un request, asi que no hay ciclo posible,
  // consulte quien consulte (middleware o servicio). Solo consultas SQL crudas: no necesita los modelos.
  const rateLimitSequelize = createSequelize(env.DATABASE_URL, {
    poolMax: env.DB_RATE_LIMIT_POOL_MAX,
    acquireMs: env.DB_POOL_ACQUIRE_MS,
  });

  // Sin sal configurada (solo desarrollo; en produccion `loadEnv` la exige) los contadores del rate
  // limit usan una sal efimera: no sobreviven al reinicio, lo cual es aceptable fuera de produccion.
  const salt = env.RATE_LIMIT_HASH_SALT ?? randomBytes(32).toString("hex");
  const rateLimiter = createRateLimiter({ sequelize: rateLimitSequelize, salt, clock });
  const errorLog = createErrorLogService({
    sequelize,
    logger,
    clock,
    alertIntervalMs: env.ERROR_ALERT_INTERVAL_MS,
  });

  if (env.NODE_ENV === "production" && secrets.mercadoPago.credentials?.collectorId === undefined) {
    logger.warn(
      {},
      "MP_COLLECTOR_ID sin configurar: no se verifica la cuenta vendedora ni el tipo de operacion de los pagos de Mercado Pago",
    );
  }

  const googleProvider = createGoogleOAuthProvider(secrets.google, clock);
  if (!googleProvider) logger.info("Inicio de sesion con Google sin configurar: desactivado");

  // M6-03: acumulador de rechazos del formulario de leads; se descarga en el apagado ordenado.
  const rejectionRecorder = createRejectionRecorder({ sequelize, clock, logger });

  const app = createApp({
    env,
    logger,
    clock,
    errorLog,
    rateLimiter,
    // Sin chequeo de DB en /health todavia: el arnes E2E arranca la API sin Postgres (ver reporte M1-05).
    security: {
      sequelize,
      jwt: createJwtService({
        secrets: secrets.jwtAccessSecrets,
        issuer: env.JWT_ISSUER,
        ttlSeconds: env.JWT_ACCESS_TTL_SECONDS,
        clock,
      }),
      challenge: createChallengeService({
        secrets: secrets.jwtAccessSecrets,
        ttlSeconds: env.TWO_FACTOR_CHALLENGE_TTL_SECONDS,
        clock,
      }),
      cipher: createAesGcmCipher(secrets.encryptionKeys),
      rateLimitSalt: salt,
      // D28 · Google: sin las tres variables queda apagado (404 y sin boton). `GOOGLE_OIDC_BASE_URL` solo en demo y E2E.
      ...(googleProvider && secrets.google
        ? {
            google: {
              provider: googleProvider,
              ticket: createTicketService({
                secrets: secrets.jwtAccessSecrets,
                ttlSeconds: secrets.google.ticketTtlSeconds,
                clock,
              }),
              appBaseUrl: secrets.google.appBaseUrl,
            },
          }
        : {}),
      auth: {
        loginMaxAttempts: env.LOGIN_RATE_LIMIT_MAX,
        loginWindowMs: env.LOGIN_RATE_LIMIT_WINDOW_MS,
        refreshTtlDays: env.REFRESH_TTL_DAYS,
        accessTtlSeconds: env.JWT_ACCESS_TTL_SECONDS,
        invitationTtlDays: env.INVITATION_TTL_DAYS,
        refreshReuseGraceSeconds: env.REFRESH_REUSE_GRACE_SECONDS,
        twoFactorLockFirstMs: env.TWO_FACTOR_LOCK_FIRST_MS,
        twoFactorLockRepeatMs: env.TWO_FACTOR_LOCK_REPEAT_MS,
        invitePerTenantPerHour: env.INVITE_RATE_LIMIT_TENANT_PER_HOUR,
        invitePerUserPerHour: env.INVITE_RATE_LIMIT_USER_PER_HOUR,
        maxPendingInvitations: env.MAX_PENDING_INVITATIONS,
      },
      catalog: {
        maxPendingPerTenant: env.CATALOG_MAX_PENDING_PER_TENANT,
        createPerTenantPerHour: env.CATALOG_NEIGHBORHOOD_RATE_LIMIT_TENANT_PER_HOUR,
        createPerUserPerHour: env.CATALOG_NEIGHBORHOOD_RATE_LIMIT_USER_PER_HOUR,
        searchPerTenantPerMinute: env.CATALOG_SEARCH_RATE_LIMIT_TENANT_PER_MINUTE,
        searchPerUserPerMinute: env.CATALOG_SEARCH_RATE_LIMIT_USER_PER_MINUTE,
        similarityThreshold: env.CATALOG_SEARCH_MIN_SIMILARITY,
        wordSimilarityThreshold: env.CATALOG_SEARCH_MIN_WORD_SIMILARITY,
      },
      media: {
        // Sin credenciales solo con NODE_ENV=test o MEDIA_STORAGE=fake y base local (`requireSecurityEnv`): almacen falso.
        storage: createMediaStorage(secrets.cloudinary),
        config: {
          maxPerProperty: env.MEDIA_MAX_PER_PROPERTY,
          ratePerTenantPerHour: env.MEDIA_RATE_LIMIT_TENANT_PER_HOUR,
          ratePerUserPerHour: env.MEDIA_RATE_LIMIT_USER_PER_HOUR,
          verifyConcurrency: env.MEDIA_VERIFY_CONCURRENCY,
          globalRatePerHour: env.MEDIA_GLOBAL_RATE_LIMIT_PER_HOUR,
        },
      },
      inventory: {
        writePerTenantPerMinute: env.INVENTORY_WRITE_RATE_LIMIT_TENANT_PER_MINUTE,
        writePerUserPerMinute: env.INVENTORY_WRITE_RATE_LIMIT_USER_PER_MINUTE,
        // Las URLs de los medios del panel (ficha, listados) salen de la MISMA cuenta que sube las fotos. Sin esto
        // quedaba el marcador de desarrollo y las imagenes del panel no cargaban.
        ...(env.CLOUDINARY_CLOUD_NAME ? { mediaCloudName: env.CLOUDINARY_CLOUD_NAME } : {}),
      },
      publicSite: {
        // Secreto PROPIO (PUBLIC_LOCATION_SECRET), no derivado de otra clave: fija la grilla de la ubicacion aproximada.
        locationKey: secrets.publicLocationSecret,
        config: {
          ipPerMinute: env.PUBLIC_RATE_LIMIT_IP_PER_MINUTE,
          tenantPerMinute: env.PUBLIC_RATE_LIMIT_TENANT_PER_MINUTE,
          heavyIpPerMinute: env.PUBLIC_HEAVY_RATE_LIMIT_IP_PER_MINUTE,
          heavyTenantPerMinute: env.PUBLIC_HEAVY_RATE_LIMIT_TENANT_PER_MINUTE,
        },
        // M8-02: sin `features` inyectadas, el sitio lee `Subscription.featuresSnapshot` + `TenantFeature` (falla cerrado).
      },
      // Vista previa del sitio (M9-02): secreto PROPIO (SITE_PREVIEW_SECRET), del que se deriva la clave con HKDF.
      sitePreview: { key: derivePreviewKey(secrets.sitePreviewSecret) },
      metrics: {
        rejections: rejectionRecorder,
        // Conexion aparte (la del rate limit): la sal se escribe fuera de la transaccion del request.
        saltSequelize: rateLimitSequelize,
        config: {
          ipPerMinute: env.METRICS_RATE_LIMIT_IP_PER_MINUTE,
          tenantPerMinute: env.METRICS_RATE_LIMIT_TENANT_PER_MINUTE,
          visitorMaxEventsPerMinute: env.METRICS_VISITOR_MAX_EVENTS_PER_MINUTE,
          duplicateWindowMs: env.METRICS_DUPLICATE_WINDOW_MS,
        },
      },
      // M10-02: contacto comercial de SmartProp (sin tenant). Misma verificacion de Turnstile que el formulario de leads.
      commercial: {
        turnstile: createTurnstileVerifier(secrets.turnstileSecret),
        config: {
          globalPerHour: env.COMMERCIAL_GLOBAL_PER_HOUR,
          globalPerDay: env.COMMERCIAL_GLOBAL_PER_DAY,
        },
      },
      leads: {
        // Sin clave solo con NODE_ENV=test o TURNSTILE_VERIFIER=fake y base local (`requireSecurityEnv`): verificador falso.
        turnstile: createTurnstileVerifier(secrets.turnstileSecret),
        config: {
          publicIpPerMinute: env.LEADS_PUBLIC_IP_PER_MINUTE,
          publicTenantPerMinute: env.LEADS_PUBLIC_TENANT_PER_MINUTE,
          visitorIpPerHour: env.LEADS_VISITOR_IP_PER_HOUR,
          contactPerHour: env.LEADS_CONTACT_PER_HOUR,
          writePerTenantPerMinute: env.LEADS_WRITE_RATE_LIMIT_TENANT_PER_MINUTE,
          writePerUserPerMinute: env.LEADS_WRITE_RATE_LIMIT_USER_PER_MINUTE,
        },
      },
      // Exportacion a pedido (M8-04): archivos privados en la cuenta de Cloudinary (falso en memoria sin credenciales).
      exports: { storage: createExportStorage(secrets.cloudinary) },
      billing: {
        // Sin credenciales solo con NODE_ENV=test o MERCADOPAGO=fake y base local (`requireSecurityEnv`): cliente falso.
        provider: createMercadoPagoClient(secrets.mercadoPago.credentials, {
          // Un pago descartado por `MP_COLLECTOR_ID` avisa al equipo (texto fijo, sin datos del pago).
          onPolicyReject: () => {
            void errorLog
              .recordError({
                source: "api",
                errorType: "BillingPaymentForeign",
                message:
                  "Mercado Pago informo un pago de otra cuenta vendedora o de un tipo de operacion que no es un cobro: no se aplico; revisar",
                route: "billing:payment-policy",
              })
              .catch(() => undefined);
          },
        }),
        webhookSecrets: secrets.mercadoPago.webhookSecrets,
        config: {
          ...(secrets.mercadoPago.backUrl ? { backUrl: secrets.mercadoPago.backUrl } : {}),
          ...(secrets.mercadoPago.notificationUrl
            ? { notificationUrl: secrets.mercadoPago.notificationUrl }
            : {}),
        },
      },
      invitationTtlDays: env.INVITATION_TTL_DAYS,
      siteSignatureToleranceSeconds: env.SITE_SIGNATURE_TOLERANCE_SECONDS,
      smartpropServerSecrets: secrets.smartpropServerSecrets,
    },
  });
  const listen = (): void => {
    const server = app.listen(env.PORT, () => {
      logger.info({ port: env.PORT }, "api listening");
    });
    const shutdown = (): void => {
      server.close(() => {
        // Ya no entran pedidos: se descarga lo acumulado ANTES de cerrar la conexion (mejor esfuerzo, no frena el cierre).
        rejectionRecorder.stop();
        rejectionRecorder
          .flush()
          .catch(() => undefined)
          .then(() => Promise.all([sequelize.close(), rateLimitSequelize.close()]))
          .then(
            () => process.exit(0),
            () => process.exit(1),
          );
      });
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  };

  // M4 · bcrypt: tope de hashes simultaneos y hash ficticio calculado ANTES de recibir trafico (si no, el
  // primer login con un email inexistente pagaria el calculo y delataria la cuenta por tiempo).
  configurePasswordHashing({
    maxConcurrency: env.PASSWORD_HASH_CONCURRENCY,
    maxQueue: env.PASSWORD_HASH_MAX_QUEUE,
  });
  warmUpPasswordHashing().then(listen, (error: unknown) => {
    logger.error({ errorName: error instanceof Error ? error.name : "unknown" }, "warm-up failed");
    process.exit(1);
  });
}

main();
