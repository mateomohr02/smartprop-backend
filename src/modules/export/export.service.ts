import {
  EXPORT_DOWNLOAD_TTL_SECONDS,
  ExportDownloadDtoSchema,
  ExportDtoSchema,
  isExportAllowed,
  type ExportDownloadDto,
  type ExportDto,
  type ExportRequest,
} from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { DataExportModel } from "../../db/models/data-export.model.js";
import { SubscriptionModel } from "../../db/models/subscription.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { ExportStorageError, type ExportStorage } from "../../integrations/export-storage/index.js";
import { writeAudit } from "../auth/audit.js";
import type { Clock } from "../../shared/clock/index.js";
import { CodedError, notFound } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { enqueue } from "../../shared/outbox/index.js";
import { isUuid, requireContext, withAuditTenant } from "../../shared/tenancy/index.js";

export interface ExportServiceDeps {
  sequelize: Sequelize;
  clock: Clock;
  storage: ExportStorage;
}

export function toExportDto(row: DataExportModel): ExportDto {
  return ExportDtoSchema.parse({
    id: row.id,
    status: row.status,
    datasets: row.datasets,
    format: row.format,
    requestedByRole: row.requestedByRole,
    requestedAt: row.requestedAt.toISOString(),
    readyAt: row.readyAt ? row.readyAt.toISOString() : null,
    expiresAt: row.expiresAt ? row.expiresAt.toISOString() : null,
  });
}

/**
 * Exportacion de datos a pedido, lado del backoffice (M8-04, D24). Corre en el contexto del SUPERADMIN del request:
 *  - Solicitar: valida que el tenant exista y que se pueda exportar (`isExportAllowed`: no `purged`, y `canceled` solo antes
 *    del dia 180), y crea el pedido y su job `export` con `app.audit_tenant_id` (`withAuditTenant`: la base solo deja esos dos
 *    INSERT). NO lee ni escribe datos del tenant: el job los lee despues en el contexto del tenant.
 *  - Estado y descarga: solo metadatos del pedido. El contenido sale unicamente por la URL FIRMADA de 15 minutos del almacen:
 *    la API del superadmin no devuelve datos del tenant.
 * Un tenant o un pedido que no existe (o que no es de ese tenant) responde 404.
 */
export function createExportService(deps: ExportServiceDeps) {
  const { sequelize, clock, storage } = deps;

  async function requireTenant(tenantId: string): Promise<TenantModel> {
    if (!isUuid(tenantId)) throw notFound();
    const { transaction } = requireContext();
    const tenant = await TenantModel.findOne({
      where: { id: tenantId },
      attributes: ["id", "status", "timezone"],
      transaction,
    });
    if (!tenant) throw notFound();
    return tenant;
  }

  async function findExport(tenantId: string, exportId: string): Promise<DataExportModel> {
    if (!isUuid(exportId)) throw notFound();
    const { transaction } = requireContext();
    const row = await DataExportModel.findOne({
      where: { id: exportId, tenantId },
      transaction,
    });
    if (!row) throw notFound();
    return row;
  }

  return {
    async request(
      session: SessionLocals,
      tenantId: string,
      body: ExportRequest,
    ): Promise<ExportDto> {
      const tenant = await requireTenant(tenantId);
      const { transaction } = requireContext();
      const subscription = await SubscriptionModel.findOne({
        where: { tenantId },
        attributes: ["id", "tenantId", "currentPeriodEnd"],
        transaction,
      });
      const allowed = isExportAllowed({
        status: tenant.status,
        currentPeriodEnd: subscription?.currentPeriodEnd ?? null,
        now: clock.now(),
        timezone: tenant.timezone,
      });
      if (!allowed) {
        throw new CodedError(
          "La inmobiliaria ya no admite exportaciones (datos anonimizados)",
          409,
          "INVALID_TRANSITION",
        );
      }
      return withAuditTenant(sequelize, tenantId, async () => {
        const row = await DataExportModel.create(
          { tenantId, datasets: body.datasets, format: body.format, requestedAt: clock.now() },
          { transaction },
        );
        await enqueue(
          { type: "export", idempotencyKey: `export:${row.id}`, payload: { exportId: row.id } },
          clock,
        );
        await writeAudit({
          userId: session.userId,
          entity: "DataExport",
          entityId: row.id,
          action: "export.requested",
          after: { datasets: body.datasets },
        });
        return toExportDto(row);
      });
    },

    async status(tenantId: string, exportId: string): Promise<ExportDto> {
      await requireTenant(tenantId);
      return toExportDto(await findExport(tenantId, exportId));
    },

    /** URL firmada de descarga (15 minutos, sin pasar del vencimiento del archivo). Solo con el pedido `ready` y vigente. */
    async download(
      session: SessionLocals,
      tenantId: string,
      exportId: string,
    ): Promise<ExportDownloadDto> {
      await requireTenant(tenantId);
      const row = await findExport(tenantId, exportId);
      const now = clock.now();
      if (
        row.status !== "ready" ||
        row.storageKey === null ||
        row.expiresAt === null ||
        row.expiresAt.getTime() <= now.getTime()
      ) {
        throw new CodedError("La exportacion no esta disponible para descargar", 409, "CONFLICT");
      }
      const expiresAt = new Date(
        Math.min(now.getTime() + EXPORT_DOWNLOAD_TTL_SECONDS * 1000, row.expiresAt.getTime()),
      );
      let url: string;
      try {
        url = await storage.signedDownloadUrl(row.storageKey, expiresAt);
      } catch (error) {
        if (error instanceof ExportStorageError) {
          throw new CodedError("Servicio no disponible", 503, "SERVICE_UNAVAILABLE");
        }
        throw error;
      }
      await writeAudit({
        userId: session.userId,
        entity: "DataExport",
        entityId: row.id,
        action: "export.download_signed",
      });
      return ExportDownloadDtoSchema.parse({ url, expiresAt: expiresAt.toISOString() });
    },
  };
}

export type ExportService = ReturnType<typeof createExportService>;
