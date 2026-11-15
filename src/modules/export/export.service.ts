import {
  EXPORT_DOWNLOAD_TTL_SECONDS,
  EXPORT_LIST_MAX,
  ExportDownloadDtoSchema,
  ExportDtoSchema,
  ExportListDtoSchema,
  isExportAllowed,
  MAX_EXPORT_DOWNLOADS,
  type ExportDownloadDto,
  type ExportDto,
  type ExportListDto,
  type ExportRequest,
} from "@smartprop/shared";
import { randomUUID } from "node:crypto";
import { Op, type Sequelize } from "sequelize";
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
import type { TotpReauth } from "./export.reauth.js";

export interface ExportServiceDeps {
  sequelize: Sequelize;
  clock: Clock;
  storage: ExportStorage;
  /** Reautenticacion 2FA de cada descarga (D25). */
  reauth: TotpReauth;
}

function activeExportConflict(): CodedError {
  return new CodedError(
    "Ya hay una exportacion en curso o lista para este tenant",
    409,
    "EXPORT_ALREADY_ACTIVE",
  );
}

function downloadLimitReached(): CodedError {
  return new CodedError(
    "La exportacion ya se descargo el maximo de veces permitido",
    409,
    "EXPORT_DOWNLOAD_LIMIT_REACHED",
  );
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
    // Solo un pedido `ready` se puede descargar: en los demas estados no quedan descargas.
    downloadsRemaining:
      row.status === "ready" ? Math.max(0, MAX_EXPORT_DOWNLOADS - row.downloadCount) : 0,
    downloadLimit: MAX_EXPORT_DOWNLOADS,
  });
}

/**
 * Exportacion de datos a pedido, lado del backoffice (M8-04, D24). Corre en el contexto del SUPERADMIN del request:
 *  - Solicitar: valida que el tenant exista y que se pueda exportar (`isExportAllowed`: no `purged`, y `canceled` solo antes
 *    del dia 180), y crea el pedido y su job `export` con `app.audit_tenant_id` (`withAuditTenant`: la base solo deja esos dos
 *    INSERT). NO lee ni escribe datos del tenant: el job los lee despues en el contexto del tenant.
 *  - Estado y descarga: solo metadatos del pedido. El contenido sale unicamente por la URL FIRMADA de 15 minutos del almacen:
 *    la API del superadmin no devuelve datos del tenant. Salvaguardas de D25: 2FA en cada descarga, maximo 3 por pedido, un
 *    pedido activo por tenant, `AuditLog` con el tenant exportado y aviso a SmartProp en cada solicitud y descarga.
 * Un tenant o un pedido que no existe (o que no es de ese tenant) responde 404.
 */
export function createExportService(deps: ExportServiceDeps) {
  const { sequelize, clock, storage, reauth } = deps;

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
      // D25: un pedido ACTIVO por tenant (pedido o en proceso, o listo con descargas disponibles).
      const active = await DataExportModel.findOne({
        where: {
          tenantId,
          status: { [Op.in]: ["requested", "processing", "ready"] },
          downloadCount: { [Op.lt]: MAX_EXPORT_DOWNLOADS },
        },
        attributes: ["id", "tenantId"],
        transaction,
      });
      if (active) throw activeExportConflict();
      return withAuditTenant(sequelize, tenantId, async () => {
        // `ignoreDuplicates` = ON CONFLICT DO NOTHING: una solicitud simultanea que gano el indice unico parcial (un pedido
        // activo por tenant) no aborta la transaccion; se detecta porque la fila propia no aparece.
        const id = randomUUID();
        await DataExportModel.bulkCreate(
          [
            {
              id,
              tenantId,
              datasets: body.datasets,
              format: body.format,
              requestedAt: clock.now(),
            },
          ],
          { ignoreDuplicates: true, returning: false, transaction },
        );
        const row = await DataExportModel.findOne({ where: { id, tenantId }, transaction });
        if (!row) throw activeExportConflict();
        await enqueue(
          { type: "export", idempotencyKey: `export:${row.id}`, payload: { exportId: row.id } },
          clock,
        );
        // Aviso a SmartProp (D25): solo ids.
        await enqueue(
          {
            type: "admin_alert",
            idempotencyKey: `export:${row.id}:requested`,
            payload: { exportId: row.id, event: "export.requested" },
          },
          clock,
        );
        await writeAudit({
          userId: session.userId,
          entity: "DataExport",
          entityId: row.id,
          action: "export.requested",
          after: { tenantId, datasets: body.datasets },
        });
        return toExportDto(row);
      });
    },

    /** Los pedidos del tenant (D25), el mas reciente primero, hasta `EXPORT_LIST_MAX`. Solo metadatos: sin URL ni contenido. */
    async list(tenantId: string): Promise<ExportListDto> {
      await requireTenant(tenantId);
      const { transaction } = requireContext();
      const rows = await DataExportModel.findAll({
        where: { tenantId },
        order: [
          ["requestedAt", "DESC"],
          ["id", "ASC"],
        ],
        limit: EXPORT_LIST_MAX,
        transaction,
      });
      return ExportListDtoSchema.parse(rows.map(toExportDto));
    },

    async status(tenantId: string, exportId: string): Promise<ExportDto> {
      await requireTenant(tenantId);
      return toExportDto(await findExport(tenantId, exportId));
    },

    /**
     * URL firmada de descarga (15 minutos, sin pasar del vencimiento del archivo; D25). Exige el codigo 2FA del superadmin EN
     * CADA descarga y admite 3 por pedido. Cada descarga deja `AuditLog` (con el `tenantId` exportado y quien la hizo) y un
     * `admin_alert` a SmartProp, en la misma transaccion que cuenta la descarga.
     */
    async download(
      session: SessionLocals,
      tenantId: string,
      exportId: string,
      code: string,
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
      if (row.downloadCount >= MAX_EXPORT_DOWNLOADS) throw downloadLimitReached();
      // Reautenticacion ANTES de contar o firmar nada.
      await reauth.verify(session.userId, code, { tenantId, exportId });
      const storageKey = row.storageKey;
      const fileExpiresAt = row.expiresAt;
      return withAuditTenant(sequelize, tenantId, async () => {
        const { transaction } = requireContext();
        // UPDATE condicional atomico: dos descargas simultaneas no pasan de 3 (la segunda reevalua el filtro tras el bloqueo).
        const [counted, countedRows] = await DataExportModel.update(
          { downloadCount: sequelize.literal('"downloadCount" + 1') as unknown as number },
          {
            where: {
              id: exportId,
              tenantId,
              status: "ready",
              downloadCount: { [Op.lt]: MAX_EXPORT_DOWNLOADS },
            },
            returning: true,
            transaction,
          },
        );
        if (counted === 0) {
          // Otra descarga simultanea se llevo la ultima.
          throw downloadLimitReached();
        }
        const downloadNumber = countedRows[0]?.downloadCount ?? row.downloadCount + 1;
        const expiresAt = new Date(
          Math.min(now.getTime() + EXPORT_DOWNLOAD_TTL_SECONDS * 1000, fileExpiresAt.getTime()),
        );
        let url: string;
        try {
          url = await storage.signedDownloadUrl(storageKey, expiresAt);
        } catch (error) {
          if (error instanceof ExportStorageError) {
            throw new CodedError("Servicio no disponible", 503, "SERVICE_UNAVAILABLE");
          }
          throw error;
        }
        await writeAudit({
          userId: session.userId,
          entity: "DataExport",
          entityId: exportId,
          action: "export.downloaded",
          after: { tenantId, downloadNumber },
        });
        await enqueue(
          {
            type: "admin_alert",
            idempotencyKey: `export:${exportId}:downloaded:${downloadNumber}`,
            payload: { exportId, event: "export.downloaded" },
          },
          clock,
        );
        return ExportDownloadDtoSchema.parse({ url, expiresAt: expiresAt.toISOString() });
      });
    },
  };
}

export type ExportService = ReturnType<typeof createExportService>;
