import type { ListingLocale } from "@smartprop/shared";
import { Op, QueryTypes, type Sequelize } from "sequelize";
import type { EmailDomainStatus } from "../../integrations/email/domain-status.js";
import { requireContext } from "../../shared/tenancy/index.js";
import { ContactModel } from "../models/contact.model.js";
import { LeadActivityModel } from "../models/lead-activity.model.js";
import { LeadModel } from "../models/lead.model.js";
import { ListingTranslationModel } from "../models/listing-translation.model.js";
import { TenantModel } from "../models/tenant.model.js";
import { UserModel } from "../models/user.model.js";

/**
 * Lectura de los datos de un email de lead (M5-03). El job del outbox lleva SOLO ids (`leadId`, `activityId`): el
 * nombre, el mensaje y los datos de contacto se leen ACA, dentro de la transaccion del tenant del job
 * (`app.tenant_id` + RLS), y con el `tenantId` del contexto en cada consulta (guard del ORM). Nunca salen del outbox.
 */

/** Ventana del tope de confirmaciones al visitante (L03): una hora. */
export const CONFIRMATION_WINDOW_MS = 3_600_000;
/** Ventana del tope por destinatario: un dia (las 24 h que terminan en la consulta). */
export const RECIPIENT_WINDOW_MS = 86_400_000;
/** Tope de filas leidas para el conteo por destinatario (acotado por el rate limit del formulario). */
const RECIPIENT_WINDOW_MAX_ROWS = 5_000;

export interface LeadEmailTenant {
  slug: string;
  legalName: string | null;
  domain: string | null;
  emailFromAddress: string | null;
  emailFromName: string | null;
  emailReplyTo: string | null;
  emailDomainStatus: EmailDomainStatus;
}

export interface LeadEmailData {
  tenant: LeadEmailTenant;
  lead: { id: string; locale: ListingLocale | null; createdAt: Date; listingTitle: string | null };
  /** `body` = el mensaje que escribio el visitante (dato personal: nunca a un log). */
  activity: { id: string; body: string | null };
  contact: {
    name: string;
    emailNorm: string | null;
    phoneE164: string | null;
    anonymizedAt: Date | null;
  };
  /** Destinatarios del aviso al tenant: el agente asignado (activo) o, sin asignar, el dueno y los administradores activos. */
  recipients: Array<{ id: string; email: string }>;
  /**
   * Posicion de este lead entre los leads del formulario CON email del tenant creados en la hora que termina en el
   * suyo (1 = el primero). Deriva de columnas con el reloj inyectado, asi que la decision del tope es la misma en
   * cada reintento. Solo se calcula para la confirmacion al visitante.
   */
  confirmationRank: number | null;
  /**
   * `emailNorm` de los leads del formulario con email del tenant creados en las 24 h que terminan en el de este lead (el
   * suyo incluido). El handler cuenta los del MISMO destinatario canonico para el tope por destinatario y dia. Solo se
   * calcula para la confirmacion al visitante.
   */
  confirmationDayEmails: string[] | null;
}

export class LeadEmailDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LeadEmailDataError";
  }
}

export interface LoadLeadEmailInput {
  tenantId: string;
  leadId: string;
  activityId: string;
  withConfirmationRank: boolean;
}

const AGENT_ROLES = ["agent", "admin", "owner"] as const;
const FALLBACK_ROLES = ["owner", "admin"] as const;

/**
 * Corre en la transaccion del contexto de tenant. Lanza `LeadEmailDataError` si el lead o la actividad no existen en
 * este tenant (un id de otro tenant tampoco aparece: RLS + `tenantId` explicito), sin repetir ningun valor.
 */
export async function loadLeadEmailData(
  sequelize: Sequelize,
  input: LoadLeadEmailInput,
): Promise<LeadEmailData> {
  const { tenantId, leadId, activityId } = input;
  const { transaction } = requireContext();

  const tenant = await TenantModel.findOne({
    where: { id: tenantId },
    attributes: [
      "id",
      "slug",
      "legalName",
      "domain",
      "emailFromAddress",
      "emailFromName",
      "emailReplyTo",
      "emailDomainStatus",
    ],
    transaction,
  });
  const lead = await LeadModel.findOne({ where: { tenantId, id: leadId }, transaction });
  const activity = await LeadActivityModel.findOne({
    where: { tenantId, id: activityId, leadId, type: "inquiry" },
    transaction,
  });
  if (!tenant || !lead || !activity) throw new LeadEmailDataError("lead o consulta inexistente");
  const contact = await ContactModel.findOne({
    where: { tenantId, id: lead.contactId },
    transaction,
  });
  if (!contact) throw new LeadEmailDataError("contacto inexistente");

  let listingTitle: string | null = null;
  if (lead.listingId) {
    const translations = await ListingTranslationModel.findAll({
      where: { tenantId, listingId: lead.listingId },
      attributes: ["locale", "title"],
      transaction,
    });
    const preferred =
      translations.find((row) => row.locale === lead.locale) ??
      translations.find((row) => row.locale === "es") ??
      translations[0];
    listingTitle = preferred?.title ?? null;
  }

  let recipients: Array<{ id: string; email: string }> = [];
  if (lead.assignedUserId) {
    const assigned = await UserModel.findOne({
      where: {
        tenantId,
        id: lead.assignedUserId,
        isActive: true,
        role: { [Op.in]: [...AGENT_ROLES] },
      },
      attributes: ["id", "email"],
      transaction,
    });
    if (assigned) recipients = [{ id: assigned.id, email: assigned.email }];
  }
  if (recipients.length === 0) {
    const staff = await UserModel.findAll({
      where: { tenantId, isActive: true, role: { [Op.in]: [...FALLBACK_ROLES] } },
      attributes: ["id", "email"],
      order: [["id", "ASC"]],
      transaction,
    });
    recipients = staff.map((user) => ({ id: user.id, email: user.email }));
  }

  let confirmationRank: number | null = null;
  if (input.withConfirmationRank) {
    const windowStart = new Date(lead.createdAt.getTime() - CONFIRMATION_WINDOW_MS);
    const rows = await sequelize.query<{ n: number }>(
      `SELECT count(*)::int AS n
         FROM "Lead" l
         JOIN "Contact" c ON c."id" = l."contactId" AND c."tenantId" = l."tenantId"
        WHERE l."tenantId" = $1::uuid
          AND l."source" = 'form'
          AND c."emailNorm" IS NOT NULL
          AND l."createdAt" > $2::timestamptz
          AND (l."createdAt", l."id") <= ($3::timestamptz, $4::uuid)`,
      {
        bind: [tenantId, windowStart, lead.createdAt, lead.id],
        type: QueryTypes.SELECT,
        transaction,
      },
    );
    confirmationRank = rows[0]?.n ?? 1;
  }

  let confirmationDayEmails: string[] | null = null;
  if (input.withConfirmationRank) {
    const dayStart = new Date(lead.createdAt.getTime() - RECIPIENT_WINDOW_MS);
    const rows = await sequelize.query<{ email: string }>(
      `SELECT c."emailNorm" AS email
         FROM "Lead" l
         JOIN "Contact" c ON c."id" = l."contactId" AND c."tenantId" = l."tenantId"
        WHERE l."tenantId" = $1::uuid
          AND l."source" = 'form'
          AND c."emailNorm" IS NOT NULL
          AND l."createdAt" > $2::timestamptz
          AND (l."createdAt", l."id") <= ($3::timestamptz, $4::uuid)
        LIMIT ${String(RECIPIENT_WINDOW_MAX_ROWS)}`,
      {
        bind: [tenantId, dayStart, lead.createdAt, lead.id],
        type: QueryTypes.SELECT,
        transaction,
      },
    );
    confirmationDayEmails = rows.map((row) => row.email);
  }

  return {
    tenant: {
      slug: tenant.slug,
      legalName: tenant.legalName,
      domain: tenant.domain,
      emailFromAddress: tenant.emailFromAddress,
      emailFromName: tenant.emailFromName,
      emailReplyTo: tenant.emailReplyTo,
      emailDomainStatus: tenant.emailDomainStatus,
    },
    lead: { id: lead.id, locale: lead.locale, createdAt: lead.createdAt, listingTitle },
    activity: { id: activity.id, body: activity.body },
    contact: {
      name: contact.name,
      emailNorm: contact.emailNorm,
      phoneE164: contact.phoneE164,
      anonymizedAt: contact.anonymizedAt,
    },
    recipients,
    confirmationRank,
    confirmationDayEmails,
  };
}

/** Nombre visible del tenant para las alertas de administracion (solo `slug`: nunca datos de contacto). */
export async function loadTenantSlug(tenantId: string): Promise<string | null> {
  const { transaction } = requireContext();
  const tenant = await TenantModel.findOne({
    where: { id: tenantId },
    attributes: ["id", "slug"],
    transaction,
  });
  return tenant?.slug ?? null;
}
