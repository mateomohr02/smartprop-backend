/**
 * Enums propios de la capa de datos que `@smartprop/shared` todavia no define.
 * TODO(orquestador): moverlos a `packages/shared` (regla: enums de dominio definidos una sola vez).
 */
export const ERROR_LOG_STATUSES = ["open", "resolved"] as const;
export type ErrorLogStatus = (typeof ERROR_LOG_STATUSES)[number];

/** Origen del error registrado (arquitectura.md, "Registro de errores nativo"). */
export const ERROR_LOG_SOURCES = ["api", "site", "panel"] as const;
export type ErrorLogSource = (typeof ERROR_LOG_SOURCES)[number];
