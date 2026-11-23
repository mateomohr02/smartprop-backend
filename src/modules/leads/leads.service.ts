import {
  checkLeadTransition,
  type CreateLeadActivity,
  type CreateManualLead,
  type LeadActivityDto,
  type LeadDetailDto,
  type LeadListDto,
  type LeadListQuery,
  type TransitionLead,
  type UpdateLead,
} from "@smartprop/shared";
import { Transaction } from "sequelize";
import { LeadActivityModel } from "../../db/models/lead-activity.model.js";
import { LeadModel } from "../../db/models/lead.model.js";
import { ListingModel } from "../../db/models/listing.model.js";
import { UserModel } from "../../db/models/user.model.js";
import type { LeadRepository } from "../../db/repositories/lead.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { CodedError, forbidden, notFound, validationError } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import { writeAudit } from "../auth/audit.js";
import { loadTenantInfo, loadUserRefs } from "../listing/listing.loaders.js";
import { MAX_LEADS_LIST_PAGE } from "./leads.config.js";
import { agentInvalid, listingInvalid, translateDbError } from "./leads.errors.js";
import type { IntakeService } from "./leads.intake.js";
import {
  loadActivities,
  loadContact,
  loadLatestConsent,
  loadListingTitles,
  loadVisits,
  touchLead,
  userIdsOf,
} from "./leads.loaders.js";
import {
  toActivityDto,
  toLeadDetailDto,
  toLeadListItemDto,
  visitModelToDto,
} from "./leads.mapper.js";

export interface LeadServiceDeps {
  repository: LeadRepository;
  intake: IntakeService;
  clock: Clock;
}

const AGENT_ROLES: ReadonlySet<string> = new Set(["agent", "admin", "owner"]);

/** 422 si la pagina pedida supera el tope (ver `MAX_LEADS_LIST_PAGE`). */
export function assertLeadsPageInRange(page: number): void {
  if (page > MAX_LEADS_LIST_PAGE) {
    throw validationError([
      { field: "page", message: `La página no puede superar ${String(MAX_LEADS_LIST_PAGE)}` },
    ]);
  }
}

/**
 * CRM de leads del panel (D6, L04). TODO corre en la transaccion del request, ya bajo `app.tenant_id`: el tenant
 * sale del contexto (nunca del body ni de la URL) y un lead de otro tenant es invisible (404, nunca 403). Todos los
 * usuarios del tenant ven y mueven cualquier lead (D6, D10). Cada cambio de estado deja una `LeadActivity` con su
 * autor; la reasignacion deja una fila de `AuditLog` (sin datos personales: solo ids).
 */
export function createLeadService({ repository, intake, clock }: LeadServiceDeps) {
  /** El lead del tenant del contexto, o 404 (inexistente o de otro tenant, indistinguibles). */
  async function findLead(id: string, lock: boolean): Promise<LeadModel> {
    const lead = await LeadModel.findOne({
      where: { id, tenantId: requireTenantId() },
      ...(lock ? { lock: Transaction.LOCK.UPDATE, transaction: requireContext().transaction } : {}),
    });
    if (!lead) throw notFound();
    return lead;
  }

  /** Usuario ACTIVO del tenant con rol de agente, admin o owner; si no, 422 (misma respuesta en todos los casos). */
  async function assertAssignee(userId: string): Promise<void> {
    const user = await UserModel.findOne({ where: { id: userId, tenantId: requireTenantId() } });
    if (!user?.isActive || !AGENT_ROLES.has(user.role)) throw agentInvalid("assignedUserId");
  }

  async function assertListing(listingId: string): Promise<void> {
    const listing = await ListingModel.findOne({
      where: { id: listingId, tenantId: requireTenantId() },
    });
    if (!listing) throw listingInvalid();
  }

  /** Detalle completo del lead (P5). */
  async function buildDetail(lead: LeadModel): Promise<LeadDetailDto> {
    const contact = await loadContact(lead.contactId);
    if (!contact) throw new Error("El lead no tiene contacto");
    const [consent, activities, visits] = await Promise.all([
      loadLatestConsent(contact.id),
      loadActivities(lead.id),
      loadVisits(lead.id),
    ]);
    const users = await loadUserRefs(
      userIdsOf([
        lead.assignedUserId,
        ...activities.map((activity) => activity.userId),
        ...visits.map((visit) => visit.agentId),
      ]),
    );
    const titles = await loadListingTitles([lead.listingId, ...visits.map((v) => v.listingId)]);
    const contactRef = { id: contact.id, name: contact.name };
    return toLeadDetailDto({
      lead,
      contact,
      listingTitle: lead.listingId ? (titles.get(lead.listingId) ?? null) : null,
      assignedUser: lead.assignedUserId ? (users.get(lead.assignedUserId) ?? null) : null,
      consent,
      activities,
      visits: visits.map((visit) =>
        visitModelToDto(visit, contactRef, (id) => titles.get(id) ?? null, users),
      ),
      users,
    });
  }

  return {
    /** Bandeja (P4) con filtros y paginacion. */
    async list(actor: SessionLocals, query: LeadListQuery): Promise<LeadListDto> {
      assertLeadsPageInRange(query.page);
      const tenant = await loadTenantInfo();
      // "Mis leads": el usuario sale de la SESION, nunca de un parametro.
      const assignee =
        query.assignee === "me"
          ? actor.userId
          : query.assignee === "unassigned"
            ? "unassigned"
            : query.assignee;
      const { rows, total } = await repository.searchLeads({
        q: query.q,
        status: query.status,
        source: query.source,
        channel: query.channel,
        lostReason: query.lostReason,
        listingId: query.listingId,
        assignee,
        unseen: query.unseen,
        from: query.from,
        to: query.to,
        timeZone: tenant.timezone,
        sorts: query.sorts,
        filters: query.filters,
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      return {
        items: rows.map(toLeadListItemDto),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.ceil(total / query.pageSize),
      };
    },

    /** Detalle (P5). La primera vez que un usuario abre el lead se registra `seenAt` (no es un estado, L04). */
    async get(id: string): Promise<LeadDetailDto> {
      const lead = await findLead(id, false);
      if (lead.seenAt === null) {
        const now = clock.now();
        // Condicional y `silent`: abrirlo no cambia `updatedAt`, y dos aperturas simultaneas no se pisan.
        await LeadModel.update(
          { seenAt: now },
          { where: { id: lead.id, tenantId: requireTenantId(), seenAt: null }, silent: true },
        );
        lead.seenAt = now;
      }
      return buildDetail(lead);
    },

    /**
     * Carga manual (P4, D6): consulta por WhatsApp, telefono u oficina. Misma deduplicacion que el formulario:
     * si el contacto ya tiene un lead abierto sobre esa publicacion, la consulta se suma a ese lead. Sin
     * consentimiento (no hay formulario) ni emails.
     */
    async createManual(actor: SessionLocals, input: CreateManualLead): Promise<LeadDetailDto> {
      const result = await intake
        .record({
          source: input.source,
          name: input.name,
          email: input.email,
          phone: input.phone,
          listingId: input.listingId,
          message: input.message,
          assignedUserId: input.assignedUserId,
          actorUserId: actor.userId,
          requirePublishedListing: false,
          markSeen: true,
          enqueueEmails: false,
        })
        .catch(translateDbError);
      return buildDetail(await findLead(result.leadId, false));
    },

    /** Reasigna el lead y/o cambia la publicacion de interes. No cambia el estado ni los datos del contacto. */
    async update(actor: SessionLocals, id: string, input: UpdateLead): Promise<LeadDetailDto> {
      const lead = await findLead(id, true);
      if (input.assignedUserId) await assertAssignee(input.assignedUserId);
      if (input.listingId) await assertListing(input.listingId);
      const before = { assignedUserId: lead.assignedUserId, listingId: lead.listingId };
      await lead
        .update({
          ...(input.assignedUserId !== undefined ? { assignedUserId: input.assignedUserId } : {}),
          ...(input.listingId !== undefined ? { listingId: input.listingId } : {}),
        })
        .catch(translateDbError);
      await writeAudit({
        userId: actor.userId,
        entity: "Lead",
        entityId: lead.id,
        action: "lead.update",
        before,
        after: { assignedUserId: lead.assignedUserId, listingId: lead.listingId },
      });
      return buildDetail(lead);
    },

    /** L04 · cambio de estado. Crea la actividad `status_change`, fija `firstResponseAt` y el motivo de pérdida. */
    async transition(
      actor: SessionLocals,
      id: string,
      input: TransitionLead,
    ): Promise<LeadDetailDto> {
      // Con el lead bloqueado, dos transiciones simultaneas se serializan: la segunda ve el estado nuevo.
      const lead = await findLead(id, true);
      const check = checkLeadTransition(lead.status, input.to, actor.role, input.lostReason);
      if (!check.ok) {
        switch (check.code) {
          case "INVALID_TRANSITION":
            throw new CodedError(
              "El lead no puede pasar a ese estado desde el actual",
              409,
              "INVALID_TRANSITION",
            );
          case "FORBIDDEN":
            throw forbidden();
          case "VALIDATION_ERROR":
            throw validationError([
              {
                field: "lostReason",
                message:
                  input.to === "lost"
                    ? "Indicá por qué se perdió el lead"
                    : "El motivo solo corresponde a un lead perdido",
              },
            ]);
        }
      }
      const now = clock.now();
      const from = lead.status;
      await lead
        .update({
          status: check.next,
          lostReason: check.lostReason,
          // El primer cambio de estado (cualquiera) define el tiempo de primera respuesta (D3).
          ...(check.setsFirstResponse && lead.firstResponseAt === null
            ? { firstResponseAt: now }
            : {}),
        })
        .catch(translateDbError);
      await LeadActivityModel.create({
        tenantId: requireTenantId(),
        leadId: lead.id,
        type: "status_change",
        body: null,
        data: { from, to: check.next, lostReason: check.lostReason },
        userId: actor.userId,
        createdAt: now,
      });
      return buildDetail(lead);
    },

    /** Una nota o una llamada en la linea de tiempo. Los demas tipos los genera el sistema. */
    async addActivity(
      actor: SessionLocals,
      id: string,
      input: CreateLeadActivity,
    ): Promise<LeadActivityDto> {
      const lead = await findLead(id, false);
      const now = clock.now();
      const activity = await LeadActivityModel.create({
        tenantId: requireTenantId(),
        leadId: lead.id,
        type: input.type,
        body: input.body,
        data: null,
        userId: actor.userId,
        createdAt: now,
      });
      await touchLead(lead.id);
      const users = await loadUserRefs([actor.userId]);
      return toActivityDto(activity, users);
    },
  };
}

export type LeadService = ReturnType<typeof createLeadService>;
