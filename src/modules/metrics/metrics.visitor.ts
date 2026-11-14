import { createHash, randomBytes } from "node:crypto";
import { isIP } from "node:net";
import { addDays, type DayKey } from "@smartprop/shared";
import type { DailySaltRepository } from "../../db/repositories/daily-salt.repository.js";

/**
 * Identidad diaria del visitante (D3, "Privacidad"): `sha256(IP + user-agent + tenantId + sal diaria)`,
 * calculada EN MEMORIA en la API. La IP y el user-agent llegan firmados desde el servidor del sitio, se usan
 * para este hash y se descartan: no se guardan, no se loguean, no viajan al outbox. Sin cookies ni storage.
 *
 * La sal es ALEATORIA (32 bytes), una por dia UTC, guardada en `DailySalt` para que todas las replicas usen la
 * misma. Se crea con `INSERT ... ON CONFLICT DO NOTHING` y se cachea en memoria; al estrenar un dia nuevo se
 * borran las de mas de 48 h (queda hoy y ayer). Pasado eso la sal no existe en ningun lado: el hash de ese dia
 * ya no se puede reconstruir desde una IP. Los unicos son POR DIA (decision de D3).
 */
export interface DailySaltProvider {
  /** Sal del dia UTC `day`. */
  saltFor(day: DayKey): Promise<string>;
}

export class DbDailySaltProvider implements DailySaltProvider {
  private readonly cache = new Map<DayKey, Promise<string>>();
  private newestDay: DayKey | null = null;

  constructor(private readonly repository: DailySaltRepository) {}

  saltFor(day: DayKey): Promise<string> {
    const cached = this.cache.get(day);
    if (cached) return cached;
    const pending = this.repository.getOrCreate(day, randomBytes(32).toString("hex"));
    this.cache.set(day, pending);
    pending.then(
      () => this.afterCreate(day),
      // Un fallo no se cachea: el proximo pedido reintenta.
      () => {
        if (this.cache.get(day) === pending) this.cache.delete(day);
      },
    );
    return pending;
  }

  /** Al ver un dia mas nuevo que cualquiera conocido: borra las sales de antes de ayer (y las saca del cache). */
  private afterCreate(day: DayKey): void {
    if (this.newestDay !== null && day <= this.newestDay) return;
    this.newestDay = day;
    const keepFrom = addDays(day, -1);
    for (const known of this.cache.keys()) if (known < keepFrom) this.cache.delete(known);
    // Mejor esfuerzo: la limpieza se reintenta cuando llegue el dia siguiente y nunca frena la ingesta.
    this.repository.deleteBefore(keepFrom).catch(() => undefined);
  }
}

export interface VisitorHashInput {
  ip: string;
  userAgent: string;
  tenantId: string;
  salt: string;
}

/** Hash diario del visitante (64 hex). Los campos se separan con NUL para que no haya colisiones por concatenacion. */
export function visitorDayHash(input: VisitorHashInput): string {
  return createHash("sha256")
    .update([input.ip, input.userAgent, input.tenantId.toLowerCase(), input.salt].join("\u0000"))
    .digest("hex");
}

/** `true` si `value` es una IP (v4 o v6) bien formada. Se valida para no calcular el hash de basura. */
export function isValidClientIp(value: string | undefined): value is string {
  return typeof value === "string" && value.length <= 45 && isIP(value) !== 0;
}
