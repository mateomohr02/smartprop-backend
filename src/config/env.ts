import { z } from "zod";

const PostgresUrl = z
  .string()
  .regex(/^postgres(ql)?:\/\/\S+$/, "debe ser una URL postgres:// o postgresql://");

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
  /** Sal del hash (HMAC) de las claves de rate limit: sin ella un email o IP seria recuperable del hash. */
  RATE_LIMIT_HASH_SALT: z.string().min(16, "debe tener al menos 16 caracteres").optional(),
  /** SEC-07: intentos de login permitidos por clave y ventana. */
  LOGIN_RATE_LIMIT_MAX: z.coerce.number().int().min(1).default(10),
  LOGIN_RATE_LIMIT_WINDOW_MS: z.coerce.number().int().min(1000).default(900_000),
  /** Maximo un aviso por fingerprint de ErrorLog en este intervalo. */
  ERROR_ALERT_INTERVAL_MS: z.coerce.number().int().min(1000).default(3_600_000),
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

/** Valida y tipa las variables de entorno. Lanza EnvError con un mensaje claro si son invalidas. */
export function loadEnv(source: Record<string, string | undefined> = process.env): Env {
  const env = parseOrThrow(EnvSchema, source);
  if (env.NODE_ENV === "production" && !env.RATE_LIMIT_HASH_SALT) {
    throw new EnvError(
      "Configuracion de entorno invalida: RATE_LIMIT_HASH_SALT: es obligatoria en produccion",
    );
  }
  return env;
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
  })
  .refine((env) => env.WORKER_BACKOFF_MAX_MS >= env.WORKER_BACKOFF_BASE_MS, {
    message: "WORKER_BACKOFF_MAX_MS debe ser >= WORKER_BACKOFF_BASE_MS",
    path: ["WORKER_BACKOFF_MAX_MS"],
  });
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
