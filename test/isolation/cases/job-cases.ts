import { OUTBOX_JOB_TYPES, type OutboxJobType } from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { tenantColumnTables } from "../../../src/db/tenant-models.js";
import type { JobContext, JobHandler } from "../../../src/shared/outbox/index.js";
import { withTenantContext } from "../../../src/shared/tenancy/index.js";
import { selectRows } from "../../../test-utils/db-context.js";
import type { IsolationWorld } from "../../../test-utils/isolation-world.js";
import type { Clock } from "../../../src/shared/clock/index.js";

/**
 * REGISTRO DE COBERTURA DE JOBS (SEC-09 y SEC-12).
 *
 * Cada tipo de job del outbox (`OUTBOX_JOB_TYPES`, en `packages/shared`) y cada cron que la app registre
 * necesita una entrada aca. La suite corre el job para el tenant A con datos de B presentes y verifica que
 * B no cambio. Un tipo o cron registrado sin entrada hace FALLAR `pnpm test:isolation`.
 *
 * Mientras un handler no exista, su entrada usa un handler de REFERENCIA (`referenceHandler`): hace lo que
 * hara cualquier handler real (abre `withTenantContext(job.tenantId)` y lee/escribe) y registra lo que
 * ve. Cuando el hito que implementa el handler lo agregue, reemplace `handler` por el real (importado de
 * `src/`) para que la suite pruebe el codigo de verdad.
 */

export interface JobObservation {
  jobId: string;
  jobTenantId: string | null;
  /** `tenantId` de todas las filas de tenant que el handler pudo ver. */
  seenTenantIds: string[];
  /** Filas de OTRO tenant que el handler logro modificar (debe ser 0). */
  crossTenantWrites: number;
}

export interface JobCase {
  /** Que hace el job (para el reporte). */
  description: string;
  /** Construye el handler a probar. `observe` recibe lo que el handler vio (solo el de referencia lo usa). */
  handler: (world: IsolationWorld, observe: (observation: JobObservation) => void) => JobHandler;
  /** Los jobs globales (sin tenant) solo existen para `admin_alert`. */
  hasGlobalJobs?: boolean;
}

/** Handler de referencia: el patron que debe seguir un handler real (un tenant por transaccion). */
export function referenceHandler(
  sequelize: Sequelize,
  allTenantIds: () => string[],
  observe: (observation: JobObservation) => void,
): JobHandler {
  return async (job: JobContext) => {
    const observation: JobObservation = {
      jobId: job.id,
      jobTenantId: job.tenantId,
      seenTenantIds: [],
      crossTenantWrites: 0,
    };
    if (job.tenantId !== null) {
      await withTenantContext(sequelize, job.tenantId, async ({ transaction }) => {
        const seen = new Set<string>();
        for (const table of tenantColumnTables()) {
          const rows = await selectRows<{ tenantId: string | null }>(
            sequelize,
            `SELECT DISTINCT "tenantId" FROM "${table}"`,
            { transaction },
          );
          for (const row of rows) if (row.tenantId) seen.add(row.tenantId);
        }
        observation.seenTenantIds = [...seen];
        for (const other of allTenantIds().filter((id) => id !== job.tenantId)) {
          const [, meta] = await sequelize.query(
            `UPDATE "User" SET "name" = "name" WHERE "tenantId" = $1`,
            { bind: [other], transaction },
          );
          observation.crossTenantWrites += (meta as { rowCount: number }).rowCount;
        }
      });
    } else {
      // Job global (sin tenant): corre sin contexto de tenant y no debe ver ninguna fila de tenant.
      const seen = new Set<string>();
      for (const table of tenantColumnTables()) {
        const rows = await selectRows<{ tenantId: string | null }>(
          sequelize,
          `SELECT DISTINCT "tenantId" FROM "${table}" WHERE "tenantId" IS NOT NULL`,
        );
        for (const row of rows) if (row.tenantId) seen.add(row.tenantId);
      }
      observation.seenTenantIds = [...seen];
    }
    observe(observation);
  };
}

const reference = (description: string, hasGlobalJobs = false): JobCase => ({
  description,
  hasGlobalJobs,
  handler: (world, observe) =>
    referenceHandler(world.sequelize, () => [world.seed.a.id, world.seed.b.id], observe),
});

/** Un tipo nuevo en `OUTBOX_JOB_TYPES` rompe la compilacion hasta que se agregue aca (Record exhaustivo). */
export const OUTBOX_JOB_CASES: Record<OutboxJobType, JobCase> = {
  email: reference("Envio de emails desde el dominio del tenant (TODO: handler real, M5)."),
  revalidate: reference("Revalidacion del sitio del tenant (TODO: handler real, M4/M9)."),
  admin_alert: reference("Alerta al superadmin; puede ser global (TODO: handler real, M9).", true),
};

/** Tipos de job que la suite exige cubrir. */
export const REQUIRED_JOB_TYPES: readonly string[] = OUTBOX_JOB_TYPES;

export interface CronCase {
  description: string;
  /** Corre el cron SOLO para `tenantIds` (el contrato: un cron recorre tenants con system + una transaccion por tenant). */
  run: (world: IsolationWorld, clock: Clock, tenantIds: readonly string[]) => Promise<void>;
}

/**
 * Crons registrados con `cronTask("nombre", ...)`. Hoy no hay ninguno; cuando un hito agregue uno, debe
 * agregar aca su caso (la suite lo exige).
 */
export const CRON_CASES: Record<string, CronCase> = {};
