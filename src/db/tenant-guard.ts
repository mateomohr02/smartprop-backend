import { Model, Op, type ModelStatic, type Transaction } from "sequelize";
import { requireContext, type TenancyContext } from "../shared/tenancy/context.js";
import { getModelRegistration, type ModelRegistration } from "./tenant-models.js";

/**
 * Guard del ORM (capa 3 de D18). Falla CERRADO: una consulta sobre un modelo de tenant que no lleve
 * `tenantId` en el `where`, o que lleve uno distinto al del contexto, lanza; tambien lanza si corre
 * fuera de un contexto o con una transaccion que no es la del contexto. Detecta el bug en desarrollo;
 * RLS es la capa que lo frena en produccion.
 *
 * Alcance: hooks de Sequelize (find, count, create, bulkCreate, update, bulkUpdate, destroy,
 * bulkDestroy, upsert, save) y los metodos estaticos que no pasan por hooks (sum, min, max, aggregate,
 * increment, decrement). `sequelize.query` crudo y los `include` no pasan por aqui: los cubre RLS.
 */
export class TenantGuardError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TenantGuardError";
  }
}

type AnyModel = ModelStatic<Model>;
type Mode = "read" | "update" | "delete";
type RowMode = "create" | "update" | "delete";

interface GuardedOptions {
  where?: unknown;
  transaction?: Transaction | null;
}

const HOOK_NAME = "tenantGuard";
const INVALID = Symbol("invalid-tenant-constraint");

function isRecord(value: unknown): value is Record<string | symbol, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Junta los valores con los que el `where` restringe `column` por igualdad exacta (directo o dentro de
 * `Op.and`). Cualquier otra forma (`Op.in`, `Op.ne`, `null`, `Op.or`) cuenta como no restringida.
 */
function collectConstraints(where: unknown, column: string, out: unknown[]): void {
  if (!isRecord(where)) return;
  for (const key of Reflect.ownKeys(where)) {
    const value = where[key];
    if (key === column) {
      if (typeof value === "string") {
        out.push(value);
      } else if (isRecord(value) && Reflect.ownKeys(value).length === 1 && Op.eq in value) {
        out.push(typeof value[Op.eq] === "string" ? value[Op.eq] : INVALID);
      } else {
        out.push(INVALID);
      }
    } else if (key === Op.and) {
      for (const item of Array.isArray(value) ? value : [value]) {
        collectConstraints(item, column, out);
      }
    }
  }
}

function whereIsBoundTo(where: unknown, column: string, expected: string): boolean {
  const found: unknown[] = [];
  collectConstraints(where, column, found);
  const wanted = expected.toLowerCase();
  return (
    found.length > 0 &&
    found.every((value) => typeof value === "string" && value.toLowerCase() === wanted)
  );
}

/** El `where` restringe `id` por igualdad exacta a un UUID (una sola fila). */
function whereNamesId(where: unknown): boolean {
  const found: unknown[] = [];
  collectConstraints(where, "id", found);
  return found.length > 0 && found.every((value) => typeof value === "string" && UUID.test(value));
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** El `where` restringe `tenantId` por igualdad exacta a un UUID (el tenant objetivo del superadmin). */
function whereNamesTenant(where: unknown): boolean {
  const found: unknown[] = [];
  collectConstraints(where, "tenantId", found);
  return found.length > 0 && found.every((value) => typeof value === "string" && UUID.test(value));
}

function fail(model: AnyModel, message: string): never {
  throw new TenantGuardError(`[${model.tableName}] ${message}`);
}

/** Toda consulta usa la transaccion del contexto (la unica con `app.tenant_id` fijado). */
function bindTransaction(model: AnyModel, options: GuardedOptions, context: TenancyContext): void {
  if (options.transaction && options.transaction !== context.transaction) {
    fail(model, "la consulta usa una transaccion distinta a la del contexto actual");
  }
  options.transaction = context.transaction;
}

function authorizeWhere(
  model: AnyModel,
  entry: ModelRegistration,
  context: TenancyContext,
  where: unknown,
  mode: Mode,
): void {
  if (entry.scope === "tenant-identity") {
    if (context.kind === "superadmin") return;
    if (context.kind === "system") {
      if (mode === "read") return;
      fail(model, "el contexto system solo puede listar tenants");
    }
    if (!context.tenantId || !whereIsBoundTo(where, "id", context.tenantId)) {
      fail(model, "el where debe incluir el id del tenant del contexto");
    }
    return;
  }

  // tenant-column
  if (context.kind === "system") {
    fail(model, "el contexto system no accede a datos de tenant: abra una transaccion por tenant");
  }
  if (context.kind === "superadmin") {
    // El superadmin no tiene tenant: lee las tablas de infraestructura que D20 le da y accede solo a
    // SUS filas (User, RefreshToken) identificadas por su userId. Nada mas.
    if (mode === "read" && entry.superadminRead) return;
    // D25: contar una descarga de un pedido de exportacion del tenant auditado (`app.audit_tenant_id`).
    if (
      mode === "update" &&
      entry.superadminAuditUpdate &&
      context.auditTenantId !== null &&
      whereIsBoundTo(where, "tenantId", context.auditTenantId)
    ) {
      return;
    }
    // Backoffice: escribe filas de UN tenant (M9-02); el where debe nombrar el tenant objetivo.
    if (mode === "update" && entry.superadminWrite?.update && whereNamesTenant(where)) return;
    // B3: una fila por `id` (el estado y las columnas permitidas las acota la base).
    if (mode === "update" && entry.superadminRowUpdate && whereNamesId(where)) return;
    const self = entry.superadminSelf;
    if (
      self &&
      mode !== "delete" &&
      context.userId &&
      whereIsBoundTo(where, self.column, context.userId)
    ) {
      return;
    }
    fail(model, "el superadmin sin tenant no puede acceder a esta tabla (D20)");
  }
  if (context.tenantId === null || !whereIsBoundTo(where, "tenantId", context.tenantId)) {
    fail(model, "el where debe incluir tenantId y coincidir con el del contexto");
  }
}

function readField(source: unknown, field: string): unknown {
  if (source instanceof Model) return source.get(field);
  return isRecord(source) ? source[field] : undefined;
}

function authorizeRow(
  model: AnyModel,
  entry: ModelRegistration,
  context: TenancyContext,
  row: unknown,
  mode: RowMode,
): void {
  if (entry.scope === "tenant-identity") {
    if (context.kind === "superadmin") return;
    if (context.kind === "system") fail(model, "el contexto system no escribe tenants");
    if (mode === "create") fail(model, "solo el superadmin crea tenants");
    if (readField(row, "id") !== context.tenantId) {
      fail(model, "no se puede modificar el tenant de otro contexto");
    }
    return;
  }

  const rowTenant = readField(row, "tenantId");
  if (mode === "update" && row instanceof Model && !row.isNewRecord) {
    const changed = row.changed();
    if (Array.isArray(changed) && changed.includes("tenantId")) {
      fail(model, "no se puede cambiar el tenantId de una fila");
    }
  }

  if (context.kind === "tenant") {
    if (
      context.tenantId === null ||
      typeof rowTenant !== "string" ||
      rowTenant.toLowerCase() !== context.tenantId.toLowerCase()
    ) {
      fail(model, "la fila no pertenece al tenant del contexto");
    }
    return;
  }

  const isNull = rowTenant === null || rowTenant === undefined;
  if (context.kind === "system") {
    // Solo eventos globales: INSERT de filas sin tenant en las tablas que lo permiten.
    if (mode === "create" && isNull && entry.nullInsert) return;
    fail(model, "el contexto system solo inserta filas sin tenant en tablas de eventos (D20)");
  }

  // superadmin: nunca escribe filas de un tenant, salvo su AuditLog (app.audit_tenant_id).
  const self = entry.superadminSelf;
  const isOwnRow =
    self !== undefined &&
    isNull &&
    context.userId !== null &&
    readField(row, self.column) === context.userId;
  if (mode === "create") {
    if (isNull && entry.nullInsert) return;
    if (
      !isNull &&
      entry.superadminAuditInsert &&
      context.auditTenantId !== null &&
      typeof rowTenant === "string" &&
      rowTenant.toLowerCase() === context.auditTenantId.toLowerCase()
    ) {
      return;
    }
    if (isOwnRow && self?.create) return;
    // Backoffice (M9-02): filas de UN tenant en las tablas que D20 le abre al superadmin para escribir.
    if (!isNull && typeof rowTenant === "string" && UUID.test(rowTenant)) {
      if (entry.superadminWrite?.insert) return;
      if (
        entry.superadminInsertTypes?.includes(String(readField(row, "type"))) &&
        context.auditTenantId !== null &&
        rowTenant.toLowerCase() === context.auditTenantId.toLowerCase()
      ) {
        return;
      }
    }
  }
  if (mode === "update" && !isNull && typeof rowTenant === "string" && UUID.test(rowTenant)) {
    if (entry.superadminWrite?.update) return;
  }
  if (mode === "update" && entry.superadminRowUpdate) return;
  if (mode === "update" && isOwnRow) return;
  if (
    mode === "update" &&
    !isNull &&
    entry.superadminAuditUpdate &&
    context.auditTenantId !== null &&
    typeof rowTenant === "string" &&
    rowTenant.toLowerCase() === context.auditTenantId.toLowerCase()
  ) {
    return;
  }
  fail(model, "el superadmin sin tenant no puede escribir esta tabla (D20)");
}

function checkIncludes(model: AnyModel, context: TenancyContext, include: unknown): void {
  if (!Array.isArray(include)) return;
  for (const item of include) {
    if (!isRecord(item) || typeof item.model !== "function") continue;
    const joined = item.model as AnyModel;
    const entry = getModelRegistration(joined.tableName);
    if (entry && entry.scope !== "global") {
      authorizeWhere(joined, entry, context, item.where, "read");
    }
    checkIncludes(model, context, item.include);
  }
}

function guardOptions(
  model: AnyModel,
  entry: ModelRegistration,
  rawOptions: unknown,
  mode: Mode,
): void {
  const context = requireContext();
  const options = (rawOptions ?? {}) as GuardedOptions & { include?: unknown };
  bindTransaction(model, options, context);
  authorizeWhere(model, entry, context, options.where, mode);
  checkIncludes(model, context, options.include);
}

function guardRows(
  model: AnyModel,
  entry: ModelRegistration,
  rows: unknown,
  rawOptions: unknown,
  mode: RowMode,
): void {
  const context = requireContext();
  bindTransaction(model, (rawOptions ?? {}) as GuardedOptions, context);
  for (const row of Array.isArray(rows) ? rows : [rows]) {
    authorizeRow(model, entry, context, row, mode);
  }
}

const STATIC_WRAPPED = new WeakSet<object>();

/** sum/min/max/aggregate/increment/decrement no ejecutan hooks: se envuelven. `index` = posicion de `options`. */
function wrapStatic(
  model: AnyModel,
  entry: ModelRegistration,
  method: string,
  index: number,
  mode: Mode,
): void {
  const original: unknown = Reflect.get(model, method);
  if (typeof original !== "function" || STATIC_WRAPPED.has(original)) return;
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    try {
      const options = { ...(isRecord(args[index]) ? args[index] : {}) };
      guardOptions(model, entry, options, mode);
      args[index] = options;
    } catch (error) {
      return Promise.reject(error);
    }
    return Reflect.apply(original, this, args);
  };
  STATIC_WRAPPED.add(wrapped);
  Object.defineProperty(model, method, { value: wrapped, configurable: true, writable: true });
}

function guardModel(model: AnyModel, entry: ModelRegistration): void {
  const add = (hook: string, fn: (...args: never[]) => void): void => {
    const hooks = model as unknown as {
      removeHook(type: string, name: string): void;
      addHook(type: string, name: string, fn: (...args: never[]) => void): void;
    };
    hooks.removeHook(hook, HOOK_NAME);
    hooks.addHook(hook, HOOK_NAME, fn);
  };

  add("beforeFind", (options: unknown) => guardOptions(model, entry, options, "read"));
  add("beforeCount", (options: unknown) => guardOptions(model, entry, options, "read"));
  add("beforeBulkUpdate", (options: unknown) => {
    guardOptions(model, entry, options, "update");
    // `attributes` son los valores a escribir: no se puede mover una fila a otro tenant.
    const values = isRecord(options) ? options.attributes : undefined;
    if (entry.scope === "tenant-column" && isRecord(values) && "tenantId" in values) {
      fail(model, "no se puede cambiar el tenantId de una fila");
    }
  });
  add("beforeBulkDestroy", (options: unknown) => guardOptions(model, entry, options, "delete"));
  add("beforeCreate", (row: unknown, options: unknown) =>
    guardRows(model, entry, row, options, "create"),
  );
  add("beforeBulkCreate", (rows: unknown, options: unknown) =>
    guardRows(model, entry, rows, options, "create"),
  );
  add("beforeUpsert", (values: unknown, options: unknown) =>
    guardRows(model, entry, values, options, "create"),
  );
  add("beforeUpdate", (row: unknown, options: unknown) =>
    guardRows(model, entry, row, options, "update"),
  );
  add("beforeDestroy", (row: unknown, options: unknown) =>
    guardRows(model, entry, row, options, "delete"),
  );
  add("beforeSave", (row: unknown, options: unknown) =>
    guardRows(
      model,
      entry,
      row,
      options,
      row instanceof Model && row.isNewRecord ? "create" : "update",
    ),
  );

  wrapStatic(model, entry, "sum", 1, "read");
  wrapStatic(model, entry, "min", 1, "read");
  wrapStatic(model, entry, "max", 1, "read");
  wrapStatic(model, entry, "aggregate", 2, "read");
  wrapStatic(model, entry, "increment", 1, "update");
  wrapStatic(model, entry, "decrement", 1, "update");
}

/**
 * Instala el guard en todos los modelos dados. Lanza si alguno no esta en `MODEL_REGISTRY`: un modelo
 * nuevo no puede quedar sin clasificar (ni, por lo tanto, sin guard).
 */
export function installTenantGuard(models: Iterable<AnyModel>): void {
  for (const model of models) {
    const entry = getModelRegistration(model.tableName);
    if (!entry) {
      throw new TenantGuardError(
        `El modelo ${model.tableName} no esta registrado en MODEL_REGISTRY (src/db/tenant-models.ts)`,
      );
    }
    if (entry.scope !== "global") guardModel(model, entry);
  }
}
