import { randomBytes } from "node:crypto";
import { MAX_MEDIA_PER_PROPERTY } from "@smartprop/shared";
import type { GoogleSettings } from "../integrations/google-oauth/index.js";
import type { MercadoPagoSettings } from "../integrations/mercadopago/index.js";
import { z } from "zod";

const PostgresUrl = z
  .string()
  .regex(/^postgres(ql)?:\/\/\S+$/, "debe ser una URL postgres:// o postgresql://");

/**
 * Origen publico de `apps/smartprop` (`https://smartbusiness.ar`), sin ruta, consulta ni credenciales. Lo usan los enlaces
 * de los emails de cuenta (D29, worker) y la redireccion final del inicio de sesion con Google (D28, API): la API redirige
 * SIEMPRE a este origen configurado, nunca a un dato del request.
 */
const AppBaseUrlSchema = z.url().refine((value) => {
  const url = new URL(value);
  return (
    /^https?:$/.test(url.protocol) &&
    url.pathname === "/" &&
    !url.search &&
    !url.hash &&
    !url.username &&
    !url.password
  );
}, "debe ser un origen http(s) sin ruta, consulta ni credenciales (ej. https://smartbusiness.ar)");

const EnvSchema = z.object({
  NODE_ENV: z.enum(["development", "production", "test"]),
  PORT: z.coerce.number().int().min(1).max(65535),
  /** Conexion de la API y el worker (rol `app`, sin ser dueño de las tablas). */
  DATABASE_URL: PostgresUrl,
  /** Conexion del rol `migrator` (dueño de las tablas): solo la usan las migraciones. */
  MIGRATOR_DATABASE_URL: PostgresUrl.optional(),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
  CORS_ORIGINS: z
    .string()
    .default("")
    .transform((value) =>
      value
        .split(",")
        .map((origin) => origin.trim())
        .filter((origin) => origin.length > 0),
    )
    .pipe(z.array(z.url())),
  /**
   * Pools de conexiones por proceso (M3-08). `DB_POOL_MAX`: conexiones de la API (cada request autenticado
   * retiene UNA durante toda su transaccion). `DB_RATE_LIMIT_POOL_MAX`: pool APARTE solo para los contadores del
   * rate limit; separado a proposito: si compartiera el pool con las transacciones de los requests, N requests
   * en vuelo retendrian N conexiones esperando otra para su limitador (espera circular hasta el timeout).
   * `DB_POOL_ACQUIRE_MS`: espera maxima por una conexion antes de fallar.
   * Presupuesto: (DB_POOL_MAX + DB_RATE_LIMIT_POOL_MAX) x replicas web + pool del worker (5) + migrador (2)
   * debe quedar por debajo de `max_connections` de Postgres (100 en Railway: 2 x 25 + 5 + 2 = 57).
   */
  DB_POOL_MAX: z.coerce.number().int().min(2).max(100).default(20),
  DB_RATE_LIMIT_POOL_MAX: z.coerce.number().int().min(1).max(50).default(5),
  DB_POOL_ACQUIRE_MS: z.coerce.number().int().min(500).max(60_000).default(5_000),
  /** Sal del hash (HMAC) de las claves de rate limit: sin ella un email o IP seria recuperable del hash. */
  RATE_LIMIT_HASH_SALT: z.string().min(16, "debe tener al menos 16 caracteres").optional(),
  /** SEC-07: intentos de login permitidos por clave y ventana. */
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),
  LOGIN_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(900_000),
  /** Maximo un aviso por fingerprint de ErrorLog en este intervalo. */
  ERROR_ALERT_INTERVAL_MS: z.coerce.number().int().min(1000).default(3_600_000),
  /**
   * Saltos de proxy delante de la API (Cloudflare, balanceador de Railway...). Numero EXACTO: define
   * `trust proxy` y, con el, que IP cree `req.ip`. Nunca `true`: con `true` un cliente fija su IP con
   * `X-Forwarded-For` y esquiva el rate limit. 0 = sin proxy (la IP es la del socket).
   */
  TRUST_PROXY_HOPS: z.coerce.number().int().min(0).max(10).default(0),
  /**
   * Solo pruebas: permite secretos efimeros aleatorios (JWT y cifrado) cuando faltan. Exige
   * `NODE_ENV=test` Y una base de datos de loopback (ver `requireSecurityEnv`); en cualquier otro
   * caso el arranque falla aunque la variable este puesta.
   */
  ALLOW_EPHEMERAL_SECRETS: z.enum(["0", "1"]).optional(),
  /** Vida del refresh token y de la sesion (dias). El diseño fija 30 (modelo-datos, RefreshToken). */
  REFRESH_TTL_DAYS: z.coerce.number().int().min(1).max(90).default(30),
  /** Vida de una invitacion (dias). El diseño no la fija: ver reporte M1-04. */
  INVITATION_TTL_DAYS: z.coerce.number().int().min(1).max(30).default(7),
  /** Secreto HS256 del JWT de sesion (>= 32 caracteres). Obligatorio en produccion. */
  JWT_ACCESS_SECRET: z.string().min(32, "debe tener al menos 32 caracteres").optional(),
  /** Secreto anterior: solo para verificar durante una rotacion (ver `shared/jwt`). */
  JWT_ACCESS_SECRET_PREVIOUS: z.string().min(32, "debe tener al menos 32 caracteres").optional(),
  /** Vida del access token en segundos (D18: <= 15 min). */
  JWT_ACCESS_TTL_SECONDS: z.coerce.number().int().min(60).max(900).default(900),
  JWT_ISSUER: z.string().min(1).default("smartprop-api"),
  /** Clave maestra AES-256-GCM (32 bytes en base64) para cifrar secretos en la DB. Obligatoria en produccion. */
  DATA_ENCRYPTION_KEY: z.string().min(1).optional(),
  /** Clave maestra anterior: solo para descifrar durante una rotacion (ver `shared/crypto`). */
  DATA_ENCRYPTION_KEY_PREVIOUS: z.string().min(1).optional(),
  /** Tolerancia de reloj de la firma HMAC del sitio (segundos). Tambien es la ventana anti-repeticion. */
  SITE_SIGNATURE_TOLERANCE_SECONDS: z.coerce.number().int().min(5).max(300).default(60),
  /**
   * Clave con la que el servidor de SmartProp (`apps/smartprop`) firma la IP real del visitante
   * (`X-SP-Client-Ip/Ts/Sig`, ver `shared/http/client-ip`). >= 32 caracteres; distinta de los secretos del
   * JWT, de la clave de cifrado y de la sal del rate limit. Obligatoria en produccion.
   */
  SMARTPROP_SERVER_SECRET: z.string().min(32, "debe tener al menos 32 caracteres").optional(),
  /**
   * Secreto del centro aproximado de la ubicacion publica (M4-02): fija la fase de la grilla a la que se ajustan
   * los inmuebles con `showExactLocation = false`. >= 32 bytes, distinto de los demas secretos, obligatorio
   * en produccion. Rotarlo SOLO ante un compromiso: mueve el circulo de todos los inmuebles del sitio.
   */
  PUBLIC_LOCATION_SECRET: z
    .string()
    .refine((value) => Buffer.byteLength(value, "utf8") >= 32, "debe tener al menos 32 bytes")
    .optional(),
  /**
   * Clave PROPIA del token de la vista previa del sitio (M9-02, L07): firma los tokens que emite el backoffice y que el
   * sitio canjea. >= 32 caracteres, distinta de los demas secretos. Obligatoria en produccion y fuera de NODE_ENV=test
   * (no hay clave derivada de otro secreto): `requireSecurityEnv`.
   */
  SITE_PREVIEW_SECRET: z.string().min(32, "debe tener al menos 32 caracteres").optional(),
  /** Clave anterior: solo verifica durante una rotacion. */
  SMARTPROP_SERVER_SECRET_PREVIOUS: z
    .string()
    .min(32, "debe tener al menos 32 caracteres")
    .optional(),
  /** Ventana (segundos) en que un refresh recien rotado, si se presenta de nuevo, NO se toma por robo. */
  REFRESH_REUSE_GRACE_SECONDS: z.coerce.number().int().min(0).max(60).default(10),
  /** Vida del desafio de 2FA del superadmin (segundos). */
  TWO_FACTOR_CHALLENGE_TTL_SECONDS: z.coerce.number().int().min(60).max(600).default(300),
  /** D21.1 · primer bloqueo del 2FA del superadmin (ms; por defecto 1 h) y bloqueos siguientes (por defecto 24 h). */
  TWO_FACTOR_LOCK_FIRST_MS: z.coerce.number().int().min(1000).default(3_600_000),
  TWO_FACTOR_LOCK_REPEAT_MS: z.coerce.number().int().min(1000).default(86_400_000),
  /** Hashes/comparaciones bcrypt simultaneas por proceso (el resto espera en cola). */
  PASSWORD_HASH_CONCURRENCY: z.coerce.number().int().min(1).max(64).default(4),
  /** Pedidos de bcrypt que pueden esperar turno por proceso; el siguiente recibe 429 con `Retry-After`. */
  PASSWORD_HASH_MAX_QUEUE: z.coerce.number().int().min(0).max(10_000).default(64),
  /** Invitaciones por hora: por inmobiliaria y por usuario que invita. */
  INVITE_RATE_LIMIT_TENANT_PER_HOUR: z.coerce.number().int().min(1).default(30),
  INVITE_RATE_LIMIT_USER_PER_HOUR: z.coerce.number().int().min(1).default(15),
  /** Tope de invitaciones pendientes (sin aceptar ni vencer) por inmobiliaria. */
  MAX_PENDING_INVITATIONS: z.coerce.number().int().min(1).default(50),
  /** Catalogo (M2-04): barrios pendientes de revision que puede acumular una inmobiliaria. */
  CATALOG_MAX_PENDING_PER_TENANT: z.coerce.number().int().min(1).default(50),
  /** Altas de barrios por hora: por inmobiliaria y por usuario. */
  CATALOG_NEIGHBORHOOD_RATE_LIMIT_TENANT_PER_HOUR: z.coerce.number().int().min(1).default(20),
  CATALOG_NEIGHBORHOOD_RATE_LIMIT_USER_PER_HOUR: z.coerce.number().int().min(1).default(10),
  /** Busquedas de ubicaciones por minuto (autocompletado: generoso): por inmobiliaria y por usuario. */
  CATALOG_SEARCH_RATE_LIMIT_TENANT_PER_MINUTE: z.coerce.number().int().min(1).default(600),
  CATALOG_SEARCH_RATE_LIMIT_USER_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  /** Umbrales de pg_trgm (0.1 a 1): similarity (typos) y word_similarity (autocompletado por prefijo). */
  CATALOG_SEARCH_MIN_SIMILARITY: z.coerce.number().min(0.1).max(1).default(0.3),
  CATALOG_SEARCH_MIN_WORD_SIMILARITY: z.coerce.number().min(0.1).max(1).default(0.6),
  /**
   * Cloudinary (M3-04). Las tres son obligatorias en produccion (y van juntas fuera de ella: o estan las
   * tres o ninguna). Sin ellas, fuera de produccion, la API usa un almacen de medios FALSO en memoria.
   * El secreto solo firma y autentica pedidos del servidor: nunca sale en respuestas, logs ni errores.
   */
  CLOUDINARY_CLOUD_NAME: z.string().min(1).optional(),
  CLOUDINARY_API_KEY: z.string().min(1).optional(),
  CLOUDINARY_API_SECRET: z.string().min(1).optional(),
  /** Raiz de la API de Cloudinary (por defecto la real). Solo para apuntar al servidor de fakes. */
  CLOUDINARY_API_BASE_URL: z.url().optional(),
  /** Raiz de las URLs de entrega (por defecto `https://res.cloudinary.com`). */
  CLOUDINARY_DELIVERY_BASE_URL: z.url().optional(),
  /** Tope de medios por inmueble (1 a `MAX_MEDIA_PER_PROPERTY`: es el maximo del contrato de orden). */
  MEDIA_MAX_PER_PROPERTY: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_MEDIA_PER_PROPERTY)
    .default(MAX_MEDIA_PER_PROPERTY),
  /** Firmas de subida y registros por hora: por inmobiliaria y por usuario. */
  MEDIA_RATE_LIMIT_TENANT_PER_HOUR: z.coerce.number().int().min(1).default(600),
  MEDIA_RATE_LIMIT_USER_PER_HOUR: z.coerce.number().int().min(1).default(200),
  /** Inventario (M3-03): escrituras (alta, edicion, baja, duplicar, transiciones) por minuto, por inmobiliaria y por usuario. */
  INVENTORY_WRITE_RATE_LIMIT_TENANT_PER_MINUTE: z.coerce.number().int().min(1).default(600),
  INVENTORY_WRITE_RATE_LIMIT_USER_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  /**
   * CRM de leads (M5-02). Formulario publico `POST /public/leads`: por IP del servidor del sitio (antes de la
   * firma; generoso, los servidores de Vercel comparten IPs de salida), por inmobiliaria (despues de la firma),
   * por IP del VISITANTE (la manda el sitio dentro de la firma) y por contacto (email o telefono). Panel: escrituras
   * del CRM por minuto, por inmobiliaria y por usuario.
   */
  LEADS_PUBLIC_IP_PER_MINUTE: z.coerce.number().int().min(1).default(1_200),
  LEADS_PUBLIC_TENANT_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  LEADS_VISITOR_IP_PER_HOUR: z.coerce.number().int().min(1).default(10),
  LEADS_CONTACT_PER_HOUR: z.coerce.number().int().min(1).default(5),
  /** Contacto comercial (M10-02): tope GLOBAL del endpoint (todas las IP juntas), por hora y por dia. */
  COMMERCIAL_GLOBAL_PER_HOUR: z.coerce.number().int().min(1).default(200),
  COMMERCIAL_GLOBAL_PER_DAY: z.coerce.number().int().min(1).default(1000),
  LEADS_WRITE_RATE_LIMIT_TENANT_PER_MINUTE: z.coerce.number().int().min(1).default(600),
  LEADS_WRITE_RATE_LIMIT_USER_PER_MINUTE: z.coerce.number().int().min(1).default(120),
  /**
   * Cloudflare Turnstile (M5-02). La clave secreta es obligatoria para arrancar la API en produccion
   * (`requireSecurityEnv`: el verificador falso nunca se admite alli). Fuera de ella, sin clave solo se
   * usa el verificador FALSO en memoria si es `NODE_ENV=test` o `TURNSTILE_VERIFIER=fake`, y siempre con una base
   * de loopback (igual que el almacen de medios). Nunca sale en respuestas, logs ni errores.
   */
  TURNSTILE_SECRET_KEY: z.string().min(1).optional(),
  TURNSTILE_VERIFIER: z.enum(["fake"]).optional(),
  /**
   * Sitio publico (M4-02): pedidos por minuto de las rutas `/public/*` de lectura. Por IP (antes de la firma;
   * generoso: los servidores de Vercel comparten IPs de salida entre sitios) y por tenant (despues de la firma).
   */
  PUBLIC_RATE_LIMIT_IP_PER_MINUTE: z.coerce.number().int().min(1).default(12_000),
  PUBLIC_RATE_LIMIT_TENANT_PER_MINUTE: z.coerce.number().int().min(1).default(1_200),
  /** Presupuesto APARTE y mas estricto de las rutas costosas: listado, mapa y sitemap. */
  PUBLIC_HEAVY_RATE_LIMIT_IP_PER_MINUTE: z.coerce.number().int().min(1).default(3_000),
  PUBLIC_HEAVY_RATE_LIMIT_TENANT_PER_MINUTE: z.coerce.number().int().min(1).default(300),
  /** Ingesta de metricas (M6-02): pedidos por minuto por IP (antes de la firma) y por tenant (despues). */
  METRICS_RATE_LIMIT_IP_PER_MINUTE: z.coerce.number().int().min(1).default(30_000),
  METRICS_RATE_LIMIT_TENANT_PER_MINUTE: z.coerce.number().int().min(1).default(3_000),
  /** Capa 4 de D3: eventos por minuto de un mismo visitante a partir de los cuales se descartan (a calibrar). */
  METRICS_VISITOR_MAX_EVENTS_PER_MINUTE: z.coerce.number().int().min(1).default(60),
  /** Ventana (ms) de deduplicacion: mismo visitante + tipo + entidad = un evento. */
  METRICS_DUPLICATE_WINDOW_MS: z.coerce.number().int().min(1000).max(60_000).default(10_000),
  /** Registros por hora de TODA la API contra la Admin API de Cloudinary (cuota de la cuenta). */
  MEDIA_GLOBAL_RATE_LIMIT_PER_HOUR: z.coerce.number().int().min(1).default(1500),
  /** Verificaciones simultaneas contra Cloudinary por proceso (retienen una conexion del pool; sin cola). */
  MEDIA_VERIFY_CONCURRENCY: z.coerce.number().int().min(1).max(32).default(4),
  /** Presupuesto TOTAL (ms, reintento incluido) de la verificacion contra Cloudinary dentro del request. */
  MEDIA_VERIFY_BUDGET_MS: z.coerce.number().int().min(500).max(10_000).default(3_000),
  /** `upload_preset` firmado de la cuenta (maximo de tamano y formatos del lado de Cloudinary). Opcional. */
  CLOUDINARY_UPLOAD_PRESET: z.string().min(1).optional(),
  /**
   * `fake`: almacen de medios en memoria, sin Cloudinary. Solo con una base de datos de loopback y NUNCA en
   * produccion. Es la unica forma (junto con `NODE_ENV=test`) de arrancar sin las claves de Cloudinary.
   */
  MEDIA_STORAGE: z.enum(["fake"]).optional(),
  /**
   * Mercado Pago (M8-03). `MP_ACCESS_TOKEN` firma los pedidos a su API y `MP_WEBHOOK_SECRET` verifica la firma
   * `x-signature` de los webhooks; los dos son obligatorios en produccion y viajan solo por variables de entorno (nunca en
   * el repo ni en un log). `MP_WEBHOOK_SECRET_PREVIOUS` solo verifica durante una rotacion. `MP_API_BASE_URL` apunta al
   * servidor de fakes en E2E (en produccion solo `https://api.mercadopago.com`). `MERCADOPAGO=fake`: cliente falso en
   * memoria, solo con una base de datos de loopback y NUNCA en produccion (igual que Cloudinary y Turnstile).
   * `BILLING_BACK_URL`: a donde vuelve el pagador tras autorizar el cobro (https).
   */
  MP_ACCESS_TOKEN: z.string().min(1).optional(),
  MP_WEBHOOK_SECRET: z.string().min(16, "debe tener al menos 16 caracteres").optional(),
  MP_WEBHOOK_SECRET_PREVIOUS: z.string().min(16, "debe tener al menos 16 caracteres").optional(),
  MP_API_BASE_URL: z.url().optional(),
  /**
   * `MP_COLLECTOR_ID` (opcional, recomendada en produccion): id numerico de la cuenta VENDEDORA de SmartProp en Mercado Pago. Con
   * ella, un pago cuyo `collector_id` no coincide o cuyo `operation_type` no es `regular_payment` ni `recurring_payment` no se aplica
   * y avisa al equipo (`BillingPaymentForeign`). Se dejo opcional (no hace fallar el arranque) para no tumbar un despliegue que
   * todavia no la tiene; en produccion el arranque avisa si falta.
   */
  MP_COLLECTOR_ID: z
    .string()
    .regex(/^\d{1,20}$/, "debe ser el id numerico de la cuenta vendedora")
    .optional(),
  MERCADOPAGO: z.enum(["fake"]).optional(),
  BILLING_BACK_URL: z.url().optional(),
  /**
   * D43.8: `notification_url` que llevan las preferencias y preaprobaciones (URL publica de `POST /api/v1/webhooks/mercadopago`).
   * Obligatoria y https en produccion; en desarrollo es opcional (Mercado Pago no puede llamar a localhost): sin ella no se manda
   * y el cron `billing-pending-poll` consulta los cobros pendientes.
   */
  MP_NOTIFICATION_URL: z.url().optional(),
  /**
   * Inicio de sesion con Google (D28). Las tres juntas o ninguna: sin ellas la ruta de inicio responde 404 y el panel no
   * muestra el boton. El humano crea las credenciales en Google Cloud; viajan solo por variables de entorno (nunca en el
   * repo ni en un log). `GOOGLE_REDIRECT_URI` es la URL de `GET /api/v1/auth/google/callback` registrada en Google (https
   * en produccion). `GOOGLE_OIDC_BASE_URL` apunta al proveedor OIDC falso del servidor de fakes (demo y E2E): NUNCA en
   * produccion.
   */
  GOOGLE_CLIENT_ID: z.string().min(1).optional(),
  GOOGLE_CLIENT_SECRET: z.string().min(1).optional(),
  GOOGLE_REDIRECT_URI: z.url().optional(),
  GOOGLE_OIDC_BASE_URL: z.url().optional(),
  /** Origen publico del panel: la API redirige ahi tras el login con Google. Obligatorio si Google esta configurado. */
  APP_BASE_URL: AppBaseUrlSchema.optional(),
  /** Vida (s) del ticket de un solo uso con el que el panel canjea el login de Google (D28). */
  GOOGLE_TICKET_TTL_SECONDS: z.coerce.number().int().min(10).max(300).default(60),
});

export type Env = z.infer<typeof EnvSchema>;

export class EnvError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvError";
  }
}

function parseOrThrow<T extends z.ZodType>(
  schema: T,
  source: Record<string, string | undefined>,
): z.infer<T> {
  const parsed = schema.safeParse(source);
  if (!parsed.success) {
    const detail = parsed.error.issues
      .map((issue) => `${issue.path.join(".") || "(raiz)"}: ${issue.message}`)
      .join("; ");
    throw new EnvError(`Configuracion de entorno invalida: ${detail}`);
  }
  return parsed.data;
}

/**
 * Todos los secretos definidos (vigentes y anteriores) deben ser DISTINTOS entre si, en cualquier entorno:
 * reutilizar uno para dos fines convierte la filtracion de uno en la de ambos (y una rotacion a medias que
 * deja el "anterior" igual al vigente de otro fin pasaria sin avisar). El error nombra las VARIABLES, nunca
 * imprime los valores.
 */
function assertDistinctSecrets(env: Env): void {
  const named: Array<[string, string | undefined]> = [
    ["JWT_ACCESS_SECRET", env.JWT_ACCESS_SECRET],
    ["JWT_ACCESS_SECRET_PREVIOUS", env.JWT_ACCESS_SECRET_PREVIOUS],
    ["DATA_ENCRYPTION_KEY", env.DATA_ENCRYPTION_KEY],
    ["DATA_ENCRYPTION_KEY_PREVIOUS", env.DATA_ENCRYPTION_KEY_PREVIOUS],
    ["RATE_LIMIT_HASH_SALT", env.RATE_LIMIT_HASH_SALT],
    ["SMARTPROP_SERVER_SECRET", env.SMARTPROP_SERVER_SECRET],
    ["SMARTPROP_SERVER_SECRET_PREVIOUS", env.SMARTPROP_SERVER_SECRET_PREVIOUS],
    ["PUBLIC_LOCATION_SECRET", env.PUBLIC_LOCATION_SECRET],
    ["SITE_PREVIEW_SECRET", env.SITE_PREVIEW_SECRET],
    ["CLOUDINARY_API_SECRET", env.CLOUDINARY_API_SECRET],
    ["TURNSTILE_SECRET_KEY", env.TURNSTILE_SECRET_KEY],
    ["MP_ACCESS_TOKEN", env.MP_ACCESS_TOKEN],
    ["MP_WEBHOOK_SECRET", env.MP_WEBHOOK_SECRET],
    ["MP_WEBHOOK_SECRET_PREVIOUS", env.MP_WEBHOOK_SECRET_PREVIOUS],
    ["GOOGLE_CLIENT_SECRET", env.GOOGLE_CLIENT_SECRET],
  ];
  const seen = new Map<string, string>();
  const clashes: string[] = [];
  for (const [name, value] of named) {
    if (!value) continue;
    const first = seen.get(value);
    if (first) clashes.push(`${first} = ${name}`);
    else seen.set(value, name);
  }
  if (clashes.length > 0) {
    throw new EnvError(
      `Configuracion de entorno invalida: los secretos deben ser todos distintos entre si (JWT, cifrado, sal del rate limit, clave del servidor de SmartProp y secreto de Cloudinary, vigentes y anteriores); repetidos: ${clashes.join(", ")}`,
    );
  }
}

/** Valida y tipa las variables de entorno. Lanza EnvError con un mensaje claro si son invalidas. */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const env = parseOrThrow(EnvSchema, source);
  if (
    env.NODE_ENV === "production" &&
    (source.TRUST_PROXY_HOPS === undefined || source.TRUST_PROXY_HOPS.trim() === "")
  ) {
    // Sin esto el default (0) deja a `req.ip` como la IP del proxy (todos los clientes comparten el
    // mismo limite) o, peor, un valor mal puesto deja que el cliente fije su IP. Debe ser una decision.
    throw new EnvError(
      "Configuracion de entorno invalida: TRUST_PROXY_HOPS: es obligatoria en produccion (numero exacto de saltos de proxy)",
    );
  }
  if (env.NODE_ENV === "production" && env.TRUST_PROXY_HOPS < 1) {
    // Con 0 saltos `req.ip` es la IP del proxy (Cloudflare / balanceador): todos los clientes compartirian el
    // mismo cupo de rate limit. En produccion siempre hay al menos un proxy delante de la API.
    throw new EnvError(
      "Configuracion de entorno invalida: TRUST_PROXY_HOPS: en produccion debe ser >= 1 (hay un proxy delante de la API)",
    );
  }
  if (env.NODE_ENV === "production" && !env.SMARTPROP_SERVER_SECRET) {
    throw new EnvError(
      "Configuracion de entorno invalida: SMARTPROP_SERVER_SECRET: es obligatoria en produccion",
    );
  }
  if (env.NODE_ENV === "production" && !env.PUBLIC_LOCATION_SECRET) {
    throw new EnvError(
      "Configuracion de entorno invalida: PUBLIC_LOCATION_SECRET: es obligatoria en produccion",
    );
  }
  assertDistinctSecrets(env);
  assertGoogleEnv(env);
  const cloudinary = [env.CLOUDINARY_CLOUD_NAME, env.CLOUDINARY_API_KEY, env.CLOUDINARY_API_SECRET];
  if (cloudinary.some(Boolean) && !cloudinary.every(Boolean)) {
    throw new EnvError(
      "Configuracion de entorno invalida: CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY y CLOUDINARY_API_SECRET deben definirse juntas",
    );
  }
  if (env.NODE_ENV === "production" && !env.RATE_LIMIT_HASH_SALT) {
    throw new EnvError(
      "Configuracion de entorno invalida: RATE_LIMIT_HASH_SALT: es obligatoria en produccion",
    );
  }
  if (env.NODE_ENV === "production") {
    for (const name of ["JWT_ACCESS_SECRET", "DATA_ENCRYPTION_KEY"] as const) {
      if (!env[name]) {
        throw new EnvError(
          `Configuracion de entorno invalida: ${name}: es obligatoria en produccion`,
        );
      }
    }
  }
  if (env.NODE_ENV === "production" && !env.CLOUDINARY_API_SECRET) {
    throw new EnvError(
      "Configuracion de entorno invalida: CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY y CLOUDINARY_API_SECRET: son obligatorias en produccion",
    );
  }
  if (env.NODE_ENV === "production") {
    if (env.MERCADOPAGO) {
      throw new EnvError(
        "Configuracion de entorno invalida: MERCADOPAGO: no se admite en produccion (usa Mercado Pago real)",
      );
    }
    // El token firma pedidos HTTP: en produccion solo puede apuntar a Mercado Pago, por https.
    if (env.MP_API_BASE_URL && !isMercadoPagoHttpsUrl(env.MP_API_BASE_URL)) {
      throw new EnvError(
        "Configuracion de entorno invalida: MP_API_BASE_URL: en produccion debe ser https://api.mercadopago.com",
      );
    }
    if (env.BILLING_BACK_URL && !env.BILLING_BACK_URL.startsWith("https://")) {
      throw new EnvError(
        "Configuracion de entorno invalida: BILLING_BACK_URL: en produccion debe ser https",
      );
    }
    if (env.MP_NOTIFICATION_URL && !env.MP_NOTIFICATION_URL.startsWith("https://")) {
      throw new EnvError(
        "Configuracion de entorno invalida: MP_NOTIFICATION_URL: en produccion debe ser https",
      );
    }
  }
  if (env.NODE_ENV === "production") {
    if (env.MEDIA_STORAGE) {
      throw new EnvError(
        "Configuracion de entorno invalida: MEDIA_STORAGE: no se admite en produccion (usa Cloudinary real)",
      );
    }
    // Las claves firman pedidos HTTP: en produccion solo pueden apuntar a Cloudinary, por https.
    for (const name of ["CLOUDINARY_API_BASE_URL", "CLOUDINARY_DELIVERY_BASE_URL"] as const) {
      const value = env[name];
      if (value && !isCloudinaryHttpsUrl(value)) {
        throw new EnvError(
          `Configuracion de entorno invalida: ${name}: en produccion debe ser https y de un host *.cloudinary.com`,
        );
      }
    }
  }
  if (env.NODE_ENV === "production" && !env.SITE_PREVIEW_SECRET) {
    throw new EnvError(
      "Configuracion de entorno invalida: SITE_PREVIEW_SECRET: es obligatoria en produccion",
    );
  }
  return env;
}

/**
 * D28 · Google: las tres variables juntas o ninguna; con Google hace falta `APP_BASE_URL` (destino de la redireccion
 * final). En produccion: redirect URI y origen del panel por https y sin proveedor OIDC falso. Los errores nombran
 * variables, nunca valores.
 */
function assertGoogleEnv(env: Env): void {
  const trio = [env.GOOGLE_CLIENT_ID, env.GOOGLE_CLIENT_SECRET, env.GOOGLE_REDIRECT_URI];
  const fail = (detail: string): never => {
    throw new EnvError(`Configuracion de entorno invalida: ${detail}`);
  };
  if (trio.some(Boolean) && !trio.every(Boolean)) {
    fail("GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET y GOOGLE_REDIRECT_URI deben definirse juntas");
  }
  if (!trio.every(Boolean)) {
    if (env.GOOGLE_OIDC_BASE_URL) {
      fail(
        "GOOGLE_OIDC_BASE_URL: solo se admite con GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET y GOOGLE_REDIRECT_URI",
      );
    }
    return;
  }
  if (!env.APP_BASE_URL) fail("APP_BASE_URL: es obligatoria si Google esta configurado");
  if (env.NODE_ENV === "production") {
    if (!env.GOOGLE_REDIRECT_URI?.startsWith("https://")) {
      fail("GOOGLE_REDIRECT_URI: en produccion debe ser https");
    }
    if (!env.APP_BASE_URL?.startsWith("https://"))
      fail("APP_BASE_URL: en produccion debe ser https");
    if (env.GOOGLE_OIDC_BASE_URL) {
      fail("GOOGLE_OIDC_BASE_URL: no se admite en produccion (usa Google real)");
    }
  }
}

/** Google configurado (D28), o `undefined`: la funcion queda apagada (la ruta de inicio responde 404). */
export interface GoogleLoginEnv extends GoogleSettings {
  /** Origen del panel al que redirige el callback. */
  appBaseUrl: string;
  ticketTtlSeconds: number;
}

function googleLoginEnv(env: Env): GoogleLoginEnv | undefined {
  if (
    !env.GOOGLE_CLIENT_ID ||
    !env.GOOGLE_CLIENT_SECRET ||
    !env.GOOGLE_REDIRECT_URI ||
    !env.APP_BASE_URL
  ) {
    return undefined;
  }
  return {
    clientId: env.GOOGLE_CLIENT_ID,
    clientSecret: env.GOOGLE_CLIENT_SECRET,
    redirectUri: env.GOOGLE_REDIRECT_URI,
    appBaseUrl: env.APP_BASE_URL,
    ticketTtlSeconds: env.GOOGLE_TICKET_TTL_SECONDS,
    ...(env.GOOGLE_OIDC_BASE_URL ? { oidcBaseUrl: env.GOOGLE_OIDC_BASE_URL } : {}),
  };
}

/** `https:` y host `cloudinary.com` o `*.cloudinary.com`, sin credenciales ni puerto en la URL. */
function isCloudinaryHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.port === "" &&
      /^([a-z0-9-]+\.)*cloudinary\.com$/.test(url.hostname)
    );
  } catch {
    return false;
  }
}

/** Secretos que el servidor HTTP necesita siempre (en cualquier entorno): falla claro si faltan. */
export interface SecurityEnv {
  jwtAccessSecrets: string[];
  encryptionKeys: string[];
  /** Claves que verifican la IP firmada del servidor de SmartProp (vigente primero). Vacio = no se acepta. */
  smartpropServerSecrets: string[];
  /**
   * Secreto de la ubicacion aproximada. Fuera de produccion, si falta, es uno aleatorio de este proceso (los
   * circulos cambian al reiniciar); en produccion `loadEnv` lo exige.
   */
  publicLocationSecret: string;
  /** Secreto de la vista previa del sitio. Fuera de NODE_ENV=test no hay valor por defecto: sin el no se arranca. */
  sitePreviewSecret: string;
  /**
   * Cuenta de Cloudinary. `undefined` solo fuera de produccion (`loadEnv` la exige alli): la API usa
   * entonces el almacen de medios falso en memoria.
   */
  cloudinary: CloudinarySettings | undefined;
  /**
   * Clave secreta de Turnstile. `undefined` solo fuera de produccion (`loadEnv` la exige alli): la API usa
   * entonces el verificador falso en memoria.
   */
  turnstileSecret: string | undefined;
  /**
   * Mercado Pago (M8-03). `credentials` es `undefined` solo fuera de produccion (`requireSecurityEnv` la exige alli): la
   * API usa entonces el cliente falso en memoria. `webhookSecrets`: el vigente y, en una rotacion, el anterior; sin ellos
   * el webhook rechaza todo (falla cerrado).
   */
  mercadoPago: MercadoPagoEnv;
  /** Inicio de sesion con Google (D28). `undefined` = apagado. */
  google: GoogleLoginEnv | undefined;
}

export interface MercadoPagoEnv {
  credentials: Pick<MercadoPagoSettings, "accessToken" | "apiBaseUrl" | "collectorId"> | undefined;
  webhookSecrets: string[];
  backUrl: string | undefined;
  /** `MP_NOTIFICATION_URL` (D43.8). */
  notificationUrl: string | undefined;
}

export interface CloudinarySettings {
  cloudName: string;
  apiKey: string;
  apiSecret: string;
  apiBaseUrl?: string;
  deliveryBaseUrl?: string;
  uploadPreset?: string;
  /** Presupuesto total de la verificacion dentro del request (ms). */
  verifyBudgetMs: number;
}

function cloudinarySettings(env: Env): CloudinarySettings | undefined {
  if (!env.CLOUDINARY_CLOUD_NAME || !env.CLOUDINARY_API_KEY || !env.CLOUDINARY_API_SECRET) {
    return undefined;
  }
  return {
    cloudName: env.CLOUDINARY_CLOUD_NAME,
    apiKey: env.CLOUDINARY_API_KEY,
    apiSecret: env.CLOUDINARY_API_SECRET,
    ...(env.CLOUDINARY_API_BASE_URL ? { apiBaseUrl: env.CLOUDINARY_API_BASE_URL } : {}),
    ...(env.CLOUDINARY_DELIVERY_BASE_URL
      ? { deliveryBaseUrl: env.CLOUDINARY_DELIVERY_BASE_URL }
      : {}),
    ...(env.CLOUDINARY_UPLOAD_PRESET ? { uploadPreset: env.CLOUDINARY_UPLOAD_PRESET } : {}),
    verifyBudgetMs: env.MEDIA_VERIFY_BUDGET_MS,
  };
}

/** `https:` y host `api.resend.com`, sin credenciales, puerto ni ruta. */
function isResendHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.port === "" &&
      url.hostname === "api.resend.com" &&
      (url.pathname === "/" || url.pathname === "")
    );
  } catch {
    return false;
  }
}

/** `https:` y host `api.mercadopago.com`, sin credenciales, puerto ni ruta. */
function isMercadoPagoHttpsUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      url.protocol === "https:" &&
      url.username === "" &&
      url.password === "" &&
      url.port === "" &&
      url.hostname === "api.mercadopago.com" &&
      (url.pathname === "/" || url.pathname === "")
    );
  } catch {
    return false;
  }
}

/** `http:` o `https:` con host de esta maquina (`127.0.0.1`, `localhost` o `::1`), sin credenciales. */
function isLoopbackHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      (host === "127.0.0.1" || host === "localhost" || host === "::1")
    );
  } catch {
    return false;
  }
}

/** `true` si la URL de Postgres apunta a esta misma maquina (localhost, 127.0.0.0/8 o ::1). */
export function isLoopbackDatabaseUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    // `pg` deja que `?host=` / `?hostaddr=` reemplacen al host de la URL: un `localhost` en la autoridad con
    // `?host=db.ejemplo.com` conecta a otra maquina. Cualquiera de los dos invalida el chequeo.
    for (const key of parsed.searchParams.keys()) {
      if (["host", "hostaddr"].includes(key.toLowerCase())) return false;
    }
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || /^127(\.\d{1,3}){3}$/.test(host);
  } catch {
    return false;
  }
}

export function requireSecurityEnv(env: Env): SecurityEnv {
  // Secretos efimeros aleatorios (validos solo para ese proceso) para el arnes E2E. Se exigen TRES cosas:
  // NODE_ENV=test, ALLOW_EPHEMERAL_SECRETS=1 explicito y una base de datos de loopback: asi un
  // NODE_ENV=test heredado por error en un entorno real no firma sesiones con secretos descartables.
  const ephemeral =
    env.NODE_ENV === "test" &&
    env.ALLOW_EPHEMERAL_SECRETS === "1" &&
    isLoopbackDatabaseUrl(env.DATABASE_URL);
  const jwtSecret = env.JWT_ACCESS_SECRET ?? (ephemeral ? randomBytes(48).toString("base64") : "");
  const encryptionKey =
    env.DATA_ENCRYPTION_KEY ?? (ephemeral ? randomBytes(32).toString("base64") : "");
  const missing = (
    [
      ["JWT_ACCESS_SECRET", jwtSecret],
      ["DATA_ENCRYPTION_KEY", encryptionKey],
    ] as const
  )
    .filter(([, value]) => !value)
    .map(([name]) => name);
  if (missing.length > 0) {
    throw new EnvError(
      `Configuracion de entorno invalida: ${missing.join(", ")}: obligatoria para arrancar la API`,
    );
  }
  // Almacen de medios: sin claves de Cloudinary solo se usa el falso en memoria si se pide explicito
  // (`MEDIA_STORAGE=fake`) o es `NODE_ENV=test`, y siempre con una base de loopback. Si no, no se arranca.
  const cloudinary = env.MEDIA_STORAGE === "fake" ? undefined : cloudinarySettings(env);
  if (!cloudinary) {
    const fakeAllowed =
      (env.NODE_ENV === "test" || env.MEDIA_STORAGE === "fake") &&
      env.NODE_ENV !== "production" &&
      isLoopbackDatabaseUrl(env.DATABASE_URL);
    if (!fakeAllowed) {
      throw new EnvError(
        "Configuracion de entorno invalida: CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY y CLOUDINARY_API_SECRET: obligatorias para arrancar la API (el almacen falso solo se admite con NODE_ENV=test o MEDIA_STORAGE=fake y una base de datos local)",
      );
    }
  }
  // Turnstile: mismo criterio que el almacen de medios (el falso solo con NODE_ENV=test o TURNSTILE_VERIFIER=fake y base local).
  const turnstileSecret = env.TURNSTILE_VERIFIER === "fake" ? undefined : env.TURNSTILE_SECRET_KEY;
  if (!turnstileSecret) {
    const fakeAllowed =
      (env.NODE_ENV === "test" || env.TURNSTILE_VERIFIER === "fake") &&
      env.NODE_ENV !== "production" &&
      isLoopbackDatabaseUrl(env.DATABASE_URL);
    if (!fakeAllowed) {
      throw new EnvError(
        "Configuracion de entorno invalida: TURNSTILE_SECRET_KEY: obligatoria para arrancar la API (el verificador falso solo se admite con NODE_ENV=test o TURNSTILE_VERIFIER=fake y una base de datos local)",
      );
    }
  }
  // Vista previa del sitio: clave propia y obligatoria; solo `NODE_ENV=test` con base local admite una efimera.
  const sitePreviewSecret =
    env.SITE_PREVIEW_SECRET ??
    (env.NODE_ENV === "test" && isLoopbackDatabaseUrl(env.DATABASE_URL)
      ? randomBytes(32).toString("base64")
      : "");
  if (!sitePreviewSecret) {
    throw new EnvError(
      "Configuracion de entorno invalida: SITE_PREVIEW_SECRET: obligatoria para arrancar la API (solo NODE_ENV=test con una base de datos local admite una efimera)",
    );
  }
  // Mercado Pago: mismo criterio que Turnstile y los medios (el cliente falso solo con NODE_ENV=test o MERCADOPAGO=fake y base local).
  const mpToken = env.MERCADOPAGO === "fake" ? undefined : env.MP_ACCESS_TOKEN;
  if (!mpToken) {
    const fakeAllowed =
      (env.NODE_ENV === "test" || env.MERCADOPAGO === "fake") &&
      env.NODE_ENV !== "production" &&
      isLoopbackDatabaseUrl(env.DATABASE_URL);
    if (!fakeAllowed) {
      throw new EnvError(
        "Configuracion de entorno invalida: MP_ACCESS_TOKEN: obligatoria para arrancar la API (el cliente falso solo se admite con NODE_ENV=test o MERCADOPAGO=fake y una base de datos local)",
      );
    }
  }
  // En produccion el secreto del webhook tambien es obligatorio: sin el, ningun webhook se podria verificar.
  if (env.NODE_ENV === "production" && !env.MP_WEBHOOK_SECRET) {
    throw new EnvError(
      "Configuracion de entorno invalida: MP_WEBHOOK_SECRET: obligatoria para arrancar la API en produccion",
    );
  }
  // D43.8: sin una URL de notificacion publica las preferencias y preaprobaciones no avisan: en produccion es obligatoria.
  if (env.NODE_ENV === "production" && !env.MP_NOTIFICATION_URL) {
    throw new EnvError(
      "Configuracion de entorno invalida: MP_NOTIFICATION_URL: obligatoria para arrancar la API en produccion",
    );
  }
  const secrets = (current: string | undefined, previous: string | undefined): string[] =>
    [current, previous].filter((value): value is string => !!value);
  return {
    jwtAccessSecrets: secrets(jwtSecret, env.JWT_ACCESS_SECRET_PREVIOUS),
    encryptionKeys: secrets(encryptionKey, env.DATA_ENCRYPTION_KEY_PREVIOUS),
    smartpropServerSecrets: secrets(
      env.SMARTPROP_SERVER_SECRET,
      env.SMARTPROP_SERVER_SECRET_PREVIOUS,
    ),
    publicLocationSecret: env.PUBLIC_LOCATION_SECRET ?? randomBytes(32).toString("base64"),
    sitePreviewSecret,
    cloudinary,
    turnstileSecret,
    mercadoPago: {
      credentials: mpToken
        ? {
            accessToken: mpToken,
            ...(env.MP_API_BASE_URL ? { apiBaseUrl: env.MP_API_BASE_URL } : {}),
            ...(env.MP_COLLECTOR_ID ? { collectorId: env.MP_COLLECTOR_ID } : {}),
          }
        : undefined,
      webhookSecrets: secrets(env.MP_WEBHOOK_SECRET, env.MP_WEBHOOK_SECRET_PREVIOUS),
      backUrl: env.BILLING_BACK_URL,
      notificationUrl: env.MP_NOTIFICATION_URL,
    },
    google: googleLoginEnv(env),
  };
}

const PositiveInt = (fallback: number) => z.coerce.number().int().min(1).default(fallback);

const WorkerEnvSchema = z
  .object({
    NODE_ENV: z.enum(["development", "production", "test"]),
    /** Conexion del worker: rol `app`, igual que la API. */
    DATABASE_URL: PostgresUrl,
    LOG_LEVEL: z
      .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"])
      .default("info"),
    /** Cada cuanto el worker recorre el outbox (ms). */
    WORKER_POLL_INTERVAL_MS: PositiveInt(5_000),
    /** Jobs que reclama por tenant en cada pasada. */
    WORKER_BATCH_SIZE: PositiveInt(20),
    /** Intentos totales antes de marcar un job como `failed`. */
    WORKER_MAX_ATTEMPTS: PositiveInt(5),
    /** Reserva de un job reclamado (ms): tope del handler y plazo para recuperarlo si el proceso cae. */
    WORKER_LEASE_MS: PositiveInt(60_000),
    WORKER_BACKOFF_BASE_MS: PositiveInt(30_000),
    WORKER_BACKOFF_MAX_MS: PositiveInt(3_600_000),
    /** Clave maestra AES-256-GCM (la misma de la API): el worker descifra el `REVALIDATE_SECRET` de cada tenant. Obligatoria. */
    DATA_ENCRYPTION_KEY: z.string().min(1),
    DATA_ENCRYPTION_KEY_PREVIOUS: z.string().min(1).optional(),
    /** Tope de cada llamada al sitio (ms); debe ser menor que `WORKER_LEASE_MS`. */
    REVALIDATE_TIMEOUT_MS: PositiveInt(10_000),
    /** Cada cuanto se reasignan los barrios fusionados en las tablas de tenant (ms). */
    WORKER_CATALOG_REASSIGN_INTERVAL_MS: PositiveInt(300_000),
    /** Barrido de huerfanos de Cloudinary: cada cuanto corre (ms) y antiguedad minima de un archivo para borrarlo (horas). */
    WORKER_MEDIA_SWEEP_INTERVAL_MS: PositiveInt(86_400_000),
    /** Retencion de consultas comerciales (M10-02): cada cuanto corre la anonimizacion (idempotente). */
    WORKER_COMMERCIAL_RETENTION_INTERVAL_MS: PositiveInt(3_600_000),
    /** Limpieza de sesiones de la vista previa del sitio vencidas (M9-02): cada cuanto corre (ms). */
    WORKER_PREVIEW_SESSIONS_INTERVAL_MS: PositiveInt(86_400_000),
    MEDIA_ORPHAN_GRACE_HOURS: PositiveInt(24),
    /**
     * Horizonte de las particiones diarias de `MetricEvent` (M6-02): cada cuanto el worker, SOLO LEYENDO, mide los dias
     * que quedan con particion (ms). Alerta si quedan < 60 y, al arrancar en produccion, falla si quedan < 3. Las particiones
     * las crea `db:ensure-partitions` con el rol de migraciones en cada despliegue; el worker no tiene credencial de DDL.
     */
    WORKER_METRICS_HORIZON_CHECK_INTERVAL_MS: PositiveInt(86_400_000),
    /**
     * Cada cuanto el cron `metrics-summary` (L06, M6-03) busca dias vencidos por resumir (pasadas las 03:00 locales de cada
     * inmobiliaria) y crudo con resumen para borrar. Es idempotente: una pasada sin dias vencidos no cambia nada.
     */
    WORKER_METRICS_SUMMARY_INTERVAL_MS: PositiveInt(900_000),
    /** Cuenta de Cloudinary (las mismas variables de la API). Sin ellas el barrido de huerfanos no se programa. */
    CLOUDINARY_CLOUD_NAME: z.string().min(1).optional(),
    CLOUDINARY_API_KEY: z.string().min(1).optional(),
    CLOUDINARY_API_SECRET: z.string().min(1).optional(),
    CLOUDINARY_API_BASE_URL: z.url().optional(),
    /**
     * Emails (M5-03). `RESEND_API_KEY` y `RESEND_API_BASE_URL` (el servidor de fakes en E2E) eligen el proveedor real;
     * sin clave, fuera de produccion, el worker usa el envio FALSO en memoria (o con `EMAIL_SENDER=fake`). En
     * produccion la clave, el remitente de respaldo y el destinatario de las alertas son obligatorios.
     */
    RESEND_API_KEY: z.string().min(1).optional(),
    RESEND_API_BASE_URL: z.url().optional(),
    EMAIL_SENDER: z.enum(["fake"]).optional(),
    /** Remitente de SmartProp (dominio verificado) para los emails de leads de un tenant sin dominio verificado y para las alertas. */
    EMAIL_FALLBACK_FROM_ADDRESS: z.email().optional(),
    /**
     * D30 · SOLO fuera de produccion (en produccion se rechaza). Lista de direcciones (separadas por coma, sin distinguir
     * mayusculas) a las que se puede enviar por el proveedor REAL; cualquier otro destinatario va al envio local
     * (`EMAIL_LOCAL_BASE_URL`, o el falso) y no sale a internet. Definida pero vacia = nada sale a internet.
     */
    EMAIL_ALLOWED_RECIPIENTS: z
      .string()
      .optional()
      .transform((value) =>
        value === undefined
          ? undefined
          : [
              ...new Set(
                value
                  .split(",")
                  .map((address) => address.trim().toLowerCase())
                  .filter((address) => address.length > 0),
              ),
            ],
      )
      .pipe(z.array(z.email()).max(50).optional()),
    /**
     * Modo de entrega de emails. `live` (por defecto, tambien en produccion): se envia a quien corresponda por el
     * proveedor real. `allowlist` (staging): proveedor REAL pero solo a las direcciones de `EMAIL_ALLOWLIST`; cualquier
     * otro destinatario se DESCARTA (no se envia a ningun lado) y se registra sin la direccion. A diferencia de D30
     * (`EMAIL_ALLOWED_RECIPIENTS`, solo base local, desvia a un envio local), funciona con NODE_ENV=production y base remota.
     */
    EMAIL_DELIVERY_MODE: z.enum(["live", "allowlist"]).optional(),
    /** Direcciones permitidas del modo `allowlist` (coma, minusculas, sin repetidas, max. 50). Obligatoria y no vacia en ese modo. */
    EMAIL_ALLOWLIST: z
      .string()
      .optional()
      .transform((value) =>
        value === undefined
          ? undefined
          : [
              ...new Set(
                value
                  .split(",")
                  .map((address) => address.trim().toLowerCase())
                  .filter((address) => address.length > 0),
              ),
            ],
      )
      .pipe(z.array(z.email()).max(50).optional()),
    /**
     * D30 · SOLO fuera de produccion: raiz de un endpoint compatible con Resend que recibe lo desviado por
     * `EMAIL_ALLOWED_RECIPIENTS` (el fake de Resend del servidor de fakes, que lo reenvia a Mailpit). Sin ella se usa el
     * envio falso en memoria.
     */
    EMAIL_LOCAL_BASE_URL: z.url().optional(),
    /** Destinatarios de `admin_alert` (separados por coma): una o mas direcciones de SmartProp. Nunca se lee un `User`. */
    ADMIN_ALERT_EMAIL: z
      .string()
      .optional()
      .transform((value) =>
        (value ?? "")
          .split(",")
          .map((address) => address.trim())
          .filter((address) => address.length > 0),
      )
      .pipe(z.array(z.email()).max(10)),
    /**
     * Origen publico de `apps/smartprop` (`https://smartbusiness.ar`), sin ruta, consulta ni credenciales: base de los enlaces
     * `/smartprop/invitacion` y `/smartprop/restablecer` de los emails de cuenta (D29). Obligatoria y https en produccion.
     */
    APP_BASE_URL: AppBaseUrlSchema.optional(),
    /** Tope de cada llamada al proveedor de email (ms); debe ser menor que `WORKER_LEASE_MS`. */
    EMAIL_TIMEOUT_MS: PositiveInt(10_000),
    /** Tope de confirmaciones al visitante por inmobiliaria y por hora (L03); las que exceden no se envian. */
    LEAD_CONFIRMATION_PER_TENANT_PER_HOUR: PositiveInt(60),
    /** Tope de confirmaciones por destinatario (email canonico) y por dia, por inmobiliaria: limita el mail-bombing a un tercero. */
    LEAD_CONFIRMATION_PER_RECIPIENT_PER_DAY: PositiveInt(3),
    /**
     * Mercado Pago (M8-03): la conciliacion diaria compara los pagos del proveedor con la base. `MP_ACCESS_TOKEN` es
     * obligatorio en produccion; fuera de ella, sin token (o con `MERCADOPAGO=fake`) se usa el cliente FALSO en memoria.
     * `MP_API_BASE_URL` apunta al servidor de fakes en E2E (en produccion solo https://api.mercadopago.com).
     */
    MP_ACCESS_TOKEN: z.string().min(1).optional(),
    MP_API_BASE_URL: z.url().optional(),
    MP_COLLECTOR_ID: z
      .string()
      .regex(/^\d{1,20}$/, "debe ser el id numerico de la cuenta vendedora")
      .optional(),
    MERCADOPAGO: z.enum(["fake"]).optional(),
    /** Cada cuanto corre la conciliacion de pagos (ms; por defecto una vez al dia) y cuantos dias hacia atras compara. */
    WORKER_BILLING_RECONCILE_INTERVAL_MS: PositiveInt(86_400_000),
    BILLING_RECONCILE_LOOKBACK_DAYS: PositiveInt(40),
    /** Cada cuanto corre el ciclo de vida por suscripcion (L11, M8-04) y la retencion de exportaciones (ms; por defecto 15 minutos). */
    WORKER_BILLING_LIFECYCLE_INTERVAL_MS: PositiveInt(900_000),
    /**
     * Cada cuanto corre `billing-pending-poll` (D43.6; ms; por defecto 10 minutos = `PENDING_POLL_INTERVAL_MINUTES`): consulta los
     * cobros y preaprobaciones pendientes, vence los links y reintenta la actualizacion del monto de la preaprobacion.
     */
    WORKER_BILLING_PENDING_POLL_INTERVAL_MS: PositiveInt(600_000),
  })
  .refine((env) => env.WORKER_BACKOFF_MAX_MS >= env.WORKER_BACKOFF_BASE_MS, {
    message: "WORKER_BACKOFF_MAX_MS debe ser >= WORKER_BACKOFF_BASE_MS",
    path: ["WORKER_BACKOFF_MAX_MS"],
  })
  .refine((env) => env.EMAIL_TIMEOUT_MS < env.WORKER_LEASE_MS, {
    message: "EMAIL_TIMEOUT_MS debe ser menor que WORKER_LEASE_MS",
    path: ["EMAIL_TIMEOUT_MS"],
  })
  .refine((env) => env.REVALIDATE_TIMEOUT_MS < env.WORKER_LEASE_MS, {
    message: "REVALIDATE_TIMEOUT_MS debe ser menor que WORKER_LEASE_MS",
    path: ["REVALIDATE_TIMEOUT_MS"],
  })
  .superRefine((env, ctx) => {
    // Modo de entrega de emails (staging). La lista y el modo se declaran juntos: una lista suelta no se ignora en silencio.
    const allowlist = env.EMAIL_ALLOWLIST ?? [];
    if (env.EMAIL_DELIVERY_MODE === "allowlist") {
      if (allowlist.length === 0) {
        ctx.addIssue({
          code: "custom",
          path: ["EMAIL_ALLOWLIST"],
          message:
            "EMAIL_DELIVERY_MODE=allowlist requiere EMAIL_ALLOWLIST con al menos una direccion",
        });
      }
      if (!env.RESEND_API_KEY || env.EMAIL_SENDER === "fake") {
        ctx.addIssue({
          code: "custom",
          path: ["EMAIL_DELIVERY_MODE"],
          message:
            "allowlist usa el proveedor real: requiere RESEND_API_KEY y no admite EMAIL_SENDER=fake",
        });
      }
      if (env.EMAIL_ALLOWED_RECIPIENTS !== undefined || env.EMAIL_LOCAL_BASE_URL) {
        ctx.addIssue({
          code: "custom",
          path: ["EMAIL_DELIVERY_MODE"],
          message:
            "allowlist no se combina con EMAIL_ALLOWED_RECIPIENTS ni EMAIL_LOCAL_BASE_URL (D30)",
        });
      }
    } else if (allowlist.length > 0) {
      ctx.addIssue({
        code: "custom",
        path: ["EMAIL_ALLOWLIST"],
        message: "solo se admite con EMAIL_DELIVERY_MODE=allowlist",
      });
    }
  })
  .superRefine((env, ctx) => {
    // D30: el desvio de emails es solo de pruebas locales. Como los demas fakes, exige una base de datos local: un
    // NODE_ENV mal puesto en un despliegue real no lo activa. La entrega local es un endpoint de ESTA maquina.
    const routing = env.EMAIL_ALLOWED_RECIPIENTS !== undefined || env.EMAIL_LOCAL_BASE_URL;
    if (routing && !isLoopbackDatabaseUrl(env.DATABASE_URL)) {
      ctx.addIssue({
        code: "custom",
        path: ["EMAIL_ALLOWED_RECIPIENTS"],
        message:
          "EMAIL_ALLOWED_RECIPIENTS y EMAIL_LOCAL_BASE_URL solo se admiten con una base de datos local (D30)",
      });
    }
    if (env.EMAIL_LOCAL_BASE_URL) {
      if (!isLoopbackHttpUrl(env.EMAIL_LOCAL_BASE_URL)) {
        ctx.addIssue({
          code: "custom",
          path: ["EMAIL_LOCAL_BASE_URL"],
          message: "debe ser http(s) con host local (127.0.0.1, localhost o ::1)",
        });
      }
      if (env.EMAIL_ALLOWED_RECIPIENTS === undefined) {
        ctx.addIssue({
          code: "custom",
          path: ["EMAIL_LOCAL_BASE_URL"],
          message: "requiere EMAIL_ALLOWED_RECIPIENTS (sin la lista no hay nada que desviar)",
        });
      }
    }
  })
  .superRefine((env, ctx) => {
    if (env.NODE_ENV !== "production") return;
    const missing = (path: string, message: string): void => {
      ctx.addIssue({ code: "custom", path: [path], message });
    };
    if (!env.RESEND_API_KEY) missing("RESEND_API_KEY", "es obligatoria en produccion");
    if (!env.EMAIL_FALLBACK_FROM_ADDRESS) {
      missing("EMAIL_FALLBACK_FROM_ADDRESS", "es obligatoria en produccion");
    }
    if (env.ADMIN_ALERT_EMAIL.length === 0) {
      missing("ADMIN_ALERT_EMAIL", "es obligatoria en produccion");
    }
    if (!env.APP_BASE_URL) {
      missing(
        "APP_BASE_URL",
        "es obligatoria en produccion (base de los enlaces de los emails de cuenta)",
      );
    } else if (!env.APP_BASE_URL.startsWith("https://")) {
      missing("APP_BASE_URL", "en produccion debe ser https");
    }
    if (env.EMAIL_SENDER) missing("EMAIL_SENDER", "no se admite en produccion (usa Resend real)");
    // D30: la lista de destinatarios permitidos es de pruebas locales; en produccion se envia a quien corresponda.
    if (env.EMAIL_ALLOWED_RECIPIENTS !== undefined) {
      missing("EMAIL_ALLOWED_RECIPIENTS", "no se admite en produccion (solo pruebas locales, D30)");
    }
    if (env.EMAIL_LOCAL_BASE_URL) {
      missing("EMAIL_LOCAL_BASE_URL", "no se admite en produccion (solo pruebas locales, D30)");
    }
    if (!env.MP_ACCESS_TOKEN) missing("MP_ACCESS_TOKEN", "es obligatoria en produccion");
    // Las exportaciones a pedido (M8-04) guardan sus archivos en Cloudinary: sin la cuenta no hay donde dejarlos.
    if (!env.CLOUDINARY_API_SECRET) {
      missing(
        "CLOUDINARY_API_SECRET",
        "es obligatoria en produccion (almacen de las exportaciones)",
      );
    }
    if (env.MERCADOPAGO) {
      missing("MERCADOPAGO", "no se admite en produccion (usa Mercado Pago real)");
    }
    // El token firma pedidos HTTP: en produccion solo puede apuntar a Mercado Pago, por https.
    if (env.MP_API_BASE_URL && !isMercadoPagoHttpsUrl(env.MP_API_BASE_URL)) {
      missing("MP_API_BASE_URL", "en produccion debe ser https://api.mercadopago.com");
    }
    // La clave firma pedidos HTTP: en produccion solo puede apuntar a Resend, por https.
    if (env.RESEND_API_BASE_URL && !isResendHttpsUrl(env.RESEND_API_BASE_URL)) {
      missing("RESEND_API_BASE_URL", "en produccion debe ser https://api.resend.com");
    }
  })
  .refine(
    (env) =>
      [env.CLOUDINARY_CLOUD_NAME, env.CLOUDINARY_API_KEY, env.CLOUDINARY_API_SECRET].filter(Boolean)
        .length !== 1 &&
      [env.CLOUDINARY_CLOUD_NAME, env.CLOUDINARY_API_KEY, env.CLOUDINARY_API_SECRET].filter(Boolean)
        .length !== 2,
    {
      message:
        "CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY y CLOUDINARY_API_SECRET deben definirse juntas",
      path: ["CLOUDINARY_API_SECRET"],
    },
  );
export type WorkerEnv = z.infer<typeof WorkerEnvSchema>;

/** Entorno del proceso `worker` (no exige PORT: no abre puerto HTTP). */
export function loadWorkerEnv(source: Record<string, string | undefined> = process.env): WorkerEnv {
  return parseOrThrow(WorkerEnvSchema, source);
}

const RolePassword = z.string().min(16, "debe tener al menos 16 caracteres");
const BootstrapEnvSchema = z.object({
  /** Superusuario: solo para crear los roles (una vez por base). */
  BOOTSTRAP_DATABASE_URL: PostgresUrl,
  MIGRATOR_DB_PASSWORD: RolePassword,
  APP_DB_PASSWORD: RolePassword,
  READONLY_DB_PASSWORD: RolePassword,
  /** Limites del rol `app` (ms). */
  APP_IDLE_IN_TX_TIMEOUT_MS: z.coerce.number().int().min(1).default(30_000),
  APP_STATEMENT_TIMEOUT_MS: z.coerce.number().int().min(1).default(15_000),
});
export type BootstrapEnv = z.infer<typeof BootstrapEnvSchema>;

/** Entorno del CLI `db:bootstrap` (roles de la base). */
export function loadBootstrapEnv(
  source: Record<string, string | undefined> = process.env,
): BootstrapEnv {
  return parseOrThrow(BootstrapEnvSchema, source);
}

const MigratorEnvSchema = z.object({ MIGRATOR_DATABASE_URL: PostgresUrl });
export type MigratorEnv = z.infer<typeof MigratorEnvSchema>;

/** Entorno minimo del CLI de migraciones (no exige PORT ni el resto). */
export function loadMigratorEnv(
  source: Record<string, string | undefined> = process.env,
): MigratorEnv {
  return parseOrThrow(MigratorEnvSchema, source);
}
