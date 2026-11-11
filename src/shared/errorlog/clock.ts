import { SystemClock, type Clock } from "../clock/index.js";

/**
 * Un solo `Clock` en todo el proyecto: la interfaz vive en `shared/clock`. Este modulo la reexporta y
 * conserva `systemClock` (instancia de produccion) para los consumidores existentes.
 */
export type { Clock };
export const systemClock: Clock = new SystemClock();
