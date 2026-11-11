/**
 * Errores de base de datos (Sequelize / pg): el mensaje original puede repetir el valor que se intento
 * guardar (`invalid input syntax for type uuid: "juan@..."`, `Key (email)=(...)`), asi que NUNCA se guarda.
 * De esos errores solo se conserva SQLSTATE, constraint, tabla y columna (identificadores de esquema).
 */

export interface DatabaseErrorInfo {
  sqlState?: string;
  constraint?: string;
  table?: string;
  column?: string;
}

interface PgLike {
  code?: unknown;
  constraint?: unknown;
  table?: unknown;
  column?: unknown;
}

const SQLSTATE = /^[0-9A-Z]{5}$/;
/** Identificadores de esquema: letras, numeros, `_`, `$`, `.`, `-`. Cualquier otra cosa no es un nombre. */
const IDENTIFIER = /^[A-Za-z0-9_$.-]{1,63}$/;

function pgPart(error: unknown): PgLike | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const carrier = error as { parent?: unknown; original?: unknown };
  for (const candidate of [carrier.parent, carrier.original, error]) {
    if (
      typeof candidate === "object" &&
      candidate !== null &&
      typeof (candidate as PgLike).code === "string" &&
      SQLSTATE.test((candidate as { code: string }).code)
    ) {
      return candidate as PgLike;
    }
  }
  return undefined;
}

function identifier(value: unknown): string | undefined {
  return typeof value === "string" && IDENTIFIER.test(value) ? value : undefined;
}

/**
 * Informacion segura de un error de base de datos, o `undefined` si el error no lo es. Se considera de
 * base de datos a un `Sequelize*Error` o a un error con SQLSTATE de clase 22 (datos) o 23 (integridad).
 */
export function databaseErrorInfo(error: unknown): DatabaseErrorInfo | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  const name = (error as { name?: unknown }).name;
  const isSequelize = typeof name === "string" && /^Sequelize\w*Error$/.test(name);
  const pg = pgPart(error);
  const state = pg ? (pg.code as string) : undefined;
  const dataOrIntegrity = state !== undefined && (state.startsWith("22") || state.startsWith("23"));
  if (!isSequelize && !dataOrIntegrity) return undefined;
  const info: DatabaseErrorInfo = {};
  if (state) info.sqlState = state;
  const constraint = identifier(pg?.constraint);
  const table = identifier(pg?.table);
  const column = identifier(pg?.column);
  if (constraint) info.constraint = constraint;
  if (table) info.table = table;
  if (column) info.column = column;
  return info;
}

/** Mensaje fijo y sin valores a partir de `databaseErrorInfo`. */
export function describeDatabaseError(info: DatabaseErrorInfo): string {
  const parts = ["database error"];
  if (info.sqlState) parts.push(`SQLSTATE ${info.sqlState}`);
  if (info.constraint) parts.push(`constraint=${info.constraint}`);
  if (info.table) parts.push(`table=${info.table}`);
  if (info.column) parts.push(`column=${info.column}`);
  return parts.join(" ");
}

/** El stack sin su primera linea (`Name: message`), que es donde viaja el mensaje original. */
export function stackWithoutMessage(error: Error): string | null {
  const frames = (error.stack ?? "")
    .split("\n")
    .filter((line) => /^\s+at\s/.test(line))
    .join("\n");
  return frames === "" ? null : `${error.name}\n${frames}`;
}
