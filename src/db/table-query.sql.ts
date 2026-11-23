import {
  escapeLikePattern,
  type TableColumns,
  type TableFilter,
  type TableSort,
} from "@smartprop/shared";

/**
 * D40: traduce el estado de una tabla del panel (orden `sort=campo:dir` y filtros `f.<columna>`, ya validados por
 * `defineTableQuery` de `@smartprop/shared`) a fragmentos SQL.
 *
 * SEGURIDAD: el nombre de columna que llega del cliente NUNCA se interpola. Solo sirve para BUSCAR en un DICCIONARIO
 * propio de cada tabla (`campo -> expresion SQL fija en el codigo`); un campo que no esta en el diccionario es un error
 * de programacion (lanza), no un dato del usuario. Los valores viajan siempre como parametros `$n` con su cast; el
 * texto de `contains` se escapa con `escapeLikePattern` (`\`, `%`, `_`) y se compara con `ILIKE ... ESCAPE '\'` sobre
 * `catalog_norm` (sin acentos ni mayusculas, igual que `q`). La direccion del orden se MAPEA (`asc`/`desc` -> `ASC`/`DESC`).
 *
 * El tenant NO sale de aca: cada consulta lleva su propio `tenantId = $1` del contexto, y RLS lo vuelve a imponer.
 */

/** Registra un valor en la lista de parametros y devuelve `$n::cast`. */
export type ParamFn = (value: unknown, cast: string) => string;

/** Una columna de la tabla en SQL. */
export interface SqlColumn {
  /** Expresion SQL FIJA (nunca derivada del cliente) que da el valor de la columna. Puede ser un getter perezoso. */
  readonly expr: string;
  /** Expresion alternativa para ORDENAR (por ejemplo el texto sin acentos). Por defecto `expr`. */
  readonly sortExpr?: string;
  /**
   * Condicion propia del filtro `in` cuando la columna no es un escalar de la fila (por ejemplo "tiene una traduccion en
   * alguno de estos idiomas", un EXISTS). Recibe el arreglo ya como parametro (`$n::text[]`).
   */
  readonly inSql?: (values: string) => string;
  /**
   * Union que la columna necesita (un agregado, por ejemplo): se agrega UNA vez y solo si la columna se usa para
   * filtrar u ordenar. Recibe `param` y la lista de parametros para registrar los suyos. Misma `key` = misma union.
   */
  readonly join?: { key: string; sql: (param: ParamFn, bind: unknown[]) => string };
}
export type SqlDictionary = Readonly<Record<string, SqlColumn>>;

/** Perezoso y memoizado: la expresion registra sus parametros solo si la columna se usa (un parametro sin usar rompe la consulta). */
export function lazy<T>(build: () => T): () => T {
  let value: { v: T } | undefined;
  return () => (value ??= { v: build() }).v;
}

function lookup(dictionary: SqlDictionary, field: string): SqlColumn {
  const column = Object.hasOwn(dictionary, field) ? dictionary[field] : undefined;
  if (!column) throw new Error(`Columna de tabla sin diccionario SQL: ${field.slice(0, 40)}`);
  return column;
}

export interface TableSqlBuilder {
  /** Condiciones (para unir con AND) de los filtros por columna. Registra los parametros en orden. */
  filters(filters: Readonly<Record<string, TableFilter | undefined>>): string[];
  /** ORDER BY (sin la palabra) del orden pedido, mas `fallbackOrder` (opcional) y el desempate fijo y unico. */
  order(sorts: readonly TableSort[], tiebreak: string, fallbackOrder?: string): string;
  /** Uniones requeridas hasta ahora, sin repetir y en orden de aparicion. */
  joins(): string[];
}

/**
 * Armado en DOS fases para que el conteo y la pagina compartan los filtros sin parametros sin usar:
 * `filters()` primero (y se copian los parametros hasta ahi para el `count`), `order()` despues (la pagina).
 */
export function createTableSql(input: {
  /** Lista blanca de `packages/shared` (decide el operador de cada columna). */
  columns: TableColumns;
  /** Campo -> SQL (propio de la tabla). */
  dictionary: SqlDictionary;
  param: ParamFn;
  bind: unknown[];
  /** Zona horaria del tenant (`Tenant.timezone`) para cortar los dias de las columnas de fecha. */
  timeZone: string;
}): TableSqlBuilder {
  const { columns, dictionary, param, bind } = input;
  let timeZoneSql: string | undefined;
  const tz = (): string => (timeZoneSql ??= param(input.timeZone, "text"));
  const joins = new Map<string, string>();
  const need = (column: SqlColumn): void => {
    if (column.join && !joins.has(column.join.key)) {
      joins.set(column.join.key, column.join.sql(param, bind));
    }
  };

  return {
    filters(filters) {
      const conditions: string[] = [];
      for (const [name, filter] of Object.entries(filters)) {
        if (filter === undefined) continue;
        const column = lookup(dictionary, name);
        const spec = Object.hasOwn(columns, name) ? columns[name] : undefined;
        if (!spec) throw new Error(`Columna fuera de la lista blanca: ${name.slice(0, 40)}`);
        need(column);
        const { expr } = column;
        switch (filter.op) {
          case "in": {
            const values = param([...filter.values], spec.type === "id" ? "uuid[]" : "text[]");
            conditions.push(column.inSql ? column.inSql(values) : `${expr} = ANY(${values})`);
            break;
          }
          case "contains":
            conditions.push(
              `catalog_norm(${expr}) ILIKE '%' || catalog_norm(${param(escapeLikePattern(filter.value), "text")}) || '%' ESCAPE '\\'`,
            );
            break;
          case "eq":
            conditions.push(`${expr} = ${param(filter.value, "boolean")}`);
            break;
          case "between":
            if (spec.type === "date") {
              // Dias del calendario del tenant, ambos inclusive: [00:00 del primero, 00:00 del dia siguiente al ultimo).
              if (filter.min !== undefined) {
                conditions.push(
                  `${expr} >= (${param(String(filter.min), "date")})::timestamp AT TIME ZONE ${tz()}`,
                );
              }
              if (filter.max !== undefined) {
                conditions.push(
                  `${expr} < ((${param(String(filter.max), "date")}) + 1)::timestamp AT TIME ZONE ${tz()}`,
                );
              }
            } else {
              if (filter.min !== undefined) {
                conditions.push(`${expr} >= ${param(filter.min, "bigint")}`);
              }
              if (filter.max !== undefined) {
                conditions.push(`${expr} <= ${param(filter.max, "bigint")}`);
              }
            }
            break;
        }
      }
      return conditions;
    },

    order(sorts, tiebreak, fallbackOrder) {
      const parts: string[] = [];
      for (const { field, dir } of sorts) {
        const column = lookup(dictionary, field);
        need(column);
        parts.push(
          `${column.sortExpr ?? column.expr} ${dir === "asc" ? "ASC" : "DESC"} NULLS LAST`,
        );
      }
      if (fallbackOrder) parts.push(fallbackOrder);
      parts.push(tiebreak);
      return parts.join(", ");
    },

    joins: () => [...joins.values()],
  };
}

/** Lista de parametros con su `param`: evita repetir el cierre en cada repositorio. */
export function createBinder(initial: unknown[]): { bind: unknown[]; param: ParamFn } {
  const bind = initial;
  const param: ParamFn = (value, cast) => {
    bind.push(value);
    return `$${String(bind.length)}::${cast}`;
  };
  return { bind, param };
}
