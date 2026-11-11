import { QueryTypes, type Sequelize, type Transaction } from "sequelize";
import {
  getContext,
  runWithContext,
  TenancyError,
  type ContextKind,
  type TenancyContext,
} from "./context.js";

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: unknown): value is string {
  return typeof value === "string" && UUID_REGEX.test(value);
}

/** Valores validos de `app.role`: los fija solo este modulo, nunca un dato del request. */
const ROLE_BY_KIND: Record<ContextKind, string> = {
  tenant: "",
  system: "system",
  superadmin: "superadmin",
};

/**
 * Fija el contexto de la transaccion. Se usa `set_config(nombre, valor, true)` y no `SET LOCAL`
 * porque `SET` no admite parametros (habria que interpolar). El tercer argumento `true` equivale a
 * `SET LOCAL`: el valor se descarta al terminar la transaccion, asi que NO se filtra a la siguiente
 * request o job que reuse la misma conexion del pool (un `SET` comun quedaria pegado a la conexion).
 */
async function applyContext(
  sequelize: Sequelize,
  transaction: Transaction,
  kind: ContextKind,
  tenantId: string | null,
): Promise<void> {
  await sequelize.query(
    "SELECT set_config('app.tenant_id', $1, true), set_config('app.role', $2, true)",
    { bind: [tenantId ?? "", ROLE_BY_KIND[kind]], type: QueryTypes.SELECT, transaction },
  );
}

export interface OpenContext {
  readonly context: TenancyContext;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

/**
 * Abre la transaccion con su contexto ya fijado. El que llama debe terminarla con `commit` o
 * `rollback` (lo usan los helpers `with*Context` y el middleware de request). Una transaccion = un
 * solo contexto: no se anidan (un tenant por transaccion).
 */
export async function openContext(
  sequelize: Sequelize,
  kind: ContextKind,
  tenantId: string | null,
): Promise<OpenContext> {
  if (getContext()) {
    throw new TenancyError("Ya hay un contexto activo: un tenant por transaccion, no se anidan");
  }
  if (tenantId !== null && !isUuid(tenantId)) {
    throw new TenancyError("tenantId invalido");
  }
  if (kind === "tenant" && tenantId === null) {
    throw new TenancyError("El contexto de tenant exige tenantId");
  }
  const transaction = await sequelize.transaction();
  try {
    await applyContext(sequelize, transaction, kind, tenantId);
  } catch (error) {
    await transaction.rollback().catch(() => undefined);
    throw error;
  }
  return {
    context: { kind, tenantId, transaction },
    commit: () => transaction.commit(),
    rollback: () => transaction.rollback(),
  };
}

async function run<T>(
  sequelize: Sequelize,
  kind: ContextKind,
  tenantId: string | null,
  fn: (context: TenancyContext) => Promise<T>,
): Promise<T> {
  const open = await openContext(sequelize, kind, tenantId);
  try {
    const result = await runWithContext(open.context, () => fn(open.context));
    await open.commit();
    return result;
  } catch (error) {
    await open.rollback().catch(() => undefined);
    throw error;
  }
}

/** Request o job que trabaja sobre UN tenant. Commit si `fn` termina; rollback si lanza. */
export function withTenantContext<T>(
  sequelize: Sequelize,
  tenantId: string,
  fn: (context: TenancyContext) => Promise<T>,
): Promise<T> {
  if (!isUuid(tenantId)) return Promise.reject(new TenancyError("tenantId invalido"));
  return run(sequelize, "tenant", tenantId, fn);
}

/** Job del worker que lista tenants (D20). Sin acceso a datos de ningun tenant. */
export function withSystemContext<T>(
  sequelize: Sequelize,
  fn: (context: TenancyContext) => Promise<T>,
): Promise<T> {
  return run(sequelize, "system", null, fn);
}

/**
 * Backoffice (D20). Llamar SOLO despues de autenticar al superadmin con 2FA. Con `tenantId` opera
 * ademas bajo el aislamiento de ese tenant (por ejemplo, para registrar su `AuditLog`).
 */
export function withSuperadminContext<T>(
  sequelize: Sequelize,
  fn: (context: TenancyContext) => Promise<T>,
  options: { tenantId?: string } = {},
): Promise<T> {
  return run(sequelize, "superadmin", options.tenantId ?? null, fn);
}
