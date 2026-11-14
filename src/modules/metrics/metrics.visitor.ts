import { createHash, createHmac } from "node:crypto";
import { isIP } from "node:net";
import type { DayKey } from "@smartprop/shared";

/**
 * Identidad diaria del visitante (D3, "Privacidad"): `sha256(IP + user-agent + tenantId + sal diaria)`,
 * calculada EN MEMORIA en la API. La IP y el user-agent llegan firmados desde el servidor del sitio, se usan
 * para este hash y se descartan: no se guardan, no se loguean, no viajan al outbox. Sin cookies ni storage.
 *
 * La sal es distinta cada dia UTC, asi que el mismo visitante tiene otro hash manana (los unicos son POR DIA,
 * decision de D3). Se DERIVA de un secreto de entorno (`HMAC(secreto, dia)`) en lugar de generarse al azar por
 * proceso: la API corre en varias replicas y todas deben calcular el MISMO hash para el mismo visitante (si no,
 * la deduplicacion y los unicos se rompen entre replicas). Limite conocido (ver el reporte de M6-02): quien
 * tenga el secreto puede recalcular la sal de un dia pasado; D3 dice que la sal "se descarta a las 24 h". La
 * interfaz permite cambiar la fuente (una tabla de sales con borrado a las 24 h) sin tocar el resto.
 */
export interface DailySaltProvider {
  /** Sal del dia UTC `day`. */
  saltFor(day: DayKey): string;
}

export class HmacDailySaltProvider implements DailySaltProvider {
  constructor(private readonly secret: string) {
    if (secret.length < 32)
      throw new Error("El secreto de la sal diaria debe tener 32+ caracteres");
  }

  saltFor(day: DayKey): string {
    return createHmac("sha256", this.secret)
      .update(`smartprop:visitor-salt:v1:${day}`)
      .digest("hex");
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
