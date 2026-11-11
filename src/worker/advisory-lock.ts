import { createHash } from "node:crypto";
import { Client } from "pg";

/** Reserva exclusiva de un nombre (p. ej. un cron) mientras dure `release` sin llamarse. */
export interface LockHandle {
  release(): Promise<void>;
}

/** Candado por nombre entre procesos: solo uno a la vez lo obtiene. */
export interface AdvisoryLocker {
  /** `null` si otro proceso (u otra llamada de esta instancia) ya lo tiene. Nunca espera. */
  tryAcquire(name: string): Promise<LockHandle | null>;
  close(): Promise<void>;
}

/** Namespace de los candados de SmartProp (primer entero de `pg_try_advisory_lock(int, int)`). */
const LOCK_NAMESPACE = 0x534d5050;

/** Segundo entero: hash estable del nombre, con signo de 32 bits. */
export function lockKeyFor(name: string): number {
  return createHash("sha256").update(name).digest().readInt32BE(0);
}

/**
 * Candado en memoria: para pruebas unitarias y para correr sin base. Comparte el estado entre los
 * lockers que reciben el mismo `Set`, simulando dos "procesos".
 */
export class InMemoryAdvisoryLocker implements AdvisoryLocker {
  constructor(private readonly held: Set<string> = new Set()) {}

  async tryAcquire(name: string): Promise<LockHandle | null> {
    if (this.held.has(name)) return null;
    this.held.add(name);
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        this.held.delete(name);
      },
    };
  }

  async close(): Promise<void> {}
}

/**
 * Candado de sesion de PostgreSQL (`pg_try_advisory_lock`) sobre UNA conexion dedicada, fuera del pool
 * de Sequelize: el candado vive en la sesion, asi que adquirirlo y soltarlo exige la misma conexion. Si el
 * proceso muere, Postgres cierra la sesion y libera el candado solo.
 *
 * Un candado de sesion es reentrante dentro de la misma sesion: por eso esta clase lleva su propio registro
 * y rechaza una segunda adquisicion del mismo nombre desde la misma instancia.
 *
 * Es infraestructura, no datos de tenant: no toca tablas ni RLS (el rol `app` puede llamar a estas funciones).
 */
export class PgAdvisoryLocker implements AdvisoryLocker {
  private client: Client | undefined;
  private readonly held = new Set<string>();

  /** `logger` recibe solo nombres de candados (p. ej. de crons), nunca datos. */
  constructor(
    private readonly connectionString: string,
    private readonly logger?: { warn(obj: Record<string, unknown>, msg: string): void },
  ) {}

  private async connection(): Promise<Client> {
    if (this.client) return this.client;
    // keepAlive: la sesion lleva los candados; sin TCP keepalive una conexion muerta en silencio los
    // dejaria "tomados" para este proceso sin que Postgres los siga sosteniendo.
    const client = new Client({ connectionString: this.connectionString, keepAlive: true });
    // Si la sesion se cae se pierden los candados: se olvida el cliente y se reconecta en el proximo uso.
    client.on("error", () => this.drop(client));
    client.on("end", () => this.drop(client));
    await client.connect();
    this.client = client;
    return client;
  }

  private drop(client: Client): void {
    if (this.client === client) {
      this.client = undefined;
      // Perder la sesion libera los candados en Postgres: otro proceso puede ejecutar el mismo cron
      // mientras este termina el suyo. Se deja constancia.
      if (this.held.size > 0) {
        this.logger?.warn({ locks: [...this.held] }, "advisory lock session lost");
      }
      this.held.clear();
    }
  }

  async tryAcquire(name: string): Promise<LockHandle | null> {
    if (this.held.has(name)) return null;
    const client = await this.connection();
    const key = lockKeyFor(name);
    // SQL crudo justificado: funcion de infraestructura de Postgres, sin tablas ni datos de tenant.
    // eslint-disable-next-line no-restricted-syntax
    const { rows } = await client.query<{ locked: boolean }>(
      "SELECT pg_try_advisory_lock($1::int, $2::int) AS locked",
      [LOCK_NAMESPACE, key],
    );
    if (!rows[0]?.locked) return null;
    this.held.add(name);
    let released = false;
    return {
      release: async () => {
        if (released) return;
        released = true;
        this.held.delete(name);
        if (this.client !== client) return; // sesion perdida: el candado ya no existe
        // eslint-disable-next-line no-restricted-syntax
        await client.query("SELECT pg_advisory_unlock($1::int, $2::int)", [LOCK_NAMESPACE, key]);
      },
    };
  }

  async close(): Promise<void> {
    const client = this.client;
    this.client = undefined;
    this.held.clear();
    if (client) await client.end().catch(() => undefined);
  }
}
