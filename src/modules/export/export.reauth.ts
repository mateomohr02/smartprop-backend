import type { Sequelize } from "sequelize";
import { UserModel } from "../../db/models/user.model.js";
import type { Clock } from "../../shared/clock/index.js";
import { decodeBase32, matchTotp, totpAad, type Cipher } from "../../shared/crypto/index.js";
import { CodedError } from "../../shared/http/errors.js";
import { RateLimitedError, type RateLimiter } from "../../shared/ratelimit/index.js";
import {
  advanceTotpStep,
  runOutsideContext,
  withSuperadminContext,
} from "../../shared/tenancy/index.js";
import { writeAudit } from "../auth/audit.js";

/** Intentos de reautenticacion por superadmin y ventana (los mismos limites que el 2FA del login). */
export interface ReauthConfig {
  maxAttempts: number;
  windowMs: number;
  /** Pasos de 30 s tolerados a cada lado del actual. */
  totpWindow: number;
}

export interface ReauthDeps {
  sequelize: Sequelize;
  clock: Clock;
  cipher: Cipher;
  limiter: RateLimiter;
  config: ReauthConfig;
}

const SCOPE = "export:reauth:user";

/**
 * Reautenticacion con 2FA en CADA descarga de una exportacion (D25). Corre dentro del contexto del superadmin del request:
 *  1. limite de intentos por usuario (antes de mirar el codigo);
 *  2. el codigo TOTP debe coincidir y su paso debe ser MAYOR que el ultimo usado (compare-and-set atomico: un codigo ya usado,
 *     tambien el del login, no sirve; hay que esperar al codigo siguiente). Como todo el request es una transaccion, un
 *     pedido que despues falla (descargas agotadas, almacen caido) no consume el codigo.
 * Un codigo incorrecto responde 403 con un mensaje unico y deja un `AuditLog` (`export.download_denied`: solo ids y una
 * razon tecnica, nunca el codigo) en una transaccion propia, porque la del request hace rollback al fallar.
 */
export function createTotpReauth(deps: ReauthDeps) {
  const { sequelize, clock, cipher, limiter, config } = deps;

  async function denied(userId: string, tenantId: string, exportId: string, reason: string) {
    // FUERA del contexto del request: transaccion y conexion propias, que se confirman aunque la del request (un 4xx) revierta.
    await runOutsideContext(() =>
      withSuperadminContext(
        sequelize,
        () =>
          writeAudit({
            userId,
            entity: "DataExport",
            entityId: exportId,
            action: "export.download_denied",
            after: { tenantId, reason },
          }),
        { userId },
      ),
    );
    return new CodedError("Codigo de verificacion invalido", 403, "FORBIDDEN");
  }

  return {
    async verify(
      userId: string,
      code: string,
      target: { tenantId: string; exportId: string },
    ): Promise<void> {
      const attempt = await limiter.consume({
        scope: SCOPE,
        value: userId,
        limit: config.maxAttempts,
        windowMs: config.windowMs,
      });
      if (!attempt.allowed) throw new RateLimitedError(attempt.retryAfter);

      const user = await UserModel.findOne({ where: { id: userId } });
      if (user?.role !== "superadmin" || !user.isActive || !user.totpSecretEnc) {
        throw await denied(userId, target.tenantId, target.exportId, "no_second_factor");
      }
      const secret = decodeBase32(cipher.decrypt(user.totpSecretEnc, totpAad(user.id)));
      const step = matchTotp(secret, code, clock.now().getTime(), config.totpWindow);
      if (step === null)
        throw await denied(userId, target.tenantId, target.exportId, "invalid_code");
      if (!(await advanceTotpStep(sequelize, user.id, step))) {
        throw await denied(userId, target.tenantId, target.exportId, "code_reused");
      }
    },
  };
}

export type TotpReauth = ReturnType<typeof createTotpReauth>;
