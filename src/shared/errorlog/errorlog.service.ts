import type { ErrorLogStatus, ErrorSource } from "@smartprop/shared";
import type { Logger } from "pino";
import type { Sequelize } from "sequelize";
import {
  createErrorLogRepository,
  type ErrorLogRepository,
  type NewErrorLogRow,
} from "../../db/repositories/error-log.repository.js";
import { type Clock, systemClock } from "./clock.js";
import { computeFingerprint, normalizeRoute } from "./fingerprint.js";
import { scrubStack, scrubText } from "./scrubber.js";

/** Como maximo un aviso por fingerprint por hora (arquitectura.md, "Registro de errores nativo"). */
export const DEFAULT_ALERT_INTERVAL_MS = 60 * 60 * 1000;

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UNIQUE_VIOLATION = "23505";

export interface RecordErrorInput {
  source: ErrorSource;
  /** Nombre de la clase de error (`TypeError`, `SequelizeDatabaseError`...). */
  errorType: string;
  message: string;
  stack?: string | null;
  /** Ruta (idealmente el patron de Express, `/properties/:id`). Se normaliza igual. */
  route?: string | null;
  method?: string | null;
  /**
   * Tenant del error. Solo lo fijan llamadores de confianza (el contexto del request o la sesion);
   * nunca un dato del navegador. Sin tenant, el error se registra como evento global.
   */
  tenantId?: string | null;
  userId?: string | null;
  browser?: string | null;
  release?: string | null;
}

export interface RecordErrorResult {
  /** `false` si el registro fallo (nunca se propaga la excepcion). */
  recorded: boolean;
  /** Si hay que enviar el aviso (por outbox, tarea aparte): fingerprint nuevo o reaparecido. */
  shouldAlert: boolean;
}

export interface ErrorRecorder {
  recordError(input: RecordErrorInput): Promise<RecordErrorResult>;
}

export interface AlertDecisionInput {
  isNew: boolean;
  previousStatus: ErrorLogStatus | null;
  lastAlertedAt: Date | null;
  now: Date;
  intervalMs: number;
}

/**
 * Aviso solo cuando el fingerprint es nuevo o cuando uno resuelto vuelve a aparecer, y como maximo
 * uno por intervalo. Logica pura: el envio del email es de otra tarea (outbox).
 */
export function decideAlert(input: AlertDecisionInput): boolean {
  const { isNew, previousStatus, lastAlertedAt, now, intervalMs } = input;
  const reappeared = !isNew && previousStatus === "resolved";
  if (!isNew && !reappeared) return false;
  if (lastAlertedAt === null) return true;
  return now.getTime() - lastAlertedAt.getTime() >= intervalMs;
}

export interface ErrorLogServiceOptions {
  /** Conexion del rol `app`. Alternativa a `repository` (que usan las pruebas unitarias). */
  sequelize?: Sequelize;
  repository?: ErrorLogRepository;
  clock?: Clock;
  /** Solo recibe tipo de error y codigos: nunca mensajes ni datos. */
  logger?: Logger;
  alertIntervalMs?: number;
}

function clip(value: string | null | undefined, max: number): string | null {
  if (!value) return null;
  return value.length > max ? value.slice(0, max) : value;
}

function sanitizeErrorType(value: string): string {
  const cleaned = value.replace(/[^A-Za-z0-9_.$-]/g, "").slice(0, 100);
  return cleaned === "" ? "Error" : cleaned;
}

function sqlState(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const direct = (error as { code?: unknown }).code;
  if (typeof direct === "string") return direct;
  const parent = (error as { parent?: { code?: unknown } }).parent;
  return typeof parent?.code === "string" ? parent.code : undefined;
}

/**
 * Registro nativo de errores (arquitectura.md). Reglas:
 * - Escribe en su PROPIA transaccion (ver `ErrorLogRepository.withContext`), nunca en la del request: la
 *   del request termina en ROLLBACK ante un 5xx y se llevaria el registro.
 * - Con tenant: contexto de tenant (`app.tenant_id`); reincidencia = UPDATE del contador dentro de ese
 *   contexto (politica `tenant_isolation`).
 * - Sin tenant: contexto `system`, que solo puede INSERTAR filas sin tenant (ampliacion de D20). No
 *   hay SELECT ni UPDATE: la repeticion se resuelve con `ON CONFLICT DO NOTHING` sin devolver filas.
 * - Nunca lanza: un error al registrar un error no cambia la respuesta al cliente.
 */
export function createErrorLogService(options: ErrorLogServiceOptions): ErrorRecorder {
  const { logger } = options;
  const clock = options.clock ?? systemClock;
  const intervalMs = options.alertIntervalMs ?? DEFAULT_ALERT_INTERVAL_MS;
  const repository =
    options.repository ??
    (options.sequelize ? createErrorLogRepository(options.sequelize) : undefined);
  if (!repository) throw new Error("createErrorLogService requiere sequelize o repository");

  async function recordWithTenant(row: NewErrorLogRow, tenantId: string): Promise<boolean> {
    const { now } = row;
    return repository!.withContext(tenantId, async (tx) => {
      // Dos pasadas como maximo: si la fila desaparece (retencion) entre el INSERT y el SELECT, reintenta.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        if (await tx.insertIgnoreDuplicate(row)) {
          return decideAlert({
            isNew: true,
            previousStatus: null,
            lastAlertedAt: null,
            now,
            intervalMs,
          });
        }
        const existing = await tx.lockByFingerprint(tenantId, row.fingerprint);
        if (!existing) continue;
        const alert = decideAlert({
          isNew: false,
          previousStatus: existing.status,
          lastAlertedAt: existing.lastAlertedAt,
          now,
          intervalMs,
        });
        await tx.bumpCounter({ id: existing.id, tenantId, now, markAlerted: alert });
        return alert;
      }
      return false;
    });
  }

  async function recordGlobal(row: NewErrorLogRow): Promise<boolean> {
    try {
      return await repository!.withContext(null, async (tx) => {
        const inserted = await tx.insertIgnoreDuplicate(row);
        return decideAlert({
          isNew: inserted,
          previousStatus: null,
          lastAlertedAt: null,
          now: row.now,
          intervalMs,
        });
      });
    } catch (error) {
      // Una carrera entre dos inserciones iguales no es un fallo: el error ya esta registrado.
      if (sqlState(error) === UNIQUE_VIOLATION) return false;
      throw error;
    }
  }

  return {
    async recordError(input) {
      try {
        const now = clock.now();
        const errorType = sanitizeErrorType(input.errorType);
        const stack = input.stack ? scrubStack(input.stack) : null;
        const route = input.route ? normalizeRoute(scrubText(input.route, 300)) : null;
        const tenantId = input.tenantId && UUID_REGEX.test(input.tenantId) ? input.tenantId : null;
        const row: NewErrorLogRow = {
          fingerprint: computeFingerprint({ errorType, stack, route }),
          source: input.source,
          errorType,
          message: scrubText(input.message),
          stack,
          route,
          method: clip(input.method?.toUpperCase().replace(/[^A-Z]/g, ""), 10),
          tenantId,
          userId: input.userId && UUID_REGEX.test(input.userId) ? input.userId : null,
          browser: input.browser ? scrubText(input.browser, 300) : null,
          release: clip(input.release ? scrubText(input.release, 100) : null, 100),
          now,
        };
        const shouldAlert = tenantId
          ? await recordWithTenant(row, tenantId)
          : await recordGlobal(row);
        return { recorded: true, shouldAlert };
      } catch (error) {
        // Solo el tipo de error y el codigo SQL: nunca el mensaje (puede llevar datos).
        logger?.warn(
          {
            errorName: error instanceof Error ? error.name : "unknown",
            sqlState: sqlState(error),
          },
          "no se pudo registrar el error en ErrorLog",
        );
        return { recorded: false, shouldAlert: false };
      }
    },
  };
}
