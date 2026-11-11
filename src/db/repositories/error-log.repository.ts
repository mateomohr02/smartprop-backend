import type { ErrorLogStatus, ErrorSource } from "@smartprop/shared";
import { QueryTypes, type Sequelize, type Transaction } from "sequelize";

export interface NewErrorLogRow {
  fingerprint: string;
  source: ErrorSource;
  errorType: string;
  message: string;
  stack: string | null;
  route: string | null;
  method: string | null;
  tenantId: string | null;
  userId: string | null;
  browser: string | null;
  release: string | null;
  /** Instante (del `Clock`) de alta: `firstSeenAt`, `lastSeenAt` y primer aviso. */
  now: Date;
}

export interface ExistingErrorLogRow {
  id: string;
  status: ErrorLogStatus;
  lastAlertedAt: Date | null;
}

/** Operaciones de `ErrorLog` dentro de una transaccion con el contexto ya fijado. */
export interface ErrorLogTx {
  /**
   * `INSERT ... ON CONFLICT DO NOTHING`. Devuelve `true` si inserto. Sin destino de conflicto a
   * proposito: con `ON CONSTRAINT ...` Postgres exige ademas la politica de SELECT sobre la fila en
   * conflicto y el rol `system` (solo INSERT, ampliacion de D20) fallaria con 42501.
   */
  insertIgnoreDuplicate(row: NewErrorLogRow): Promise<boolean>;
  /** Fila existente del tenant con su `status` y ultimo aviso, bloqueada para actualizarla. */
  lockByFingerprint(tenantId: string, fingerprint: string): Promise<ExistingErrorLogRow | null>;
  bumpCounter(input: {
    id: string;
    tenantId: string;
    now: Date;
    markAlerted: boolean;
  }): Promise<void>;
}

export interface ErrorLogRepository {
  /**
   * Abre una transaccion PROPIA (nunca la del request, que termina en ROLLBACK ante un 5xx) con el
   * contexto de tenant (`tenantId`) o `system` (sin tenant: solo puede INSERTAR, ampliacion de D20).
   * RLS sigue activo: el rol `app` no tiene BYPASSRLS. Commit si `fn` termina; rollback si lanza.
   */
  withContext<T>(tenantId: string | null, fn: (tx: ErrorLogTx) => Promise<T>): Promise<T>;
}

/** Sequelize devuelve el conteo como numero en los INSERT y como `{ rowCount }` en el resto. */
function affectedRows(meta: unknown): number {
  if (typeof meta === "number") return meta;
  return (meta as { rowCount?: number } | undefined)?.rowCount ?? 0;
}

export function createErrorLogRepository(sequelize: Sequelize): ErrorLogRepository {
  function bind(transaction: Transaction): ErrorLogTx {
    return {
      async insertIgnoreDuplicate(row) {
        const [, meta] = await sequelize.query(
          `INSERT INTO "ErrorLog"
             ("fingerprint","source","errorType","message","stack","route","method","tenantId","userId",
              "browser","release","count","status","firstSeenAt","lastSeenAt","lastAlertedAt","createdAt","updatedAt")
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1,'open',$12,$12,$12,$12,$12)
           ON CONFLICT DO NOTHING`,
          {
            bind: [
              row.fingerprint,
              row.source,
              row.errorType,
              row.message,
              row.stack,
              row.route,
              row.method,
              row.tenantId,
              row.userId,
              row.browser,
              row.release,
              row.now,
            ],
            transaction,
          },
        );
        return affectedRows(meta) === 1;
      },

      async lockByFingerprint(tenantId, fingerprint) {
        const rows = await sequelize.query<ExistingErrorLogRow>(
          `SELECT "id","status","lastAlertedAt" FROM "ErrorLog"
           WHERE "tenantId" = $1 AND "fingerprint" = $2 FOR UPDATE`,
          { bind: [tenantId, fingerprint], type: QueryTypes.SELECT, transaction },
        );
        const row = rows[0];
        return row
          ? { ...row, lastAlertedAt: row.lastAlertedAt ? new Date(row.lastAlertedAt) : null }
          : null;
      },

      async bumpCounter({ id, tenantId, now, markAlerted }) {
        await sequelize.query(
          `UPDATE "ErrorLog"
           SET "count" = "count" + 1, "lastSeenAt" = $2, "updatedAt" = $2, "status" = 'open',
               "lastAlertedAt" = CASE WHEN $3::boolean THEN $2::timestamptz ELSE "lastAlertedAt" END
           WHERE "id" = $1 AND "tenantId" = $4`,
          { bind: [id, now, markAlerted, tenantId], transaction },
        );
      },
    };
  }

  return {
    async withContext(tenantId, fn) {
      const transaction = await sequelize.transaction();
      try {
        await sequelize.query(
          `SELECT set_config('app.tenant_id', $1, true), set_config('app.role', $2, true),
                  set_config('app.user_id', '', true), set_config('app.audit_tenant_id', '', true)`,
          {
            bind: [tenantId ?? "", tenantId ? "" : "system"],
            type: QueryTypes.SELECT,
            transaction,
          },
        );
        const result = await fn(bind(transaction));
        await transaction.commit();
        return result;
      } catch (error) {
        await transaction.rollback().catch(() => undefined);
        throw error;
      }
    },
  };
}
