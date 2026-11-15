import { randomUUID } from "node:crypto";
import {
  LEAD_OPEN_STATUSES,
  LeadEmailPayloadSchema,
  TenantSiteSchema,
  classifyTraffic,
  leadEmailIdempotencyKey,
  type LeadEmailTemplate,
  type LeadSource,
  type ListingLocale,
  utcDayKey,
  type TrafficSignals,
} from "@smartprop/shared";
import { Op } from "sequelize";
import { ConsentModel } from "../../db/models/consent.model.js";
import { ContactModel } from "../../db/models/contact.model.js";
import { LeadActivityModel } from "../../db/models/lead-activity.model.js";
import { LeadModel } from "../../db/models/lead.model.js";
import { ListingModel } from "../../db/models/listing.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { UserModel } from "../../db/models/user.model.js";
import type { Clock } from "../../shared/clock/index.js";
import { createTenantSiteRepository } from "../../db/repositories/tenant-site.repository.js";
import {
  createVisitorEntryRepository,
  type EntryAttribution,
} from "../../db/repositories/visitor-entry.repository.js";
import { validationError } from "../../shared/http/errors.js";
import { enqueue } from "../../shared/outbox/index.js";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import { agentInvalid, listingInvalid, phoneInvalid } from "./leads.errors.js";
import { visitorDayHash, type DailySaltProvider } from "../metrics/metrics.visitor.js";
import { touchLead } from "./leads.loaders.js";
import { normalizePhoneE164 } from "./leads.phone.js";

/**
 * Nucleo de una CONSULTA (L03): resuelve el contacto, el lead y la actividad, y encola los emails. Lo comparten
 * el formulario del sitio (`POST /public/leads`) y la carga manual del panel (`POST /leads`): una sola regla de
 * deduplicacion. TODO corre en la transaccion del request (la que abrio la cadena publica o el panel, ya bajo
 * `app.tenant_id`): si algo falla, el request responde error y NADA queda guardado, ni el email encolado (L03).
 *
 * Reglas (decisiones de contrato de M5, 2026-11-14):
 * - Contacto: prioridad al email, luego telefono E.164 (`libphonenumber`, region AR). Dos tenants nunca comparten
 *   contacto (los indices unicos son por tenant). Un contacto existente NO se modifica.
 * - Lead: nuevo si el contacto no tiene uno ABIERTO sobre la misma publicacion (o la consulta general, sin
 *   publicacion); si lo tiene, se suma una actividad a ese lead. Un lead `won`/`lost` no cuenta como abierto.
 * - Cada consulta suma SIEMPRE una actividad `inquiry` (un reenvio identico tambien: no se descarta).
 * - Emails por outbox (solo IDs): aviso a la inmobiliaria en cada consulta del formulario; confirmacion al
 *   visitante solo cuando el lead es nuevo y el contacto tiene email.
 */

export interface IntakeInput {
  source: LeadSource;
  name: string;
  /** Ya normalizado (minusculas) por `ContactInputSchema`/`PublicLeadRequestSchema`. */
  email?: string | undefined;
  /** Texto compactado (`RawPhoneSchema`): aca se lleva a E.164. */
  phone?: string | undefined;
  listingId?: string | null | undefined;
  message?: string | undefined;
  /** Solo del formulario del sitio. */
  locale?: ListingLocale | undefined;
  /**
   * Solo del formulario del sitio: senales de la propia pagina del formulario. Solo valen si el visitante no dejo un
   * evento de ENTRADA el mismo dia (ver `visitor`).
   */
  attribution?: TrafficSignals | undefined;
  /**
   * Solo del formulario del sitio: IP y user-agent del visitante, ya verificados por la firma HMAC. Se usan SOLO en
   * memoria para calcular el hash diario (el mismo de la ingesta) y unir el lead con el evento de entrada del dia
   * (BUG-M5-06-1). Nunca se guardan ni se loguean.
   */
  visitor?: { ip: string; userAgent: string } | undefined;
  /** Solo del formulario del sitio: version del texto de privacidad que acepto. */
  consentTextVersion?: number | undefined;
  /**
   * Carga manual: `undefined` = el agente de la publicacion (o sin asignar); `null` = sin asignar; un id = ese
   * usuario (debe ser activo del tenant).
   */
  assignedUserId?: string | null | undefined;
  /** Carga manual: el usuario que la hizo (autor de la actividad). Nulo en el formulario. */
  actorUserId?: string | null | undefined;
  /** Formulario del sitio: la publicacion no puede estar en borrador (un borrador no es publico). */
  requirePublishedListing: boolean;
  /** Carga manual: el lead nace "visto" (lo creo un usuario). */
  markSeen: boolean;
  /** Formulario del sitio: encola los emails. La carga manual no avisa a nadie. */
  enqueueEmails: boolean;
}

export interface IntakeResult {
  contactId: string;
  leadId: string;
  activityId: string;
  /** `true` si esta consulta abrio un lead nuevo. */
  leadCreated: boolean;
}

const AGENT_ROLES: ReadonlySet<string> = new Set(["agent", "admin", "owner"]);

export function createIntakeService({
  clock,
  salts,
}: {
  clock: Clock;
  /** Sal diaria de la ingesta de metricas. Sin ella (metricas apagadas) el lead no se une a la entrada. */
  salts?: DailySaltProvider | undefined;
}) {
  const sites = createTenantSiteRepository();
  const entries = createVisitorEntryRepository();
  /** Usuario ACTIVO del tenant con rol de agente, admin o owner; si no, `null` (misma respuesta en todos los casos). */
  async function activeAgentId(userId: string | null | undefined): Promise<string | null> {
    if (!userId) return null;
    const user = await UserModel.findOne({ where: { id: userId, tenantId: requireTenantId() } });
    return user?.isActive && AGENT_ROLES.has(user.role) ? user.id : null;
  }

  async function resolveContact(
    input: IntakeInput,
    phoneE164: string | null,
    now: Date,
  ): Promise<ContactModel> {
    const tenantId = requireTenantId();
    const findExisting = async (): Promise<ContactModel | null> => {
      if (input.email) {
        const byEmail = await ContactModel.findOne({
          where: { tenantId, emailNorm: input.email },
        });
        if (byEmail) return byEmail;
      }
      if (phoneE164) {
        const byPhone = await ContactModel.findOne({ where: { tenantId, phoneE164 } });
        if (byPhone) return byPhone;
      }
      return null;
    };
    const existing = await findExisting();
    if (existing) return existing;
    // `ON CONFLICT DO NOTHING`: dos consultas simultaneas de la misma persona no se pisan (la segunda espera a la
    // primera y despues la relee), asi no hay un 409 ni un 500 por una carrera.
    await ContactModel.bulkCreate(
      [
        {
          tenantId,
          name: input.name,
          emailNorm: input.email ?? null,
          phoneE164,
          createdAt: now,
          updatedAt: now,
        },
      ],
      { ignoreDuplicates: true, returning: false, transaction: requireContext().transaction },
    );
    const created = await findExisting();
    if (!created) throw new Error("No se pudo resolver el contacto de la consulta");
    return created;
  }

  async function enqueueEmail(
    template: LeadEmailTemplate,
    leadId: string,
    activityId: string,
  ): Promise<void> {
    const payload = LeadEmailPayloadSchema.parse({ template, leadId, activityId });
    await enqueue(
      { type: "email", idempotencyKey: leadEmailIdempotencyKey(payload), payload },
      clock,
    );
  }

  return {
    /** Registra una consulta. Lanza 422 si la publicacion, el usuario o el telefono no son validos. */
    async record(input: IntakeInput): Promise<IntakeResult> {
      const tenantId = requireTenantId();
      const now = clock.now();

      // La version del texto de privacidad que vio el visitante debe ser la vigente del sitio publicado (si no, 422: no
      // se registra un consentimiento a un texto distinto). Sin sitio publicado no hay version contra la que comparar.
      if (input.consentTextVersion !== undefined) {
        const published = await sites.findPublished();
        const site = published ? TenantSiteSchema.safeParse(published.config) : null;
        if (site?.success && site.data.legal.privacy.version !== input.consentTextVersion) {
          throw validationError([
            {
              field: "consentTextVersion",
              message: "El texto de privacidad cambió. Recargá la página y volvé a enviar.",
            },
          ]);
        }
      }

      let phoneE164: string | null = null;
      if (input.phone !== undefined) {
        phoneE164 = normalizePhoneE164(input.phone);
        if (phoneE164 === null) throw phoneInvalid();
      }

      // Publicacion de interes: del tenant (y, desde el sitio, no en borrador). Misma respuesta si no existe, es de
      // otro tenant o es un borrador.
      const listing = input.listingId
        ? await ListingModel.findOne({ where: { id: input.listingId, tenantId } })
        : null;
      if (
        input.listingId &&
        (!listing || (input.requirePublishedListing && listing.status === "draft"))
      ) {
        throw listingInvalid();
      }

      let assignedUserId: string | null;
      if (input.assignedUserId === undefined) {
        assignedUserId = await activeAgentId(listing?.agentId);
      } else if (input.assignedUserId === null) {
        assignedUserId = null;
      } else {
        assignedUserId = await activeAgentId(input.assignedUserId);
        if (assignedUserId === null) throw agentInvalid("assignedUserId");
      }

      const contact = await resolveContact(input, phoneE164, now);
      if (input.consentTextVersion !== undefined) {
        await ConsentModel.create({
          tenantId,
          contactId: contact.id,
          textVersion: input.consentTextVersion,
          acceptedAt: now,
        });
      }

      const listingId = listing?.id ?? null;
      const findOpenLead = (): Promise<LeadModel | null> =>
        LeadModel.findOne({
          where: {
            tenantId,
            contactId: contact.id,
            listingId,
            status: { [Op.in]: [...LEAD_OPEN_STATUSES] },
          },
        });
      let lead = await findOpenLead();
      let leadCreated = false;
      if (!lead) {
        // Atribucion (D3): solo en el formulario del sitio, y de la pagina de ENTRADA: se une por el hash diario del
        // visitante (misma funcion y misma sal que la ingesta) con su evento de entrada del dia. Sin evento de entrada
        // (o sin hash) vale la clasificacion de las senales del propio formulario (un referrer del propio dominio no
        // es un origen) y, si no hay ninguna, `direct`.
        let hash: string | null = null;
        let entry: EntryAttribution | null = null;
        if (input.source === "form" && input.visitor && salts) {
          const day = utcDayKey(now);
          hash = visitorDayHash({
            ip: input.visitor.ip,
            userAgent: input.visitor.userAgent,
            tenantId,
            salt: await salts.saltFor(day),
          });
          entry = await entries.findEntry(tenantId, day, hash);
        }
        let traffic: EntryAttribution | ReturnType<typeof classifyTraffic> | null = entry;
        if (!traffic) {
          if (input.attribution) {
            const tenant = await TenantModel.findOne({ where: { id: tenantId } });
            traffic = classifyTraffic(input.attribution, {
              ownHosts: tenant?.domain ? [tenant.domain] : [],
            });
          } else if (input.source === "form") {
            traffic = classifyTraffic(undefined);
          }
        }
        const candidateId = randomUUID();
        await LeadModel.bulkCreate(
          [
            {
              id: candidateId,
              tenantId,
              contactId: contact.id,
              listingId,
              assignedUserId,
              status: "new",
              source: input.source,
              channel: traffic?.channel ?? null,
              platform: traffic?.platform ?? null,
              campaign: traffic?.campaign ?? null,
              visitorDayHash: hash,
              locale: input.locale ?? null,
              seenAt: input.markSeen ? now : null,
              createdAt: now,
              updatedAt: now,
            },
          ],
          { ignoreDuplicates: true, returning: false, transaction: requireContext().transaction },
        );
        // Si dos consultas del mismo contacto abren un lead a la vez, gana el indice unico: las dos terminan en el mismo.
        lead = await findOpenLead();
        if (!lead) throw new Error("No se pudo resolver el lead de la consulta");
        leadCreated = lead.id === candidateId;
      }
      if (!leadCreated) {
        // Una nueva consulta es actividad del lead: se mueve su `updatedAt`.
        await touchLead(lead.id);
      }

      const activity = await LeadActivityModel.create({
        tenantId,
        leadId: lead.id,
        type: "inquiry",
        body: input.message ?? null,
        data: { source: input.source },
        userId: input.actorUserId ?? null,
        createdAt: now,
      });

      if (input.enqueueEmails) {
        await enqueueEmail("lead_new", lead.id, activity.id);
        if (leadCreated && contact.emailNorm !== null) {
          await enqueueEmail("lead_visitor_confirmation", lead.id, activity.id);
        }
      }
      return { contactId: contact.id, leadId: lead.id, activityId: activity.id, leadCreated };
    },
  };
}

export type IntakeService = ReturnType<typeof createIntakeService>;
