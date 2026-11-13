import { CLOUDINARY_ROOT_FOLDER } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { TenantModel } from "../../db/models/tenant.model.js";
import {
  MediaStorageError,
  type CloudinaryResourceType,
  type MediaStorage,
} from "../../integrations/cloudinary/index.js";
import type { Clock } from "../../shared/clock/index.js";
import type { RunnerLogger } from "../../shared/outbox/index.js";
import { sanitizeError } from "../../shared/outbox/index.js";
import {
  requireContext,
  withSystemContext,
  withTenantContext,
} from "../../shared/tenancy/index.js";

export interface SweepDeps {
  sequelize: Sequelize;
  storage: MediaStorage;
  logger?: RunnerLogger;
  /** Antiguedad minima (ms) de un archivo para considerarlo huerfano: una subida puede estar por registrarse. */
  graceMs: number;
  /** Tope de paginas por tipo y tenant en una pasada (acota el trabajo y las llamadas al proveedor). */
  maxPagesPerType?: number;
}

export interface SweepSummary {
  tenants: number;
  scanned: number;
  orphans: number;
  destroyed: number;
  /** `destroy` que fallaron (se reintentan en la proxima pasada). */
  destroyFailed: number;
  tenantErrors: number;
}

const TYPES: readonly CloudinaryResourceType[] = ["image", "video"];
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * BARRIDO DE HUERFANOS DE CLOUDINARY (cron `media-orphans`). Dos origenes de huerfanos: subidas directas que
 * nunca se registraron (el navegador subio y no llamo a la API) y archivos cuyo `destroy` fallo tras borrar la
 * fila. Ambos son "archivo en la carpeta del tenant sin fila de `PropertyMedia`". Por cada tenant:
 * 1. lista en el proveedor SOLO `smartprop/<tenantId>/properties/` (prefijo armado desde el id del tenant que se
 *    procesa, nunca desde el proveedor ni un request);
 * 2. descarta lo mas reciente que la gracia y todo id que no cumpla EXACTAMENTE `<carpeta>/<propertyId>/<archivo>`;
 * 3. consulta (transaccion corta con su `app.tenant_id`, `tenantId` en el where) cuales estan registrados y
 *    destruye el resto FUERA de toda transaccion. Idempotente: un `destroy` fallido o ya hecho se resuelve en la
 *    pasada siguiente.
 * Sin ids ni nombres en los logs: solo conteos.
 */
export async function sweepMediaOrphans(
  deps: SweepDeps,
  clock: Clock,
  options: { tenantIds?: readonly string[] } = {},
): Promise<SweepSummary> {
  const { sequelize, storage, logger } = deps;
  const maxPages = deps.maxPagesPerType ?? 50;
  const summary: SweepSummary = {
    tenants: 0,
    scanned: 0,
    orphans: 0,
    destroyed: 0,
    destroyFailed: 0,
    tenantErrors: 0,
  };
  const all = await withSystemContext(sequelize, async () => {
    const tenants = await TenantModel.findAll({ attributes: ["id"], order: [["id", "ASC"]] });
    return tenants.map((tenant) => tenant.id);
  });
  const only = options.tenantIds ? new Set(options.tenantIds) : undefined;
  const tenantIds = only ? all.filter((id) => only.has(id)) : all;
  summary.tenants = tenantIds.length;
  const cutoff = clock.now().getTime() - deps.graceMs;

  for (const tenantId of tenantIds) {
    try {
      const prefix = `${CLOUDINARY_ROOT_FOLDER}/${tenantId}/properties/`;
      const own = new RegExp(`^${escapeRegex(prefix)}${UUID}/[A-Za-z0-9_-]{1,128}$`);
      const candidates: Array<{ publicId: string; resourceType: CloudinaryResourceType }> = [];
      for (const resourceType of TYPES) {
        let cursor: string | undefined;
        for (let page = 0; page < maxPages; page += 1) {
          const listed = await storage.listResources(prefix, resourceType, cursor);
          for (const resource of listed.resources) {
            summary.scanned += 1;
            if (!own.test(resource.publicId)) continue;
            // Sin fecha de subida no se puede saber si es reciente: no se toca.
            if (!resource.createdAt || resource.createdAt.getTime() > cutoff) continue;
            candidates.push({ publicId: resource.publicId, resourceType });
          }
          cursor = listed.nextCursor;
          if (!cursor) break;
        }
      }
      if (candidates.length === 0) continue;

      const registered = await withTenantContext(sequelize, tenantId, async () => {
        const rows = await sequelize.query<{ cloudinaryId: string }>(
          `SELECT "cloudinaryId" FROM "PropertyMedia"
           WHERE "tenantId" = $1::uuid AND "cloudinaryId" = ANY($2::text[])`,
          {
            bind: [tenantId, candidates.map((c) => c.publicId)],
            type: QueryTypes.SELECT,
            transaction: requireContext().transaction,
          },
        );
        return new Set(rows.map((row) => row.cloudinaryId));
      });
      const orphans = candidates.filter((c) => !registered.has(c.publicId));
      summary.orphans += orphans.length;
      for (const orphan of orphans) {
        try {
          await storage.destroy(orphan.publicId, orphan.resourceType);
          summary.destroyed += 1;
        } catch (error) {
          summary.destroyFailed += 1;
          logger?.warn(
            {
              op: "destroy",
              errorCode: error instanceof MediaStorageError ? error.code : undefined,
            },
            "media orphan destroy failed",
          );
        }
      }
    } catch (error) {
      summary.tenantErrors += 1;
      logger?.error({ tenantId, error: sanitizeError(error) }, "media-orphans tenant failed");
    }
  }
  return summary;
}
