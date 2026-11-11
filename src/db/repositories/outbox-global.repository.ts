import type { OutboxJobType } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { withSystemContext } from "../../shared/tenancy/index.js";

/**
 * Acceso del worker a las alertas globales de `OutboxJob` (`tenantId` nulo, `admin_alert`).
 *
 * Segunda ampliacion de D20 (migracion 010): el contexto `system` lee y actualiza SOLO esas filas, y las
 * politicas de RLS son la barrera (el guard del ORM no admite a `system` sobre modelos de tenant). Cada
 * operacion abre su propia transaccion `system`; todas las sentencias filtran `"tenantId" IS NULL`.
 */
export interface GlobalJobRow {
  id: string;
  type: OutboxJobType;
  payload: Record<string, unknown>;
  idempotencyKey: string;
  /** Intentos ya consumidos, incluido el que se acaba de reservar. */
  attempts: number;
}

export type GlobalClaim =
  | { kind: "job"; job: GlobalJobRow }
  /** La reserva vencio con los intentos agotados: se cerro como `failed` sin ejecutarlo. */
  | { kind: "exhausted" }
  | { kind: "empty" };

export interface GlobalSettleValues {
  status: "done" | "failed" | null;
  nextRunAt: Date | null;
  lastError: string | null;
}

export interface OutboxGlobalRepository {
  /**
   * Reserva UN job: `FOR UPDATE SKIP LOCKED`, suma un intento y corre `nextRunAt` a `leaseUntil`.
   * Si ya no le quedan intentos, lo cierra como `failed` con `exhaustedError`.
   */
  claimNext(input: {
    now: Date;
    leaseUntil: Date;
    maxAttempts: number;
    exhaustedError: string;
  }): Promise<GlobalClaim>;
  /** Cierra o reprograma la fila SOLO si sigue reservada con ese numero de intento. Devuelve filas afectadas. */
  settle(input: {
    id: string;
    attempts: number;
    values: GlobalSettleValues;
    now: Date;
  }): Promise<number>;
  /** Devuelve la reserva sin consumir el intento (el handler no llego a ejecutarse). */
  release(input: { id: string; attempts: number; now: Date }): Promise<number>;
}

function affected(meta: unknown): number {
  return (meta as { rowCount?: number } | undefined)?.rowCount ?? 0;
}

export function createOutboxGlobalRepository(sequelize: Sequelize): OutboxGlobalRepository {
  return {
    claimNext({ now, leaseUntil, maxAttempts, exhaustedError }) {
      return withSystemContext(sequelize, async ({ transaction }): Promise<GlobalClaim> => {
        const rows = await sequelize.query<{
          id: string;
          type: OutboxJobType;
          payload: Record<string, unknown>;
          idempotencyKey: string;
          attempts: number;
        }>(
          `SELECT "id", "type", "payload", "idempotencyKey", "attempts" FROM "OutboxJob"
           WHERE "tenantId" IS NULL AND "type" = 'admin_alert' AND "status" = 'pending'
             AND "nextRunAt" <= $1
           ORDER BY "nextRunAt" ASC, "id" ASC
           LIMIT 1
           FOR UPDATE SKIP LOCKED`,
          { bind: [now], type: QueryTypes.SELECT, transaction },
        );
        const row = rows[0];
        if (!row) return { kind: "empty" };
        if (row.attempts >= maxAttempts) {
          await sequelize.query(
            `UPDATE "OutboxJob" SET "status" = 'failed', "lastError" = $2, "updatedAt" = $3
             WHERE "id" = $1 AND "tenantId" IS NULL`,
            { bind: [row.id, exhaustedError, now], transaction },
          );
          return { kind: "exhausted" };
        }
        await sequelize.query(
          `UPDATE "OutboxJob" SET "attempts" = "attempts" + 1, "nextRunAt" = $2, "updatedAt" = $3
           WHERE "id" = $1 AND "tenantId" IS NULL`,
          { bind: [row.id, leaseUntil, now], transaction },
        );
        return { kind: "job", job: { ...row, attempts: row.attempts + 1 } };
      });
    },

    settle({ id, attempts, values, now }) {
      return withSystemContext(sequelize, async ({ transaction }) => {
        const [, meta] = await sequelize.query(
          `UPDATE "OutboxJob" SET
             "status" = COALESCE($3, "status"),
             "nextRunAt" = COALESCE($4, "nextRunAt"),
             "lastError" = $5,
             "updatedAt" = $6
           WHERE "id" = $1 AND "tenantId" IS NULL AND "status" = 'pending' AND "attempts" = $2`,
          {
            bind: [id, attempts, values.status, values.nextRunAt, values.lastError, now],
            transaction,
          },
        );
        return affected(meta);
      });
    },

    release({ id, attempts, now }) {
      return withSystemContext(sequelize, async ({ transaction }) => {
        const [, meta] = await sequelize.query(
          `UPDATE "OutboxJob" SET "attempts" = "attempts" - 1, "nextRunAt" = $3, "updatedAt" = $3
           WHERE "id" = $1 AND "tenantId" IS NULL AND "status" = 'pending' AND "attempts" = $2`,
          { bind: [id, attempts, now], transaction },
        );
        return affected(meta);
      });
    },
  };
}
