import {
  LeadActivityDtoSchema,
  type ConsentDto,
  type ContactDto,
  type LeadActivityDto,
  type LeadDetailDto,
  type LeadListItemDto,
  type UserRef,
  type VisitDto,
} from "@smartprop/shared";
import type { ConsentModel } from "../../db/models/consent.model.js";
import type { ContactModel } from "../../db/models/contact.model.js";
import type { LeadActivityModel } from "../../db/models/lead-activity.model.js";
import type { LeadModel } from "../../db/models/lead.model.js";
import type { VisitModel } from "../../db/models/visit.model.js";
import type { LeadSearchRow, VisitSearchRow } from "../../db/repositories/lead.repository.js";

/**
 * Mapeo de las filas del CRM a los DTOs de `@smartprop/shared`. LISTA BLANCA: nunca `tenantId` ni
 * `visitorDayHash` (el hash diario es interno, D3). Todo lo que sale de aca es del PANEL: lleva datos personales
 * del contacto y no se devuelve al sitio, al superadmin (SEC-11) ni a un log.
 */

const iso = (value: Date): string => value.toISOString();
const isoOrNull = (value: Date | null): string | null => (value ? value.toISOString() : null);

export const toUserRef = (id: string | null, name: string | null): UserRef | null =>
  id !== null && name !== null ? { id, name } : null;

export function toLeadListItemDto(row: LeadSearchRow): LeadListItemDto {
  return {
    id: row.id,
    contact: { id: row.contactId, name: row.contactName },
    listing: row.listingId ? { id: row.listingId, title: row.listingTitle } : null,
    source: row.source,
    channel: row.channel,
    platform: row.platform,
    campaign: row.campaign,
    assignedUser: toUserRef(row.assignedUserId, row.assignedUserName),
    status: row.status,
    lostReason: row.lostReason,
    seenAt: isoOrNull(row.seenAt),
    firstResponseAt: isoOrNull(row.firstResponseAt),
    createdAt: iso(row.createdAt),
    updatedAt: iso(row.updatedAt),
  };
}

export function toContactDto(contact: ContactModel): ContactDto {
  return {
    id: contact.id,
    name: contact.name,
    email: contact.emailNorm,
    phone: contact.phoneE164,
    anonymizedAt: isoOrNull(contact.anonymizedAt),
  };
}

export function toConsentDto(consent: ConsentModel): ConsentDto {
  return { textVersion: consent.textVersion, acceptedAt: iso(consent.acceptedAt) };
}

/**
 * Actividad de la linea de tiempo. El `data` tecnico se valida con el schema de shared: si una fila no cumple
 * (no pasa con las escrituras de este modulo), se lanza un error interno en vez de enviar una forma inesperada.
 */
export function toActivityDto(
  activity: LeadActivityModel,
  users: ReadonlyMap<string, UserRef>,
): LeadActivityDto {
  return LeadActivityDtoSchema.parse({
    id: activity.id,
    type: activity.type,
    body: activity.body,
    data: activity.data,
    user: activity.userId ? (users.get(activity.userId) ?? null) : null,
    createdAt: iso(activity.createdAt),
  });
}

export function toVisitDto(row: VisitSearchRow): VisitDto {
  return {
    id: row.id,
    leadId: row.leadId,
    contact: { id: row.contactId, name: row.contactName },
    listing: row.listingId ? { id: row.listingId, title: row.listingTitle } : null,
    agent: toUserRef(row.agentId, row.agentName),
    status: row.status,
    scheduledAt: iso(row.scheduledAt),
    createdAt: iso(row.createdAt),
  };
}

/** Visita de un lead (ya cargada como modelo) con los datos del contacto, la publicacion y el agente. */
export function visitModelToDto(
  visit: VisitModel,
  contact: { id: string; name: string },
  listingTitle: (listingId: string) => string | null,
  users: ReadonlyMap<string, UserRef>,
): VisitDto {
  return {
    id: visit.id,
    leadId: visit.leadId,
    contact,
    listing: visit.listingId ? { id: visit.listingId, title: listingTitle(visit.listingId) } : null,
    agent: visit.agentId ? (users.get(visit.agentId) ?? null) : null,
    status: visit.status,
    scheduledAt: iso(visit.scheduledAt),
    createdAt: iso(visit.createdAt),
  };
}

export interface LeadDetailParts {
  lead: LeadModel;
  contact: ContactModel;
  listingTitle: string | null;
  assignedUser: UserRef | null;
  consent: ConsentModel | null;
  activities: readonly LeadActivityModel[];
  visits: readonly VisitDto[];
  users: ReadonlyMap<string, UserRef>;
}

export function toLeadDetailDto(parts: LeadDetailParts): LeadDetailDto {
  const { lead, contact } = parts;
  return {
    id: lead.id,
    contact: toContactDto(contact),
    listing: lead.listingId ? { id: lead.listingId, title: parts.listingTitle } : null,
    source: lead.source,
    channel: lead.channel,
    platform: lead.platform,
    campaign: lead.campaign,
    assignedUser: parts.assignedUser,
    status: lead.status,
    lostReason: lead.lostReason,
    seenAt: isoOrNull(lead.seenAt),
    firstResponseAt: isoOrNull(lead.firstResponseAt),
    createdAt: iso(lead.createdAt),
    updatedAt: iso(lead.updatedAt),
    landingPageType: lead.landingPageType,
    locale: lead.locale,
    consent: parts.consent ? toConsentDto(parts.consent) : null,
    activities: parts.activities.map((activity) => toActivityDto(activity, parts.users)),
    visits: [...parts.visits],
  };
}
