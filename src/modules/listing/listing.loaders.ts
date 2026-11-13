import type { PropertyListingSummaryDto, UserRef } from "@smartprop/shared";
import { Op } from "sequelize";
import { ListingModel } from "../../db/models/listing.model.js";
import { ListingStatusHistoryModel } from "../../db/models/listing-status-history.model.js";
import { ListingTranslationModel } from "../../db/models/listing-translation.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import { UserModel } from "../../db/models/user.model.js";
import { notFound } from "../../shared/http/errors.js";
import { requireTenantId } from "../../shared/tenancy/index.js";
import { toListingSummaryDto } from "./listing.mapper.js";

/**
 * Cargas por lote del inventario (sin N+1). Todas filtran por el `tenantId` del contexto, nunca por uno que
 * llegue del request; RLS lo vuelve a imponer en la base.
 */

export interface TenantInfo {
  timezone: string;
  brokerLicense: string | null;
}

export async function loadTenantInfo(): Promise<TenantInfo> {
  const tenant = await TenantModel.findOne({ where: { id: requireTenantId() } });
  if (!tenant) throw notFound();
  return { timezone: tenant.timezone, brokerLicense: tenant.brokerLicense };
}

export async function loadTranslations(
  listingIds: readonly string[],
): Promise<Map<string, ListingTranslationModel[]>> {
  const out = new Map<string, ListingTranslationModel[]>();
  if (listingIds.length === 0) return out;
  const rows = await ListingTranslationModel.findAll({
    where: { tenantId: requireTenantId(), listingId: { [Op.in]: [...listingIds] } },
  });
  for (const row of rows) out.set(row.listingId, [...(out.get(row.listingId) ?? []), row]);
  return out;
}

/** Personas del tenant por id (agente, autor de un cambio). Quien ya no existe no aparece en el mapa. */
export async function loadUserRefs(ids: readonly string[]): Promise<Map<string, UserRef>> {
  const unique = [...new Set(ids)];
  if (unique.length === 0) return new Map();
  const rows = await UserModel.findAll({
    where: { tenantId: requireTenantId(), id: { [Op.in]: unique } },
    attributes: ["id", "name"],
  });
  return new Map(rows.map((row) => [row.id, { id: row.id, name: row.name }]));
}

export async function loadHistory(listingId: string): Promise<ListingStatusHistoryModel[]> {
  return ListingStatusHistoryModel.findAll({
    where: { tenantId: requireTenantId(), listingId },
    order: [
      ["createdAt", "ASC"],
      ["id", "ASC"],
    ],
  });
}

/** Resumenes de las publicaciones de cada inmueble; el titulo es el del idioma por defecto si existe. */
export async function loadListingSummaries(
  propertyIds: readonly string[],
): Promise<Map<string, PropertyListingSummaryDto[]>> {
  const out = new Map<string, PropertyListingSummaryDto[]>();
  if (propertyIds.length === 0) return out;
  const listings = await ListingModel.findAll({
    where: { tenantId: requireTenantId(), propertyId: { [Op.in]: [...propertyIds] } },
    order: [
      ["createdAt", "ASC"],
      ["id", "ASC"],
    ],
  });
  const translations = await loadTranslations(listings.map((listing) => listing.id));
  for (const listing of listings) {
    const own = translations.get(listing.id) ?? [];
    const title = (own.find((t) => t.locale === "es") ?? own[0])?.title ?? null;
    out.set(listing.propertyId, [
      ...(out.get(listing.propertyId) ?? []),
      toListingSummaryDto(listing, title),
    ]);
  }
  return out;
}
