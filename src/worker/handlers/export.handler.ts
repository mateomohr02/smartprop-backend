import {
  billingEmailIdempotencyKey,
  EXPORT_FILE_RETENTION_DAYS,
  ExportDatasetSchema,
  type ExportDataset,
} from "@smartprop/shared";
import { z } from "zod";
import type { Sequelize } from "sequelize";
import { DataExportModel } from "../../db/models/data-export.model.js";
import { createExportDataRepository } from "../../db/repositories/export-data.repository.js";
import { exportKeyFor, type ExportStorage } from "../../integrations/export-storage/index.js";
import { MAX_EXPORT_ROWS, toCsv, toZip } from "../../modules/export/export.files.js";
import { enqueue, type JobContext, type JobHandler } from "../../shared/outbox/index.js";
import { requireContext, withTenantContext } from "../../shared/tenancy/index.js";

export interface ExportHandlerLogger {
  info(obj: Record<string, unknown>, msg: string): void;
  warn(obj: Record<string, unknown>, msg: string): void;
}

export interface ExportHandlerDeps {
  sequelize: Sequelize;
  storage: ExportStorage;
  logger: ExportHandlerLogger;
  /** Intentos totales del runner: el ultimo fallido marca el pedido `failed`. */
  maxAttempts: number;
}

export class ExportJobError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ExportJobError";
  }
}

const PayloadSchema = z.object({ exportId: z.uuid() });
const DAY_MS = 86_400_000;

/**
 * HANDLER DE `export` (M8-04, D24): genera el archivo de exportacion de UN tenant. Solo ids en el outbox (`exportId`).
 *  1. Transaccion del tenant (el del job): marca `processing` y lee los conjuntos pedidos con `WHERE tenantId` + RLS.
 *  2. Fuera de transaccion: arma el ZIP de CSV y lo sube al almacen privado (`smartprop/<tenant>/exports/<id>.zip`).
 *  3. Transaccion del tenant: `ready`, `readyAt`, `expiresAt` (+7 dias) y el aviso `export_ready` por outbox (solo ids).
 * Idempotente: un pedido ya `ready` o `expired` no se rehace; si el proceso cae despues de subir, el reintento sube de nuevo
 * la misma clave. En el ULTIMO intento fallido el pedido queda `failed` (sin motivo tecnico en la base) y se borra el archivo de
 * la clave deterministica (D25). Nada de lo que se
 * registra lleva datos del tenant: solo ids y conteos.
 */
export function createExportHandler(deps: ExportHandlerDeps): JobHandler {
  const { sequelize, storage, logger } = deps;
  const data = createExportDataRepository(sequelize);

  async function markFailed(tenantId: string, exportId: string, now: Date): Promise<void> {
    let failed = false;
    try {
      failed = await withTenantContext(sequelize, tenantId, async () => {
        const { transaction } = requireContext();
        const row = await DataExportModel.findOne({
          where: { id: exportId, tenantId },
          transaction,
        });
        if (row && row.status !== "ready" && row.status !== "expired") {
          row.status = "failed";
          await row.save({ transaction });
          return true;
        }
        return false;
      });
    } catch {
      logger.warn({ exportId }, "no se pudo marcar la exportacion como fallida");
    }
    if (!failed) return;
    // D25: en el ULTIMO intento fallido se borra el archivo de la clave deterministica (una subida a medias o un reintento
    // anterior pudo dejarlo). Si el borrado falla, `fileDeletedAt` queda nulo y el cron `billing-lifecycle` lo reintenta.
    try {
      await storage.delete(exportKeyFor(tenantId, exportId));
      await withTenantContext(sequelize, tenantId, async () => {
        await DataExportModel.update(
          { fileDeletedAt: now },
          { where: { id: exportId, tenantId }, transaction: requireContext().transaction },
        );
      });
    } catch {
      logger.warn({ exportId }, "no se pudo borrar el archivo de la exportacion fallida");
    }
  }

  async function run(job: JobContext, tenantId: string, exportId: string): Promise<void> {
    const start = await withTenantContext(sequelize, tenantId, async () => {
      const { transaction } = requireContext();
      const row = await DataExportModel.findOne({ where: { id: exportId, tenantId }, transaction });
      if (!row) throw new ExportJobError("exportacion inexistente");
      if (row.status === "ready" || row.status === "expired") return null;
      row.status = "processing";
      await row.save({ transaction });
      const datasets: ExportDataset[] = row.datasets.filter(
        (item): item is ExportDataset => ExportDatasetSchema.safeParse(item).success,
      );
      // Todos los conjuntos se leen en LA MISMA transaccion: una foto consistente del tenant.
      const files = [];
      for (const dataset of datasets) {
        const table = await data.load(dataset, tenantId, MAX_EXPORT_ROWS);
        files.push({
          name: `${dataset}.csv`,
          data: toCsv(table.headers, table.rows),
          rows: table.rows.length,
        });
      }
      return files;
    });
    if (start === null) {
      logger.info({ jobId: job.id, exportId }, "exportacion ya generada");
      return;
    }
    const zip = toZip(start.map(({ name, data: body }) => ({ name, data: body })));
    const key = exportKeyFor(tenantId, exportId);
    await storage.put({ key, body: zip, contentType: "application/zip" });

    const readyAt = job.clock.now();
    await withTenantContext(sequelize, tenantId, async () => {
      const { transaction } = requireContext();
      const row = await DataExportModel.findOne({ where: { id: exportId, tenantId }, transaction });
      if (!row) throw new ExportJobError("exportacion inexistente");
      row.status = "ready";
      row.storageKey = key;
      row.readyAt = readyAt;
      row.expiresAt = new Date(readyAt.getTime() + EXPORT_FILE_RETENTION_DAYS * DAY_MS);
      // Un pedido que se habia dado por colgado y se completo: el archivo existe de nuevo.
      row.fileDeletedAt = null;
      await row.save({ transaction });
      const payload = { template: "export_ready" as const, exportId };
      await enqueue(
        { type: "email", idempotencyKey: billingEmailIdempotencyKey(payload), payload },
        job.clock,
      );
    });
    logger.info(
      {
        jobId: job.id,
        exportId,
        files: start.length,
        rows: start.reduce((sum, f) => sum + f.rows, 0),
      },
      "exportacion generada",
    );
  }

  return async (job) => {
    const tenantId = job.tenantId;
    if (tenantId === null) throw new ExportJobError("export exige un job de tenant");
    const parsed = PayloadSchema.safeParse(job.payload);
    if (!parsed.success) throw new ExportJobError("payload de export invalido");
    try {
      await run(job, tenantId, parsed.data.exportId);
    } catch (error) {
      if (job.attempt >= deps.maxAttempts)
        await markFailed(tenantId, parsed.data.exportId, job.clock.now());
      throw error;
    }
  };
}
