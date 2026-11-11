/** Lista de literales SQL (`'a', 'b'`) para un `CHECK ... IN (...)`, generada desde un enum de `@smartprop/shared`. */
export function sqlList(values: readonly string[]): string {
  return values
    .map((value) => {
      if (!/^[a-z0-9_]+$/i.test(value)) {
        throw new Error(`Valor de enum no apto para SQL: ${value}`);
      }
      return `'${value}'`;
    })
    .join(", ");
}

/** Ejecuta una sentencia (o varias separadas por `;`) dentro de la transaccion de la migracion. */
export type SqlRunner = (sql: string) => Promise<unknown>;

export interface Migration {
  /** Nombre unico y ordenable (prefijo numerico). Una vez aplicada no se renombra. */
  readonly name: string;
  up(run: SqlRunner): Promise<void>;
  down(run: SqlRunner): Promise<void>;
}
