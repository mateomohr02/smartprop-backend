import { BCRYPT_COST } from "../../shared/crypto/index.js";

/** Parametros del modulo `auth`. Los valores por defecto son los del diseño; el entorno solo los ajusta. */
export interface AuthConfig {
  /** SEC-07: intentos de login por email y ventana antes del bloqueo temporal. */
  loginMaxAttempts: number;
  loginWindowMs: number;
  /** Tope por IP (mucho mas alto que el del email: detras del servidor de SmartProp muchas personas comparten IP). */
  loginIpMaxAttempts: number;
  /** Vida del refresh token y de la sesion (dias). Modelo de datos: 30. */
  refreshTtlDays: number;
  /** Vida del access token en segundos (solo para el `Max-Age` de su cookie). */
  accessTtlSeconds: number;
  /** Vida de una invitacion (dias). El diseño no la fija. */
  invitationTtlDays: number;
  /** Vida del token de recuperacion (T8: 30 minutos). */
  passwordResetTtlMs: number;
  /** Vida del desafio de 2FA (cookie de vida corta). */
  challengeTtlSeconds: number;
  /** Intentos de codigo TOTP por usuario y ventana. */
  twoFactorMaxAttempts: number;
  twoFactorWindowMs: number;
  /** Pasos de 30 s tolerados a cada lado del actual (minimo posible: 1). */
  totpWindow: number;
  /** Origenes que pueden llamar a los endpoints que leen cookies (el resto: 403). */
  allowedOrigins: readonly string[];
  /** Duracion minima de `POST /auth/password/forgot` (tiempo parejo exista o no la cuenta). */
  forgotMinDurationMs: number;
  /** Costo de bcrypt. En produccion siempre `BCRYPT_COST` (12); las pruebas pueden bajarlo. */
  bcryptCost: number;
}

export const DEFAULT_AUTH_CONFIG: AuthConfig = {
  loginMaxAttempts: 10,
  loginWindowMs: 15 * 60 * 1000,
  loginIpMaxAttempts: 100,
  refreshTtlDays: 30,
  accessTtlSeconds: 900,
  invitationTtlDays: 7,
  passwordResetTtlMs: 30 * 60 * 1000,
  challengeTtlSeconds: 300,
  twoFactorMaxAttempts: 5,
  twoFactorWindowMs: 5 * 60 * 1000,
  totpWindow: 1,
  allowedOrigins: [],
  forgotMinDurationMs: 300,
  bcryptCost: BCRYPT_COST,
};

export function resolveAuthConfig(overrides: Partial<AuthConfig> = {}): AuthConfig {
  const config = { ...DEFAULT_AUTH_CONFIG, ...overrides };
  if (config.bcryptCost < 4 || config.bcryptCost > 15) {
    throw new RangeError("bcryptCost fuera de rango");
  }
  if (config.totpWindow < 1 || config.totpWindow > 2) {
    throw new RangeError("totpWindow debe ser 1 o 2");
  }
  return config;
}

/** Scopes de los contadores (`LoginRateLimit`): los comparten las rutas y el servicio. */
export const SCOPES = {
  loginIp: "auth:login:ip",
  loginEmail: "auth:login:email",
  twoFactorIp: "auth:2fa:ip",
  twoFactorUser: "auth:2fa:user",
  refreshIp: "auth:refresh:ip",
  logoutIp: "auth:logout:ip",
  invitationIp: "auth:invitation:ip",
  forgotIp: "auth:forgot:ip",
  forgotEmail: "auth:forgot:email",
  resetIp: "auth:reset:ip",
  totpUsed: "auth:totp:used",
} as const;
