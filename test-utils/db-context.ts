import type { Client } from "pg";
import { QueryTypes, type Sequelize, type Transaction } from "sequelize";
import { expect } from "vitest";

export interface RawContext {
  tenantId?: string;
  role?: "system" | "superadmin";
  userId?: string;
  auditTenantId?: string;
  /** Solo `system` (D24): id de la suscripcion en el proveedor de cobro (`app.provider_subscription_id`). */
  providerSubscriptionId?: string;
  /** Solo `system` (D43): id de un `Charge` (`app.charge_id`). */
  chargeId?: string;
  /** Solo contexto de tenant (D43, migracion 059): lo fija el codigo que aplica pagos (`app.payment_writer`). */
  paymentWriter?: boolean;
}

/**
 * Ejecuta `fn` en una transaccion de un cliente `app` con `app.tenant_id` / `app.role` fijados como lo
 * hacen los helpers de produccion (`set_config(..., true)` = SET LOCAL). Siempre termina en ROLLBACK:
 * las pruebas de aislamiento no dejan estado. Sin `ctx`, no fija nada (SEC-10).
 */
export async function inContext<T>(
  client: Client,
  ctx: RawContext | null,
  fn: (client: Client) => Promise<T>,
): Promise<T> {
  await client.query("BEGIN");
  try {
    if (ctx) {
      await client.query(
        `SELECT set_config('app.tenant_id', $1, true), set_config('app.role', $2, true),
                set_config('app.user_id', $3, true), set_config('app.audit_tenant_id', $4, true),
                set_config('app.provider_subscription_id', $5, true),
                set_config('app.charge_id', $6, true),
                set_config('app.payment_writer', $7, true)`,
        [
          ctx.tenantId ?? "",
          ctx.role ?? "",
          ctx.userId ?? "",
          ctx.auditTenantId ?? "",
          ctx.providerSubscriptionId ?? "",
          ctx.chargeId ?? "",
          ctx.paymentWriter ? "on" : "",
        ],
      );
    }
    return await fn(client);
  } finally {
    await client.query("ROLLBACK");
  }
}

/** SELECT tipado sobre una instancia Sequelize (normalmente dentro de la transaccion de un contexto). */
export async function selectRows<T extends object>(
  sequelize: Sequelize,
  sql: string,
  options: { bind?: unknown[]; transaction?: Transaction } = {},
): Promise<T[]> {
  return sequelize.query<T>(sql, { ...options, type: QueryTypes.SELECT });
}

/** Sentencia de escritura: devuelve las filas afectadas. */
export async function execRowCount(
  sequelize: Sequelize,
  sql: string,
  options: { bind?: unknown[]; transaction?: Transaction } = {},
): Promise<number> {
  const [, meta] = await sequelize.query(sql, options);
  return (meta as { rowCount: number }).rowCount;
}

/** Cantidad de filas visibles de una tabla (el nombre sale de listas fijas de la prueba, no de input). */
export async function countRows(client: Client, table: string, where = "true"): Promise<number> {
  const { rows } = await client.query<{ n: string }>(
    `SELECT count(*) AS n FROM "${table}" WHERE ${where}`,
  );
  return Number(rows[0]!.n);
}

/** Verifica que la operacion falle con un codigo SQLSTATE concreto (42501 = permiso o RLS denegado). */
export async function expectSqlState(operation: Promise<unknown>, code: string): Promise<void> {
  let caught: { code?: string; message?: string } | undefined;
  try {
    await operation;
  } catch (error) {
    caught = error as { code?: string; message?: string };
  }
  expect(caught, `se esperaba el error SQLSTATE ${code}`).toBeDefined();
  expect(caught?.code, caught?.message).toBe(code);
}
