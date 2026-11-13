import type {
  CatalogReviewListDto,
  CatalogReviewListQuery,
  CatalogReviewResultDto,
  CorrectCatalogNameInput,
  MergeCatalogItemsInput,
  MergeCatalogItemsResponse,
} from "@smartprop/shared";
import type {
  AdminNeighborhoodRow,
  CatalogAdminRepository,
} from "../../db/repositories/catalog-admin.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { CodedError, notFound, validationError } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { writeAudit } from "../auth/audit.js";
import { toNeighborhoodAdminDto, toReviewItemDto } from "./catalog-admin.mapper.js";
import type { CatalogReferenceRegistry } from "./catalog-references.js";
import type { CatalogConfig } from "./catalog.config.js";
import { baseSlug, pickFreeSlug } from "./catalog.rules.js";

export interface CatalogAdminServiceDeps {
  repository: CatalogAdminRepository;
  references: CatalogReferenceRegistry;
  clock: Clock;
  config: CatalogConfig;
}

const alreadyReviewed = (): CodedError =>
  new CodedError("El barrio ya fue revisado: actualice la bandeja.", 409, "ALREADY_REVIEWED");

const mergeConflict = (message: string): CodedError =>
  new CodedError(message, 409, "MERGE_CONFLICT");

/**
 * Backoffice de catalogo (D9 ampliada, L13: aprobar, corregir nombre, fusionar). Corre en la transaccion
 * del request con el contexto `superadmin` (JWT `aud=admin`, 2FA validado, rol `superadmin`). Cada
 * operacion de escritura:
 *  1. toma el candado de la localidad (serializa revisiones concurrentes y hace confiables las
 *     comprobaciones previas de nombre y slug frente a los unicos parciales),
 *  2. relee el barrio con `FOR UPDATE` y verifica que siga pendiente (si no: `409 ALREADY_REVIEWED`),
 *  3. escribe y deja el `AuditLog` en la misma transaccion (sin datos personales: ids, estado y nombre del
 *     barrio; el `AuditLog` queda sin tenant, es solo del superadmin).
 * Nunca se lee ni se escribe ningun dato de usuarios, contactos o leads: del tenant creador solo se usa el
 * `slug` (en la bandeja) y su id (en el `before` de la auditoria).
 */
export function createCatalogAdminService({
  repository,
  references,
  clock,
  config,
}: CatalogAdminServiceDeps) {
  /** Barrio bloqueado y listo para revisar: 404 si no existe; 409 `ALREADY_REVIEWED` si ya no es un pendiente. */
  async function loadPendingForReview(id: string): Promise<AdminNeighborhoodRow> {
    const localityId = await repository.findLocalityIdOf(id);
    if (!localityId) throw notFound();
    await repository.lockLocality(localityId);
    const row = await repository.findForUpdate(id);
    if (!row) throw notFound();
    // Un alias (fusionado) o un aprobado ya fue resuelto.
    if (row.reviewStatus !== "pending_review" || row.aliasOfId !== null) throw alreadyReviewed();
    // `createdByTenantId` nunca es nulo en un pendiente (CHECK de la tabla); se verifica igual.
    if (row.createdByTenantId === null) throw alreadyReviewed();
    return row;
  }

  /**
   * Slug libre para `row`: el actual si no lo usa nadie (comparacion EXACTA, no por prefijo: un slug truncado
   * por largo no empieza con la base completa); si no, `base`, `base-2`... hasta uno libre. `creatorTenantId`
   * suma los pendientes del mismo creador (unico de slugs pendientes); sin el, solo los aprobados (alias incluidos).
   */
  async function freeSlug(
    row: AdminNeighborhoodRow,
    name: string,
    preferred: string | null,
    creatorTenantId: string | null,
  ): Promise<string> {
    const taken = (slug: string) =>
      repository.isSlugTaken(row.localityId, slug, row.id, creatorTenantId);
    if (preferred !== null && !(await taken(preferred))) return preferred;
    const base = baseSlug(name);
    const tried = new Set<string>(preferred === null ? [] : [preferred]);
    for (let attempt = 0; attempt < 1000; attempt += 1) {
      const candidate = pickFreeSlug(base, tried);
      if (!(await taken(candidate))) return candidate;
      tried.add(candidate);
    }
    throw new CodedError("No se pudo asignar un slug libre.", 409, "CONFLICT");
  }

  return {
    /**
     * Bandeja de revision. `total` es el conteo GLOBAL de la bandeja con ese filtro: con el filtro por
     * defecto (`pending_review`) es el total de pendientes de todos los tenants (la metrica del backoffice).
     */
    async listReviews(query: CatalogReviewListQuery): Promise<CatalogReviewListDto> {
      const { rows, total } = await repository.listReviews({
        status: query.status,
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      const items = [];
      for (const row of rows) {
        const similar = await repository.findSimilar({
          localityId: row.localityId,
          name: row.name,
          excludeId: row.id,
          limit: config.similarLimit,
          similarityThreshold: config.similarityThreshold,
          wordSimilarityThreshold: config.wordSimilarityThreshold,
        });
        items.push(toReviewItemDto(row, similar));
      }
      return { items, page: query.page, pageSize: query.pageSize, total };
    },

    /**
     * L13 · Aprobar. Pasa a `approved` y `createdByTenantId = NULL` (el id del tenant creador no debe poder
     * leerse una vez que el barrio es visible para todos). Si su slug choca con un aprobado de la localidad se
     * reasigna con sufijo numerico. Si ya existe un aprobado con ese nombre: `409 MERGE_CONFLICT` (hay que
     * fusionar, no aprobar un duplicado).
     */
    async approve(actor: SessionLocals, id: string): Promise<CatalogReviewResultDto> {
      const row = await loadPendingForReview(id);
      // Un aprobado (o un alias aprobado, que resuelve a otro destino) con ese nombre: no se crea un duplicado.
      if ((await repository.findApprovedByName(row.localityId, row.name, row.id)).length > 0) {
        throw mergeConflict(
          "Ya existe un barrio aprobado con ese nombre en la localidad: fusione el pendiente con el existente.",
        );
      }
      const slug = await freeSlug(row, row.name, row.slug, null);
      const approved = await repository.markApproved(row.id, slug, clock.now());
      if (!approved) throw alreadyReviewed();
      await writeAudit({
        userId: actor.userId,
        entity: "Neighborhood",
        entityId: row.id,
        action: "catalog.neighborhood.approve",
        before: {
          reviewStatus: row.reviewStatus,
          name: row.name,
          slug: row.slug,
          createdByTenantId: row.createdByTenantId,
        },
        after: { reviewStatus: approved.reviewStatus, name: approved.name, slug: approved.slug },
      });
      return { neighborhood: toNeighborhoodAdminDto(approved) };
    },

    /**
     * L13 · Corregir nombre. Cambia nombre, `nameNorm` (columna generada) y slug; sigue `pending_review`
     * (corregir no aprueba). Si el nombre nuevo ya existe entre los aprobados: `409 MERGE_CONFLICT`
     * (corresponde fusionar). Mismo nombre que el actual: no hace nada.
     */
    async correct(
      actor: SessionLocals,
      id: string,
      input: CorrectCatalogNameInput,
    ): Promise<CatalogReviewResultDto> {
      const row = await loadPendingForReview(id);
      if (input.name === row.name) return { neighborhood: toNeighborhoodAdminDto(row) };

      if ((await repository.findApprovedByName(row.localityId, input.name, row.id)).length > 0) {
        throw mergeConflict(
          "Ya existe un barrio aprobado con ese nombre en la localidad: fusione el pendiente con el existente.",
        );
      }
      const creatorTenantId = row.createdByTenantId as string;
      if (
        await repository.findCreatorPendingByName(
          row.localityId,
          input.name,
          creatorTenantId,
          row.id,
        )
      ) {
        throw new CodedError(
          "La inmobiliaria ya tiene otro barrio pendiente con ese nombre.",
          409,
          "CONFLICT",
        );
      }
      const slug = await freeSlug(row, input.name, null, creatorTenantId);
      const renamed = await repository.renamePending(row.id, input.name, slug, clock.now());
      if (!renamed) throw alreadyReviewed();
      await writeAudit({
        userId: actor.userId,
        entity: "Neighborhood",
        entityId: row.id,
        action: "catalog.neighborhood.correct",
        before: { reviewStatus: row.reviewStatus, name: row.name, slug: row.slug },
        after: { reviewStatus: renamed.reviewStatus, name: renamed.name, slug: renamed.slug },
      });
      return { neighborhood: toNeighborhoodAdminDto(renamed) };
    },

    /**
     * L13 · Fusionar. El origen (pendiente) queda como alias aprobado del destino (`aliasOfId = destino`,
     * `createdByTenantId = NULL`) y TODAS las referencias registradas se reasignan al destino en la misma
     * transaccion (si una falla, no queda alias a medias). El destino debe ser un barrio aprobado, no alias
     * y de la misma localidad: si no, `409 MERGE_CONFLICT`.
     */
    async merge(
      actor: SessionLocals,
      id: string,
      input: MergeCatalogItemsInput,
    ): Promise<MergeCatalogItemsResponse> {
      if (input.targetId === id) {
        throw validationError([
          { field: "targetId", message: "No se puede fusionar un barrio consigo mismo" },
        ]);
      }
      const source = await loadPendingForReview(id);
      const target = await repository.findById(input.targetId);
      if (!target) {
        throw validationError([{ field: "targetId", message: "El barrio destino no existe" }]);
      }
      if (target.localityId !== source.localityId) {
        throw mergeConflict("El barrio destino es de otra localidad.");
      }
      if (target.aliasOfId !== null) {
        throw mergeConflict("El barrio destino es un alias: fusione con el barrio al que apunta.");
      }
      if (target.reviewStatus !== "approved") {
        throw mergeConflict(
          "El barrio destino todavía no está aprobado: apruebe el destino primero.",
        );
      }
      // Un alias puede compartir el nombre normalizado de su destino (o de otro alias del mismo destino), pero
      // NO el de un aprobado que resuelva a otro barrio: la busqueda por ese nombre seria ambigua.
      const sameName = await repository.findApprovedByName(
        source.localityId,
        source.name,
        source.id,
      );
      if (sameName.some((other) => other.resolvesTo !== target.id)) {
        throw mergeConflict(
          "Otro barrio aprobado con el mismo nombre apunta a un destino distinto: la fusion dejaria la busqueda ambigua.",
        );
      }
      // Un mismo destino no admite dos alias con el mismo nombre normalizado (`Neighborhood_alias_name_key`).
      if (sameName.some((other) => other.id !== target.id && other.resolvesTo === target.id)) {
        throw mergeConflict(
          "Ya existe un alias con ese nombre hacia el mismo destino: el pendiente es un duplicado de un alias.",
        );
      }
      // El alias comparte el unico de slugs aprobados: conserva el suyo solo si esta libre.
      const slug = await freeSlug(source, source.name, source.slug, null);
      const alias = await repository.markAlias(source.id, target.id, slug, clock.now());
      if (!alias) throw alreadyReviewed();
      const reassigned = await references.reassign(repository, source.id, target.id);
      await writeAudit({
        userId: actor.userId,
        entity: "Neighborhood",
        entityId: source.id,
        action: "catalog.neighborhood.merge",
        before: {
          reviewStatus: source.reviewStatus,
          name: source.name,
          createdByTenantId: source.createdByTenantId,
        },
        after: { reviewStatus: alias.reviewStatus, aliasOfId: target.id, reassigned },
      });
      return { targetId: target.id, aliasId: alias.id, reassigned };
    },
  };
}

export type CatalogAdminService = ReturnType<typeof createCatalogAdminService>;
