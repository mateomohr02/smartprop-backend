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
  return parseOrThrow(EnvSchema, source);
}

const MigratorEnvSchema = z.object({ MIGRATOR_DATABASE_URL: PostgresUrl });
export type MigratorEnv = z.infer<typeof MigratorEnvSchema>;

/** Entorno minimo del CLI de migraciones (no exige PORT ni el resto). */
export function loadMigratorEnv(
  source: Record<string, string | undefined> = process.env,
): MigratorEnv {
  return parseOrThrow(MigratorEnvSchema, source);
}
