import type {
  CreateNeighborhoodInput,
  CreateNeighborhoodResponse,
  LocationSearchQuery,
  LocationSearchResultDto,
  PropertyTypeDto,
} from "@smartprop/shared";
import type {
  CatalogRepository,
  FlatCatalog,
  NeighborhoodRow,
} from "../../db/repositories/catalog.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { CodedError, validationError } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { enqueue } from "../../shared/outbox/index.js";
import { requireTenantId } from "../../shared/tenancy/index.js";
import { writeAudit } from "../auth/audit.js";
import type { CatalogConfig } from "./catalog.config.js";
import {
  toCatalogItemDto,
  toLocationSearchResultDto,
  toNeighborhoodDto,
} from "./catalog.mapper.js";
import { assertWithinPendingQuota, baseSlug, pickFreeSlug } from "./catalog.rules.js";

export interface CatalogServiceDeps {
  repository: CatalogRepository;
  clock: Clock;
  config: CatalogConfig;
}

export interface CreateNeighborhoodResult {
  /** `false` si ya existia (aprobado o pendiente propio): se devuelve ese, sin crear nada. */
  created: boolean;
  body: CreateNeighborhoodResponse;
}

/**
 * Catalogo global (D9). TODO corre en la transaccion del request, ya bajo `app.tenant_id`: lo que se ve de
 * los barrios (aprobados + pendientes propios) lo decide RLS, y el tenant sale del contexto, nunca del
 * body. Los pendientes de otros tenants son invisibles: no aparecen en la busqueda ni en `similar`, y no
 * hacen fallar el alta (cada tenant tiene su propio pendiente con ese nombre).
 */
export function createCatalogService({ repository, clock, config }: CatalogServiceDeps) {
  const listFlat = async (catalog: FlatCatalog): Promise<PropertyTypeDto[]> =>
    (await repository.listFlat(catalog)).map(toCatalogItemDto);

  async function similarTo(
    localityId: string,
    name: string,
    excludeId: string,
  ): Promise<LocationSearchResultDto[]> {
    const rows = await repository.searchLocations({
      term: name,
      limit: config.similarLimit,
      kinds: ["neighborhood"],
      localityId,
      excludeIds: [excludeId],
      similarityThreshold: config.similarityThreshold,
      wordSimilarityThreshold: config.wordSimilarityThreshold,
    });
    return rows.map(toLocationSearchResultDto);
  }

  return {
    /** L13 · busca ubicaciones por nombre (tolerante a acentos, mayusculas y tipeos) y por alias. */
    async search(query: LocationSearchQuery): Promise<LocationSearchResultDto[]> {
      const rows = await repository.searchLocations({
        term: query.q,
        limit: query.limit,
        ...(query.kind ? { kinds: [query.kind] } : {}),
        ...(query.countryCode ? { countryCode: query.countryCode } : {}),
        ...(query.provinceId ? { provinceId: query.provinceId } : {}),
        similarityThreshold: config.similarityThreshold,
        wordSimilarityThreshold: config.wordSimilarityThreshold,
      });
      return rows.map(toLocationSearchResultDto);
    },

    /**
     * L13 · alta de un barrio. Si ya existe uno visible con ese nombre (aprobado, alias de uno aprobado o
     * pendiente PROPIO) lo devuelve sin crear. Si no, lo crea `pending_review` para el tenant del contexto
     * (usable de inmediato), deja el aviso al superadmin en el outbox y la auditoria, todo en la misma
     * transaccion.
     */
    async createNeighborhood(
      actor: SessionLocals,
      input: CreateNeighborhoodInput,
    ): Promise<CreateNeighborhoodResult> {
      const tenantId = requireTenantId();
      const locality = await repository.findLocality(input.localityId);
      if (!locality) {
        throw validationError([{ field: "localityId", message: "La localidad no existe" }]);
      }

      const respond = async (
        row: NeighborhoodRow,
        created: boolean,
      ): Promise<CreateNeighborhoodResult> => ({
        created,
        body: {
          neighborhood: toNeighborhoodDto(row, tenantId),
          similar: await similarTo(locality.id, input.name, row.id),
        },
      });

      const existing = await repository.findVisibleNeighborhoodByName(locality.id, input.name);
      if (existing) return respond(existing, false);

      assertWithinPendingQuota(await repository.countOwnPending(), config.maxPendingPerTenant);

      const base = baseSlug(input.name);
      const slug = pickFreeSlug(base, await repository.takenSlugs(locality.id, base));
      const inserted = await repository.insertPendingNeighborhood({
        localityId: locality.id,
        name: input.name,
        slug,
      });
      if (!inserted) {
        // Otra solicitud del mismo tenant lo creo entre el chequeo y el INSERT: se devuelve ese.
        const winner = await repository.findVisibleNeighborhoodByName(locality.id, input.name);
        if (!winner) {
          throw new CodedError("No se pudo crear el barrio. Intente de nuevo.", 409, "CONFLICT");
        }
        return respond(winner, false);
      }

      // Aviso al superadmin (L13): el contexto es de tenant, asi que el job lleva el tenantId de la fila
      // (un job global solo lo puede insertar `system`/`superadmin`, D20). Solo ids en el payload.
      await enqueue(
        {
          type: "admin_alert",
          idempotencyKey: `neighborhood:${inserted.id}:pending-review`,
          payload: { neighborhoodId: inserted.id, event: "neighborhood.pending_review" },
        },
        clock,
      );
      await writeAudit({
        userId: actor.userId,
        entity: "Neighborhood",
        entityId: inserted.id,
        action: "catalog.neighborhood.propose",
        after: { localityId: locality.id, reviewStatus: inserted.reviewStatus },
      });
      return respond(inserted, true);
    },

    listPropertyTypes: () => listFlat("PropertyType"),
    listAmenities: () => listFlat("Amenity"),
    listRoomTypes: () => listFlat("RoomType"),
  };
}

export type CatalogService = ReturnType<typeof createCatalogService>;
