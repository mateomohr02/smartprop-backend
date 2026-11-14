import type { CreateVisit, UpdateVisit, VisitDto, VisitListQuery } from "@smartprop/shared";
import { Transaction } from "sequelize";
import { LeadActivityModel } from "../../db/models/lead-activity.model.js";
import { LeadModel } from "../../db/models/lead.model.js";
import { ListingModel } from "../../db/models/listing.model.js";
import { UserModel } from "../../db/models/user.model.js";
import { VisitModel } from "../../db/models/visit.model.js";
import type { LeadRepository } from "../../db/repositories/lead.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { notFound, validationError } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import { loadTenantInfo, loadUserRefs } from "../listing/listing.loaders.js";
import { agentInvalid, conflict, listingInvalid, translateDbError } from "./leads.errors.js";
import { loadContact, loadListingTitles, touchLead } from "./leads.loaders.js";
import { toVisitDto, visitModelToDto } from "./leads.mapper.js";
import { assertLeadsPageInRange } from "./leads.service.js";

export interface VisitServiceDeps {
  repository: LeadRepository;
  clock: Clock;
}

const AGENT_ROLES: ReadonlySet<string> = new Set(["agent", "admin", "owner"]);

const PAST_DATE = "La fecha de la visita debe ser futura";

/**
 * Agenda simple de visitas (D6, L04). La visita NO cambia sola el estado del lead (decision de contrato de M5):
 * solo la transicion del lead lo hace. Cada alta, reprogramacion, realizacion o cancelacion deja una actividad
 * `visit` en la linea de tiempo del lead, con el id de la visita y el evento (nunca datos personales). Todo corre
 * en la transaccion del request bajo `app.tenant_id`; una visita o un lead de otro tenant es 404.
 */
export function createVisitService({ repository, clock }: VisitServiceDeps) {
  async function findVisit(id: string, lock: boolean): Promise<VisitModel> {
    const visit = await VisitModel.findOne({
      where: { id, tenantId: requireTenantId() },
      ...(lock ? { lock: Transaction.LOCK.UPDATE, transaction: requireContext().transaction } : {}),
    });
    if (!visit) throw notFound();
    return visit;
  }

  /** El agente de una visita: usuario ACTIVO del tenant con rol de agente, admin o owner (422 si no). */
  async function assertAgent(agentId: string): Promise<void> {
    const user = await UserModel.findOne({ where: { id: agentId, tenantId: requireTenantId() } });
    if (!user?.isActive || !AGENT_ROLES.has(user.role)) throw agentInvalid("agentId");
  }

  async function assertListing(listingId: string): Promise<void> {
    const listing = await ListingModel.findOne({
      where: { id: listingId, tenantId: requireTenantId() },
    });
    if (!listing) throw listingInvalid();
  }

  function assertFuture(instant: Date): void {
    if (instant.getTime() <= clock.now().getTime()) {
      throw validationError([{ field: "scheduledAt", message: PAST_DATE }]);
    }
  }

  async function logVisit(
    actor: SessionLocals,
    leadId: string,
    visitId: string,
    event: "scheduled" | "completed" | "canceled" | "rescheduled",
    now: Date,
  ): Promise<void> {
    const tenantId = requireTenantId();
    await LeadActivityModel.create({
      tenantId,
      leadId,
      type: "visit",
      body: null,
      data: { visitId, event },
      userId: actor.userId,
      createdAt: now,
    });
    await touchLead(leadId);
  }

  async function buildDto(visit: VisitModel): Promise<VisitDto> {
    const lead = await LeadModel.findOne({
      where: { id: visit.leadId, tenantId: requireTenantId() },
    });
    const contact = lead ? await loadContact(lead.contactId) : null;
    if (!contact) throw new Error("La visita no tiene contacto");
    const users = await loadUserRefs(visit.agentId ? [visit.agentId] : []);
    const titles = await loadListingTitles([visit.listingId]);
    return visitModelToDto(
      visit,
      { id: contact.id, name: contact.name },
      (id) => titles.get(id) ?? null,
      users,
    );
  }

  return {
    /** Proximas visitas (por defecto las mas cercanas primero). */
    async list(query: VisitListQuery) {
      assertLeadsPageInRange(query.page);
      const tenant = await loadTenantInfo();
      const { rows, total } = await repository.searchVisits({
        status: query.status,
        leadId: query.leadId,
        listingId: query.listingId,
        agentId: query.agentId,
        from: query.from,
        to: query.to,
        timeZone: tenant.timezone,
        order: query.order,
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      return {
        items: rows.map(toVisitDto),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.ceil(total / query.pageSize),
      };
    },

    /** Agenda una visita desde un lead. Por defecto, la publicacion y el agente del lead. */
    async create(actor: SessionLocals, input: CreateVisit): Promise<VisitDto> {
      const tenantId = requireTenantId();
      // El lead viene en el BODY: un lead de otro tenant es 404 igual que uno inexistente.
      const lead = await LeadModel.findOne({
        where: { id: input.leadId, tenantId },
        lock: Transaction.LOCK.NO_KEY_UPDATE,
        transaction: requireContext().transaction,
      });
      if (!lead) throw notFound();
      const scheduledAt = new Date(input.scheduledAt);
      assertFuture(scheduledAt);
      const listingId = input.listingId === undefined ? lead.listingId : input.listingId;
      const agentId = input.agentId === undefined ? lead.assignedUserId : input.agentId;
      if (input.listingId) await assertListing(input.listingId);
      if (input.agentId) await assertAgent(input.agentId);
      const now = clock.now();
      const visit = await VisitModel.create({
        tenantId,
        leadId: lead.id,
        listingId,
        agentId,
        status: "scheduled",
        scheduledAt,
        createdAt: now,
        updatedAt: now,
      }).catch(translateDbError);
      await logVisit(actor, lead.id, visit.id, "scheduled", now);
      return buildDto(visit);
    },

    /** Completar, cancelar o reprogramar (una cosa por vez) y/o cambiar de agente. Solo una visita agendada se modifica. */
    async update(actor: SessionLocals, id: string, input: UpdateVisit): Promise<VisitDto> {
      const visit = await findVisit(id, true);
      const now = clock.now();
      if (
        (input.status !== undefined || input.scheduledAt !== undefined) &&
        visit.status !== "scheduled"
      ) {
        throw conflict(
          visit.status === "completed" ? "La visita ya fue realizada" : "La visita fue cancelada",
        );
      }
      const changes: Partial<Pick<VisitModel, "status" | "scheduledAt" | "agentId">> = {};
      let event: "completed" | "canceled" | "rescheduled" | null = null;
      if (input.status !== undefined) {
        changes.status = input.status;
        event = input.status;
      }
      if (input.scheduledAt !== undefined) {
        const scheduledAt = new Date(input.scheduledAt);
        assertFuture(scheduledAt);
        changes.scheduledAt = scheduledAt;
        event = "rescheduled";
      }
      if (input.agentId !== undefined) {
        if (input.agentId !== null) await assertAgent(input.agentId);
        changes.agentId = input.agentId;
      }
      await visit.update(changes).catch(translateDbError);
      if (event) await logVisit(actor, visit.leadId, visit.id, event, now);
      return buildDto(visit);
    },
  };
}

export type VisitService = ReturnType<typeof createVisitService>;
