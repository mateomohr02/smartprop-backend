import type { DeviceType } from "@smartprop/shared";

/**
 * Dispositivo del visitante (dimension de `MetricSummary`, D3) derivado del user-agent. El user-agent se usa
 * solo para esto, para `isbot` y para el hash diario: nunca se guarda. Heuristica simple y conocida; un UA
 * ambiguo cae en `desktop`.
 */
const TABLET = /ipad|tablet|kindle|silk|playbook|(android(?!.*mobile))/i;
const MOBILE = /mobi|iphone|ipod|android|windows phone|blackberry|opera mini/i;

export function deviceFromUserAgent(userAgent: string): DeviceType {
  if (TABLET.test(userAgent)) return "tablet";
  if (MOBILE.test(userAgent)) return "mobile";
  return "desktop";
}
