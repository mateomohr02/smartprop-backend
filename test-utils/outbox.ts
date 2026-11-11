import type { Client } from "pg";
import type { JobContext } from "../src/shared/outbox/index.js";

/** Vacia la cola (siembra/limpieza como `migrator`; nunca para aserciones de aislamiento). */
export async function clearOutbox(migrator: Client): Promise<void> {
  await migrator.query(`DELETE FROM "OutboxJob"`);
}

export interface OutboxRow {
  id: string;
  tenantId: string | null;
  type: string;
  status: string;
  attempts: number;
  nextRunAt: Date;
  lastError: string | null;
  updatedAt: Date;
  idempotencyKey: string;
}

/** Lee filas del outbox como `migrator` (dueño con BYPASSRLS): solo para verificar el estado final. */
export async function outboxRows(migrator: Client, where = "true"): Promise<OutboxRow[]> {
  const { rows } = await migrator.query<OutboxRow>(
    `SELECT * FROM "OutboxJob" WHERE ${where} ORDER BY "createdAt", "id"`,
  );
  return rows;
}

export async function insertJob(
  migrator: Client,
  job: {
    tenantId: string | null;
    type?: string;
    key: string;
    nextRunAt: Date;
    attempts?: number;
    payload?: Record<string, unknown>;
  },
): Promise<string> {
  const { rows } = await migrator.query<{ id: string }>(
    `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey","nextRunAt","attempts","payload")
     VALUES ($1,$2,$3,$4,$5,$6::jsonb) RETURNING "id"`,
    [
      job.tenantId,
      job.type ?? "email",
      job.key,
      job.nextRunAt,
      job.attempts ?? 0,
      JSON.stringify(job.payload ?? {}),
    ],
  );
  return rows[0]!.id;
}

/**
 * Proveedor de email FALSO. Imita a uno real con clave de idempotencia (como `Idempotency-Key` de Resend):
 * una clave ya aceptada no se vuelve a enviar. `sends` cuenta los envios reales; `attempts`, las llamadas.
 * Con `down = true` falla como un proveedor caido.
 */
export class FakeEmailProvider {
  down = false;
  attempts = 0;
  readonly sent = new Map<string, string>();

  get sends(): number {
    return this.sent.size;
  }

  async send(idempotencyKey: string, to: string): Promise<void> {
    this.attempts += 1;
    if (this.down) throw new Error("ProviderDown: 503 del proveedor");
    if (!this.sent.has(idempotencyKey)) this.sent.set(idempotencyKey, to);
  }
}

/** Handler de prueba que "envia" via el proveedor falso pasando la clave de idempotencia del job. */
export function emailHandler(provider: FakeEmailProvider) {
  return async (job: JobContext): Promise<void> => {
    await provider.send(job.idempotencyKey, "destinatario@example.com");
  };
}
