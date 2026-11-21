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
  /**
   * Piso de `POST /auth/password/forgot` (tiempo parejo exista o no la cuenta). Holgado a proposito (>= 300 ms
   * en produccion): el p99 del camino real solo lo sube, y con pocas muestras manda el piso.
   */
  forgotMinDurationMs: number;
  /** Costo de bcrypt. En produccion siempre `BCRYPT_COST` (12); las pruebas pueden bajarlo. */
  bcryptCost: number;
  /** Tope de `forgot` (ms) del relleno adaptativo: el relleno sigue al p99 medido pero nunca lo supera. */
  forgotMaxDurationMs: number;
  /**
   * M1: un refresh ya rotado que se presenta de nuevo dentro de esta ventana (segundos) es una carrera
   * legitima (dos pedidos simultaneos del mismo navegador): 401 sin revocar la sesion. Fuera de ella es
   * reutilizacion (posible robo) y revoca la familia. 0 = sin gracia.
   */
  refreshReuseGraceSeconds: number;
  /**
   * D21.1 · fallos de codigo TOTP ACUMULADOS (sin ventana y sin reinicio salvo un 2FA exitoso) a partir de los
   * cuales se bloquea el 2FA del usuario.
   */
  twoFactorMaxFailures: number;
  /** D21.1 · primer bloqueo (al llegar a `twoFactorMaxFailures` fallos): 1 h. */
  twoFactorLockFirstMs: number;
  /** D21.1 · bloqueos siguientes (cualquier fallo con el contador ya en o sobre el umbral): 24 h. */
  twoFactorLockRepeatMs: number;
  /** M7: invitaciones por hora por inmobiliaria y por usuario que invita, y tope de pendientes. */
  invitePerTenantPerHour: number;
  invitePerUserPerHour: number;
  maxPendingInvitations: number;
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
  forgotMinDurationMs: 500,
  bcryptCost: BCRYPT_COST,
  forgotMaxDurationMs: 2_000,
  refreshReuseGraceSeconds: 10,
  twoFactorMaxFailures: 10,
  twoFactorLockFirstMs: 60 * 60 * 1000,
  twoFactorLockRepeatMs: 24 * 60 * 60 * 1000,
  invitePerTenantPerHour: 30,
  invitePerUserPerHour: 15,
  maxPendingInvitations: 50,
};

export function resolveAuthConfig(overrides: Partial<AuthConfig> = {}): AuthConfig {
  const config = { ...DEFAULT_AUTH_CONFIG, ...overrides };
  if (config.bcryptCost < 4 || config.bcryptCost > 15) {
    throw new RangeError("bcryptCost fuera de rango");
  }
  if (config.totpWindow < 1 || config.totpWindow > 2) {
    throw new RangeError("totpWindow debe ser 1 o 2");
  }
  if (config.refreshReuseGraceSeconds < 0 || config.refreshReuseGraceSeconds > 60) {
    throw new RangeError("refreshReuseGraceSeconds fuera de rango (0 a 60)");
  }
  for (const key of [
    "twoFactorMaxFailures",
    "twoFactorLockFirstMs",
    "twoFactorLockRepeatMs",
    "invitePerTenantPerHour",
    "invitePerUserPerHour",
    "maxPendingInvitations",
  ] as const) {
    if (!Number.isInteger(config[key]) || config[key] < 1) {
      throw new RangeError(`${key} debe ser un entero positivo`);
    }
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
  /** Nonce del desafio de 2FA ya consumido (un solo uso). */
  twoFactorNonce: "auth:2fa:nonce",
  /** Fallos de codigo TOTP acumulados por usuario (contador persistente: solo un 2FA exitoso lo reinicia). */
  twoFactorFailures: "auth:2fa:failures",
  /**
   * Bloqueo del 2FA de un usuario: una fila por bloqueo (`windowStart` = instante en que empezo; `attempts` =
   * nivel: 1 = primer bloqueo, 2 = repetido).
   */
  twoFactorLock: "auth:2fa:lock",
  /** D28 · limites por IP de las rutas de Google y nonce del ticket de traspaso ya consumido (un solo uso). */
  providersIp: "auth:providers:ip",
  googleStartIp: "auth:google:start:ip",
  googleCallbackIp: "auth:google:callback:ip",
  googleExchangeIp: "auth:google:exchange:ip",
  googleTicketNonce: "auth:google:ticket:nonce",
  inviteTenant: "tenant:invite:tenant",
  inviteUser: "tenant:invite:user",
} as const;
