import {
  addDays,
  checkTransition,
  toDayKey,
  type CreateListingInput,
  type ListingDetailDto,
  type ListingDto,
  type ListingListQuery,
  type ListingListItemDto,
  type ListingOperation,
  type ListingTransition,
  type ListingTranslationInput,
  type Paginated,
  type PriceCurrency,
  type UpdateListingInput,
  type UserRef,
} from "@smartprop/shared";
import { Op, Transaction } from "sequelize";
import { ListingModel } from "../../db/models/listing.model.js";
import { ListingStatusHistoryModel } from "../../db/models/listing-status-history.model.js";
import { ListingTranslationModel } from "../../db/models/listing-translation.model.js";
import { PropertyModel } from "../../db/models/property.model.js";
import { UserModel } from "../../db/models/user.model.js";
import type { ListingRepository } from "../../db/repositories/listing.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { CodedError, forbidden, notFound, validationError } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import type { OpenWindowsResolver } from "../metrics/metrics.open-windows.js";
import { writeAudit } from "../auth/audit.js";
import { MAX_LIST_PAGE } from "./listing.config.js";
import { AGENT_INVALID, conflict } from "./listing.errors.js";
import { assertPublishable, publishValidationError } from "./listing.publishable.js";
import {
  loadHistory,
  loadTenantInfo,
  loadTranslations,
  loadUserRefs,
  type TenantInfo,
} from "./listing.loaders.js";
import {
  toHistoryDto,
  toListingDetailDto,
  toListingDto,
  toListingListItemDto,
  type TimeContext,
} from "./listing.mapper.js";
import {
  enqueueRevalidation,
  needsRevalidation,
  type RevalidationEvent,
} from "./listing.revalidation.js";
import { allocateSlug } from "./listing.slugs.js";
import type { MediaUrls } from "../property/property.media-urls.js";

/** Ventana de `visits30d`: hoy y los 29 dias anteriores (dias de `Tenant.timezone`). */
export const VISITS_WINDOW_DAYS = 30;

export interface ListingServiceDeps {
  repository: ListingRepository;
  clock: Clock;
  mediaUrls: MediaUrls;
  /** Dias del rango sin resumir (visitas en tiempo real). */
  openWindows: OpenWindowsResolver;
}

/** Datos comerciales con los que nace un borrador (alta o duplicado). */
export interface DraftInput {
  propertyId: string;
  operation: ListingOperation;
  priceAmount?: number | null | undefined;
  priceCurrency: PriceCurrency;
  priceVisible: boolean;
  expensesAmountArs?: number | null | undefined;
  /** D32: ausente = sin financiacion. */
  financingAvailable?: boolean | undefined;
  financingDetail?: string | null | undefined;
  isFeatured: boolean;
  agentId?: string | null | undefined;
  translations: readonly ListingTranslationInput[];
}

/** D32: columnas de financiacion coherentes: sin financiacion el detalle se guarda como `null`. */
export function financingColumns(
  available: boolean,
  detail: string | null,
): { financingAvailable: boolean; financingDetail: string | null } {
  return { financingAvailable: available, financingDetail: available ? detail : null };
}

const withoutDetail = <K extends string>(keys: readonly K[]): K[] =>
  keys.filter((key) => key !== "financingDetail");

const AGENT_ROLES = new Set(["agent", "admin", "owner"]);

const EVENT_BY_TARGET = {
  published: "listing.published",
  paused: "listing.paused",
  closed: "listing.closed",
} as const satisfies Record<string, RevalidationEvent>;

/**
 * Publicaciones (D12, L02, L08). TODO corre en la transaccion del request, ya bajo `app.tenant_id`: el tenant
 * sale del contexto (nunca del body ni de la URL) y una publicacion de otro tenant es invisible (404, nunca
 * 403). Cada cambio escribe el dato, el historial, la auditoria (sin datos personales) y encola la
 * revalidacion del sitio en la misma transaccion. Si el request termina con error 4xx, el middleware hace
 * rollback de todo: nada queda a medias.
 */
export function createListingService({
  repository,
  clock,
  mediaUrls,
  openWindows,
}: ListingServiceDeps) {
  async function timeContext(): Promise<{ time: TimeContext; tenant: TenantInfo }> {
    const tenant = await loadTenantInfo();
    return { time: { now: clock.now(), timeZone: tenant.timezone }, tenant };
  }

  /** La publicacion del tenant del contexto, o 404 (inexistente o de otro tenant, indistinguibles). */
  async function findListing(id: string, lock: boolean): Promise<ListingModel> {
    const listing = await ListingModel.findOne({
      where: { id, tenantId: requireTenantId() },
      ...(lock ? { lock: Transaction.LOCK.UPDATE, transaction: requireContext().transaction } : {}),
    });
    if (!listing) throw notFound();
    return listing;
  }

  /** El agente debe ser un usuario ACTIVO del tenant con rol de agente, admin o owner (misma respuesta en todos los casos). */
  async function assertAgent(agentId: string | null | undefined): Promise<void> {
    if (!agentId) return;
    const user = await UserModel.findOne({ where: { id: agentId, tenantId: requireTenantId() } });
    if (!user || !user.isActive || !AGENT_ROLES.has(user.role)) {
      throw validationError([{ field: "agentId", message: AGENT_INVALID }]);
    }
  }

  async function agentRef(agentId: string | null): Promise<UserRef | null> {
    if (!agentId) return null;
    return (await loadUserRefs([agentId])).get(agentId) ?? null;
  }

  /**
   * Upsert de las traducciones por idioma. El slug se genera del titulo y es unico por tenant + idioma (si
   * choca, sufijo numerico). Una publicacion que ya salio del borrador conserva el slug de sus traducciones
   * (la URL ya pudo indexarse); en un borrador se regenera si cambia el titulo. La asignacion se serializa
   * por idioma con un lock de transaccion (en orden fijo de idioma: sin deadlocks).
   */
  async function writeTranslations(
    listing: ListingModel,
    inputs: readonly ListingTranslationInput[],
  ): Promise<void> {
    const tenantId = requireTenantId();
    const existing = await ListingTranslationModel.findAll({
      where: { tenantId, listingId: listing.id },
    });
    const freeze = listing.status !== "draft";
    const ordered = [...inputs].sort((a, b) => a.locale.localeCompare(b.locale));
    for (const input of ordered) {
      const current = existing.find((row) => row.locale === input.locale);
      if (current && (freeze || current.title === input.title)) {
        await current.update({
          title: input.title,
          description: input.description,
          status: input.status,
        });
        continue;
      }
      await repository.lockSlugSpace(input.locale);
      const slug = await allocateSlug(input.title, (candidates) =>
        repository.findTakenSlugs(input.locale, candidates, current?.id),
      );
      if (current) {
        await current.update({
          slug,
          title: input.title,
          description: input.description,
          status: input.status,
        });
      } else {
        await ListingTranslationModel.create({
          tenantId,
          listingId: listing.id,
          locale: input.locale,
          slug,
          title: input.title,
          description: input.description,
          status: input.status,
        });
      }
    }
  }

  async function buildDto(listing: ListingModel, time: TimeContext): Promise<ListingDto> {
    const translations = (await loadTranslations([listing.id])).get(listing.id) ?? [];
    return toListingDto(listing, translations, await agentRef(listing.agentId), time);
  }

  /**
   * Alta de un borrador (la usan `POST /listings` y el duplicado de un inmueble). No revalida: un borrador no
   * es publico. Una sola publicacion viva por inmueble y operacion (D12): 409 si ya existe.
   */
  async function createDraft(actor: SessionLocals, input: DraftInput): Promise<ListingModel> {
    const tenantId = requireTenantId();
    await assertAgent(input.agentId);
    const live = await ListingModel.findOne({
      where: {
        tenantId,
        propertyId: input.propertyId,
        operation: input.operation,
        status: { [Op.ne]: "closed" },
      },
    });
    if (live) {
      throw conflict("Ya existe una publicación activa de este inmueble para esa operación");
    }
    // Siempre `draft`: ni el estado ni el id ni las fechas se aceptan del body.
    const listing = await ListingModel.create({
      tenantId,
      propertyId: input.propertyId,
      operation: input.operation,
      status: "draft",
      priceAmount: input.priceAmount ?? null,
      priceCurrency: input.priceCurrency,
      priceVisible: input.priceVisible,
      expensesAmountArs: input.expensesAmountArs ?? null,
      ...financingColumns(input.financingAvailable ?? false, input.financingDetail ?? null),
      isFeatured: input.isFeatured,
      agentId: input.agentId ?? null,
    });
    await writeTranslations(listing, input.translations);
    await ListingStatusHistoryModel.create({
      tenantId,
      listingId: listing.id,
      fromStatus: null,
      toStatus: "draft",
      userId: actor.userId,
      createdAt: clock.now(),
    });
    await writeAudit({
      userId: actor.userId,
      entity: "Listing",
      entityId: listing.id,
      action: "listing.create",
      after: { propertyId: input.propertyId, operation: input.operation, status: "draft" },
    });
    return listing;
  }

  return {
    createDraft,

    /** El agente si sigue siendo valido (activo, mismo tenant, rol de agente); si no, `null`. Lo usa el duplicado. */
    async activeAgentOrNull(agentId: string | null): Promise<string | null> {
      if (!agentId) return null;
      const user = await UserModel.findOne({ where: { id: agentId, tenantId: requireTenantId() } });
      return user && user.isActive && AGENT_ROLES.has(user.role) ? user.id : null;
    },

    /** Cartera de publicaciones (P2) con filtros, orden y paginacion. Nunca filas de otro tenant. */
    async list(query: ListingListQuery): Promise<Paginated<ListingListItemDto>> {
      assertPageInRange(query.page);
      const { time } = await timeContext();
      // Ventana de `visits30d` (dias de `Tenant.timezone`), en tiempo real: los dias sin resumir se agregan en vivo del
      // crudo. La MISMA ventana sirve para filtrar y ordenar por visitas sobre TODO el conjunto y para los numeros de la pagina.
      const today = toDayKey(time.now, time.timeZone);
      const from = addDays(today, -(VISITS_WINDOW_DAYS - 1));
      const { windows: open } = await openWindows(
        requireTenantId(),
        { from, to: today },
        time.timeZone,
      );
      const { rows, total } = await repository.search({
        q: query.q,
        status: query.status,
        operation: query.operation,
        propertyTypeId: query.propertyTypeId,
        localityId: query.localityId,
        agentId: query.agentId,
        sorts: query.sorts,
        filters: query.filters,
        timeZone: time.timeZone,
        now: time.now,
        visits: { from, to: today, open },
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      // Una sola agregacion por pagina (sin N+1): leads del tenant y visitas de los ultimos 30 dias.
      const stats = await repository.pageStats(
        rows.map((row) => row.id),
        from,
        today,
        open,
      );
      return {
        items: rows.map((row) =>
          toListingListItemDto(row, time, (id) => mediaUrls.thumbnail(id, "image"), {
            leadCount: stats.leadCount.get(row.id) ?? 0,
            visits30d: stats.visits.get(row.id) ?? 0,
          }),
        ),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.ceil(total / query.pageSize),
      };
    },

    /** Detalle con traducciones e historial de estados. */
    async get(id: string): Promise<ListingDetailDto> {
      const listing = await findListing(id, false);
      const { time } = await timeContext();
      const history = await loadHistory(listing.id);
      const users = await loadUserRefs(
        [listing.agentId, ...history.map((row) => row.userId)].filter(
          (value): value is string => value !== null,
        ),
      );
      const translations = (await loadTranslations([listing.id])).get(listing.id) ?? [];
      const dto = toListingDto(
        listing,
        translations,
        listing.agentId ? (users.get(listing.agentId) ?? null) : null,
        time,
      );
      return toListingDetailDto(
        dto,
        history.map((row) => toHistoryDto(row, users)),
      );
    },

    /** L02 · alta de un borrador. El inmueble debe ser del tenant (404 si no: indistinguible de inexistente). */
    async create(actor: SessionLocals, input: CreateListingInput): Promise<ListingDto> {
      const tenantId = requireTenantId();
      // Se bloquea el inmueble: dos altas simultaneas de la misma operacion se serializan (la segunda ve a la primera).
      const property = await PropertyModel.findOne({
        where: { id: input.propertyId, tenantId },
        lock: Transaction.LOCK.NO_KEY_UPDATE,
        transaction: requireContext().transaction,
      });
      if (!property) throw notFound();
      const listing = await createDraft(actor, input);
      return buildDto(listing, (await timeContext()).time);
    },

    /**
     * `PUT /listings/:id`: reemplaza los datos comerciales (el inmueble, la operacion y el estado no cambian) y
     * hace upsert de las traducciones por idioma. Una cerrada no admite ningun cambio (409 `LISTING_CLOSED`).
     */
    async update(actor: SessionLocals, id: string, input: UpdateListingInput): Promise<ListingDto> {
      const listing = await findListing(id, true);
      if (listing.status === "closed") {
        throw new CodedError(
          "La publicación está cerrada: no se puede modificar. Cree una publicación nueva.",
          409,
          "LISTING_CLOSED",
        );
      }
      // Solo se valida el agente si CAMBIA: reeditar una publicacion no falla porque el agente actual se dio de baja.
      if (input.agentId && input.agentId !== listing.agentId) await assertAgent(input.agentId);
      const live = listing.status !== "draft";
      if (live && (input.priceAmount ?? null) === null) {
        // El precio es obligatorio para todo lo que no sea borrador (D15.8): se avisa antes de que lo rechace la base.
        throw publishValidationError([
          {
            field: "listing.priceAmount",
            code: "PRICE_REQUIRED",
            message: "El precio es obligatorio aunque no se muestre",
          },
        ]);
      }
      if (live) {
        // Orden de locks: listing (ya tomado) y luego property, como al publicar.
        await PropertyModel.findOne({
          where: { id: listing.propertyId, tenantId: requireTenantId() },
          lock: Transaction.LOCK.NO_KEY_UPDATE,
          transaction: requireContext().transaction,
        });
      }
      const before = {
        priceAmount: listing.priceAmount,
        priceCurrency: listing.priceCurrency,
        priceVisible: listing.priceVisible,
        expensesAmountArs: listing.expensesAmountArs,
        financingAvailable: listing.financingAvailable,
        financingDetail: listing.financingDetail,
        isFeatured: listing.isFeatured,
        agentId: listing.agentId,
      };
      // D32 (expand): `financingAvailable` ausente = SIN CAMBIOS (un panel anterior no manda el campo); `financingDetail`
      // ausente = sin cambios, `null` = borrar. Sin financiacion no hay detalle.
      const next = {
        priceAmount: input.priceAmount ?? null,
        priceCurrency: input.priceCurrency,
        priceVisible: input.priceVisible,
        expensesAmountArs: input.expensesAmountArs ?? null,
        ...financingColumns(
          input.financingAvailable ?? listing.financingAvailable,
          input.financingDetail === undefined ? listing.financingDetail : input.financingDetail,
        ),
        isFeatured: input.isFeatured,
        agentId: input.agentId ?? null,
      };
      await listing.update(next);
      if (input.translations) await writeTranslations(listing, input.translations);
      // Una publicacion fuera del borrador debe seguir siendo publicable tras la edicion (descripcion vacia,
      // titulo corto, precio invalido...): se valida con lo escrito en esta transaccion y, si falla, el 422
      // deshace todo.
      if (live) await assertPublishable(listing, (await timeContext()).tenant);

      const changed = (Object.keys(next) as (keyof typeof next)[]).filter(
        (key) => before[key] !== next[key],
      );
      await writeAudit({
        userId: actor.userId,
        entity: "Listing",
        entityId: listing.id,
        action: "listing.update",
        // El detalle de financiacion es texto libre: la auditoria solo deja constancia de que cambio.
        before: pick(before, withoutDetail(changed)),
        after: {
          ...pick(next, withoutDetail(changed)),
          ...(changed.includes("financingDetail") ? { financingDetailEdited: true } : {}),
          ...(input.translations ? { translationsEdited: true } : {}),
        },
      });
      // Sin cambios reales (mismos datos y sin traducciones en el body) no hay nada que revalidar.
      if (needsRevalidation(listing.status) && (changed.length > 0 || input.translations)) {
        await enqueueRevalidation(
          {
            listingId: listing.id,
            propertyId: listing.propertyId,
            event: "listing.updated",
          },
          clock,
        );
      }
      return buildDto(listing, (await timeContext()).time);
    },

    /** Solo se elimina un borrador (D10 y L02: el resto conserva su historial). El rol lo filtra la ruta. */
    async remove(actor: SessionLocals, id: string): Promise<void> {
      const listing = await findListing(id, true);
      if (listing.status === "closed") {
        throw new CodedError(
          "La publicación está cerrada y no se puede eliminar",
          409,
          "LISTING_CLOSED",
        );
      }
      if (listing.status !== "draft") {
        throw conflict("Solo se puede eliminar un borrador. Desactive o cierre la publicación.");
      }
      await ListingModel.destroy({ where: { id: listing.id, tenantId: requireTenantId() } });
      await writeAudit({
        userId: actor.userId,
        entity: "Listing",
        entityId: listing.id,
        action: "listing.delete",
        before: { propertyId: listing.propertyId, operation: listing.operation, status: "draft" },
      });
    },

    /**
     * L02 · transicion de estado. La publicacion se lee con `SELECT ... FOR UPDATE`: dos transiciones
     * simultaneas se serializan y la segunda ve el estado nuevo (una gana, la otra 409). `checkTransition` (de
     * `@smartprop/shared`) decide arista y rol; publicar valida los datos reales (L02: "valida campos
     * obligatorios") y responde 422 con la lista por campo SIN tocar nada.
     */
    async transition(
      actor: SessionLocals,
      id: string,
      input: ListingTransition,
    ): Promise<ListingDto> {
      const listing = await findListing(id, true);
      const from = listing.status;
      const check = checkTransition(from, input.to, actor.role);
      if (!check.ok) {
        switch (check.code) {
          case "LISTING_CLOSED":
            throw new CodedError(
              "La publicación está cerrada y no se puede reabrir. Cree una publicación nueva.",
              409,
              "LISTING_CLOSED",
            );
          case "INVALID_TRANSITION":
            throw new CodedError(
              "La publicación no puede pasar a ese estado desde el actual",
              409,
              "INVALID_TRANSITION",
            );
          case "FORBIDDEN":
            throw forbidden();
        }
      }

      const tenantId = requireTenantId();
      const { time, tenant } = await timeContext();
      if (input.to === "published") {
        // Orden de locks: listing (ya tomado) y luego property. Con el inmueble bloqueado, quitar la ultima
        // foto o la localidad en otra transaccion espera a este commit (y luego ve una publicada y la rechaza).
        const property = await PropertyModel.findOne({
          where: { id: listing.propertyId, tenantId },
          lock: Transaction.LOCK.NO_KEY_UPDATE,
          transaction: requireContext().transaction,
        });
        if (!property) throw notFound();
        await assertPublishable(listing, tenant);
      }

      const now = clock.now();
      const closing = input.to === "closed";
      await listing.update({
        status: check.next,
        ...(from === "draft" && input.to === "published" ? { publishedAt: now } : {}),
        ...(closing ? { closedReason: input.reason ?? null, closedAt: now } : {}),
      });
      await ListingStatusHistoryModel.create({
        tenantId,
        listingId: listing.id,
        fromStatus: from,
        toStatus: check.next,
        closedReason: closing ? (input.reason ?? null) : null,
        userId: actor.userId,
        createdAt: now,
      });
      await writeAudit({
        userId: actor.userId,
        entity: "Listing",
        entityId: listing.id,
        action: "listing.transition",
        before: { status: from },
        after: { status: check.next, ...(closing ? { closedReason: input.reason } : {}) },
      });
      const event: RevalidationEvent =
        input.to === "published" && from === "paused"
          ? "listing.reactivated"
          : EVENT_BY_TARGET[input.to];
      await enqueueRevalidation(
        {
          listingId: listing.id,
          propertyId: listing.propertyId,
          event,
        },
        clock,
      );
      return buildDto(listing, time);
    },
  };
}

export type ListingService = ReturnType<typeof createListingService>;

function pick<T extends object, K extends keyof T>(
  source: T,
  keys: readonly K[],
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of keys) out[String(key)] = source[key];
  return out;
}

/** 422 si la pagina pedida supera el tope (ver `MAX_LIST_PAGE`). Compartido por los listados de inmuebles y publicaciones. */
export function assertPageInRange(page: number): void {
  if (page > MAX_LIST_PAGE) {
    throw validationError([
      { field: "page", message: `La página no puede superar ${String(MAX_LIST_PAGE)}` },
    ]);
  }
}
