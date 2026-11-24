import { PROVIDER_ID_REGEX } from "@smartprop/shared";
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

/** Datos extra del contexto superadmin (ver `withSuperadminContext`). */
export interface SuperadminOptions {
  /** Usuario superadmin ya autenticado con 2FA: habilita SOLO sus propias filas sin tenant. */
  userId?: string;
  /** Tenant sobre el que registra su `AuditLog`: lo consulta solo la politica de INSERT de AuditLog. */
  auditTenantId?: string;
}

/**
 * Fija el contexto de la transaccion. Se usa `set_config(nombre, valor, true)` y no `SET LOCAL`
 * porque `SET` no admite parametros (habria que interpolar). El tercer argumento `true` equivale a
 * `SET LOCAL`: el valor se descarta al terminar la transaccion, asi que NO se filtra a la siguiente
 * request o job que reuse la misma conexion del pool (un `SET` comun quedaria pegado a la conexion).
 */
async function applyContext(
  sequelize: Sequelize,
  transaction: Transaction,
  context: Omit<TenancyContext, "transaction">,
  providerSubscriptionId: string | null,
  chargeId: string | null,
  paymentWriter: boolean,
): Promise<void> {
  await sequelize.query(
    `SELECT set_config('app.tenant_id', $1, true), set_config('app.role', $2, true),
            set_config('app.user_id', $3, true), set_config('app.audit_tenant_id', $4, true),
            set_config('app.provider_subscription_id', $5, true),
            set_config('app.charge_id', $6, true),
            set_config('app.payment_writer', $7, true)`,
    {
      bind: [
        context.tenantId ?? "",
        ROLE_BY_KIND[context.kind],
        context.userId ?? "",
        context.auditTenantId ?? "",
        providerSubscriptionId ?? "",
        chargeId ?? "",
        paymentWriter ? "on" : "",
      ],
      type: QueryTypes.SELECT,
      transaction,
    },
  );
}

export interface OpenContext {
  readonly context: TenancyContext;
  commit(): Promise<void>;
  rollback(): Promise<void>;
}

export interface ContextSpec {
  kind: ContextKind;
  /** Solo el contexto `tenant` lo lleva. El superadmin y `system` nunca fijan `app.tenant_id`. */
  tenantId?: string;
  userId?: string;
  auditTenantId?: string;
  /**
   * Solo `system` (D24): id de la suscripcion en el proveedor de cobro. Habilita la lectura puntual de ESA fila de
   * `Subscription` (politica `system_provider_lookup`) para ubicar al tenant de un webhook; nada mas.
   */
  providerSubscriptionId?: string;
  /**
   * Solo `system` (D43, ampliacion de D20): id de un `Charge` (pago unico). Habilita la lectura puntual de ESA fila de `Charge`
   * (politica `system_charge_lookup`) para ubicar al tenant de un pago `chg:`; nada mas.
   */
  chargeId?: string;
  /**
   * Solo el contexto de `tenant` (D43, migracion 059): la transaccion la abre el codigo que APLICA pagos de Mercado Pago (webhook y
   * cron), unico autorizado a insertar o modificar un `Payment`. Fija `app.payment_writer = 'on'`, que exigen las politicas de
   * escritura de `Payment`. Un request del panel nunca lo fija. Ver `withPaymentWriterContext`.
   */
  paymentWriter?: boolean;
}

/**
 * Abre la transaccion con su contexto ya fijado. El que llama debe terminarla con `commit` o
 * `rollback` (lo usan los helpers `with*Context` y el middleware de request). Una transaccion = un
 * solo contexto: no se anidan (un tenant por transaccion).
 */
export async function openContext(sequelize: Sequelize, spec: ContextSpec): Promise<OpenContext> {
  if (getContext()) {
    throw new TenancyError("Ya hay un contexto activo: un tenant por transaccion, no se anidan");
  }
  const { kind } = spec;
  if (kind === "tenant" && !isUuid(spec.tenantId)) {
    throw new TenancyError("El contexto de tenant exige un tenantId valido");
  }
  if (kind !== "tenant" && spec.tenantId !== undefined) {
    throw new TenancyError("Solo el contexto de tenant fija app.tenant_id");
  }
  for (const value of [spec.userId, spec.auditTenantId]) {
    if (value !== undefined && !isUuid(value)) throw new TenancyError("identificador invalido");
  }
  if (kind !== "superadmin" && (spec.userId !== undefined || spec.auditTenantId !== undefined)) {
    throw new TenancyError("userId y auditTenantId son solo del contexto superadmin");
  }
  if (spec.providerSubscriptionId !== undefined) {
    if (kind !== "system") {
      throw new TenancyError("providerSubscriptionId es solo del contexto system");
    }
    if (!PROVIDER_ID_REGEX.test(spec.providerSubscriptionId)) {
      throw new TenancyError("identificador del proveedor invalido");
    }
  }

  if (spec.chargeId !== undefined) {
    if (kind !== "system") throw new TenancyError("chargeId es solo del contexto system");
    if (!isUuid(spec.chargeId)) throw new TenancyError("identificador invalido");
  }

  if (spec.paymentWriter === true && kind !== "tenant") {
    throw new TenancyError("paymentWriter es solo del contexto de tenant");
  }

  const base = {
    kind,
    tenantId: spec.tenantId ?? null,
    userId: spec.userId ?? null,
    auditTenantId: spec.auditTenantId ?? null,
  };
  const transaction = await sequelize.transaction();
  try {
    await applyContext(
      sequelize,
      transaction,
      base,
      spec.providerSubscriptionId ?? null,
      spec.chargeId ?? null,
      spec.paymentWriter === true,
    );
  } catch (error) {
    await transaction.rollback().catch(() => undefined);
    throw error;
  }
  return {
    context: { ...base, transaction },
    commit: () => transaction.commit(),
    rollback: () => transaction.rollback(),
  };
}

async function run<T>(
  sequelize: Sequelize,
  spec: ContextSpec,
  fn: (context: TenancyContext) => Promise<T>,
): Promise<T> {
  const open = await openContext(sequelize, spec);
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
  return run(sequelize, { kind: "tenant", tenantId }, fn);
}

/**
 * Aplicacion de un pago de Mercado Pago (webhook y cron `billing-pending-poll`, D43): igual que `withTenantContext`, pero fija
 * `app.payment_writer = 'on'`. Las politicas de `Payment` solo dejan INSERT y UPDATE con esa variable: un request de tenant (que abre
 * su transaccion con `withTenantContext` o el middleware) no puede insertar ni modificar un pago, aunque su codigo tuviera un bug.
 * Solo lo usa el modulo `billing` al aplicar un pago YA consultado a la API de Mercado Pago.
 */
export function withPaymentWriterContext<T>(
  sequelize: Sequelize,
  tenantId: string,
  fn: (context: TenancyContext) => Promise<T>,
): Promise<T> {
  return run(sequelize, { kind: "tenant", tenantId, paymentWriter: true }, fn);
}

/** Job del worker que lista tenants (D20). Sin acceso a datos de ningun tenant. */
export function withSystemContext<T>(
  sequelize: Sequelize,
  fn: (context: TenancyContext) => Promise<T>,
): Promise<T> {
  return run(sequelize, { kind: "system" }, fn);
}

/**
 * Webhook de cobro (D24, ampliacion de D20): `system` con permiso de lectura puntual sobre la `Subscription` cuyo id en el
 * proveedor es `providerSubscriptionId`. Sirve para ubicar al tenant; apenas se conoce, el trabajo sigue en
 * `withTenantContext`. Solo lo usa el modulo `billing`.
 */
export function withProviderLookupContext<T>(
  sequelize: Sequelize,
  providerSubscriptionId: string,
  fn: (context: TenancyContext) => Promise<T>,
): Promise<T> {
  return run(sequelize, { kind: "system", providerSubscriptionId }, fn);
}

/**
 * Webhook de un pago `chg:` (D43, ampliacion de D20): `system` con permiso de lectura puntual sobre el `Charge` con ese id.
 * Sirve para ubicar al tenant; apenas se conoce, el trabajo sigue en `withTenantContext`. Solo lo usa el modulo `billing`.
 */
export function withChargeLookupContext<T>(
  sequelize: Sequelize,
  chargeId: string,
  fn: (context: TenancyContext) => Promise<T>,
): Promise<T> {
  return run(sequelize, { kind: "system", chargeId }, fn);
}

/**
 * Dentro del contexto de un SUPERADMIN ya abierto (el de su request), fija `app.audit_tenant_id` mientras corre `fn` (D20,
 * M8-04). Habilita solo los INSERT que las politicas de la 029 y de `AuditLog` condicionan a ese valor (pedido de
 * exportacion y su job); el superadmin sigue sin leer ni escribir datos del tenant. Se restablece al terminar.
 */
export async function withAuditTenant<T>(
  sequelize: Sequelize,
  tenantId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const context = getContext();
  if (!context || context.kind !== "superadmin") {
    throw new TenancyError("withAuditTenant exige un contexto de superadmin");
  }
  if (!isUuid(tenantId)) throw new TenancyError("identificador invalido");
  const set = (value: string) =>
    sequelize.query(`SELECT set_config('app.audit_tenant_id', $1, true)`, {
      bind: [value],
      type: QueryTypes.SELECT,
      transaction: context.transaction,
    });
  await set(tenantId);
  try {
    return await runWithContext({ ...context, auditTenantId: tenantId }, fn);
  } finally {
    // Si `fn` fallo en la base la transaccion esta abortada (25P02) y este `set_config` tambien falla: no debe tapar el
    // error original. La transaccion termina en rollback de todos modos y `app.audit_tenant_id` es local a ella.
    await set(context.auditTenantId ?? "").catch(() => undefined);
  }
}

/**
 * Backoffice (D20). Llamar SOLO despues de autenticar al superadmin con 2FA. El superadmin NUNCA fija
 * `app.tenant_id`: no hereda el aislamiento de ningun tenant ni lee sus datos de usuarios ni personales.
 * Para registrar la auditoria de una accion sobre un tenant usa `auditTenantId` (solo INSERT de AuditLog).
 */
export function withSuperadminContext<T>(
  sequelize: Sequelize,
  fn: (context: TenancyContext) => Promise<T>,
  options: SuperadminOptions = {},
): Promise<T> {
  return run(sequelize, { kind: "superadmin", ...options }, fn);
}
