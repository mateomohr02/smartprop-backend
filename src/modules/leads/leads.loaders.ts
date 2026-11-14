import type { UserRef } from "@smartprop/shared";
import { ConsentModel } from "../../db/models/consent.model.js";
import { ContactModel } from "../../db/models/contact.model.js";
import { LeadActivityModel } from "../../db/models/lead-activity.model.js";
import { LeadModel } from "../../db/models/lead.model.js";
import { VisitModel } from "../../db/models/visit.model.js";
import { requireTenantId } from "../../shared/tenancy/index.js";
import { loadTranslations } from "../listing/listing.loaders.js";

/**
 * Cargas por lote del CRM (sin N+1). Todas filtran por el `tenantId` del contexto, nunca por uno que llegue del
 * request; RLS lo vuelve a imponer en la base.
 */

/** Titulo de cada publicacion: el del idioma por defecto si existe, si no el primero; `null` si no tiene. */
export async function loadListingTitles(
  listingIds: readonly (string | null)[],
): Promise<Map<string, string | null>> {
  const ids = [...new Set(listingIds.filter((id): id is string => id !== null))];
  const translations = await loadTranslations(ids);
  const out = new Map<string, string | null>();
  for (const id of ids) {
    const own = translations.get(id) ?? [];
    out.set(id, (own.find((t) => t.locale === "es") ?? own[0])?.title ?? null);
  }
  return out;
}

export async function loadContact(contactId: string): Promise<ContactModel | null> {
  return ContactModel.findOne({ where: { id: contactId, tenantId: requireTenantId() } });
}

/** El ultimo consentimiento aceptado por el contacto. */
export async function loadLatestConsent(contactId: string): Promise<ConsentModel | null> {
  return ConsentModel.findOne({
    where: { tenantId: requireTenantId(), contactId },
    order: [
      ["acceptedAt", "DESC"],
      ["id", "DESC"],
    ],
  });
}

/** Linea de tiempo del lead, la mas antigua primero. */
export async function loadActivities(leadId: string): Promise<LeadActivityModel[]> {
  return LeadActivityModel.findAll({
    where: { tenantId: requireTenantId(), leadId },
    order: [
      ["createdAt", "ASC"],
      ["id", "ASC"],
    ],
  });
}

/** Visitas del lead, por fecha. */
export async function loadVisits(leadId: string): Promise<VisitModel[]> {
  return VisitModel.findAll({
    where: { tenantId: requireTenantId(), leadId },
    order: [
      ["scheduledAt", "ASC"],
      ["id", "ASC"],
    ],
  });
}

export type UserRefMap = ReadonlyMap<string, UserRef>;

/** Ids de usuarios (agentes, autores) que aparecen en un conjunto de filas, sin nulos. */
export function userIdsOf(ids: readonly (string | null)[]): string[] {
  return [...new Set(ids.filter((id): id is string => id !== null))];
}

/**
 * Mueve el `updatedAt` del lead (toda actividad suya cuenta: una consulta nueva, una nota, una visita). Sequelize
 * fija `updatedAt` en cada UPDATE; el valor que se escribe (`id = id`) es el que ya tiene, asi que no cambia nada mas.
 */
export async function touchLead(leadId: string): Promise<void> {
  await LeadModel.update({ id: leadId }, { where: { id: leadId, tenantId: requireTenantId() } });
}
