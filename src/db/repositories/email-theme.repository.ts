import { requireContext } from "../../shared/tenancy/index.js";
import { TenantSiteModel } from "../models/tenant-site.model.js";

/**
 * Configuracion PUBLICADA del sitio del tenant del contexto, para estilar sus emails (colores, nombre y logo). Corre en la
 * transaccion del tenant del job (`app.tenant_id` + RLS) y con el `tenantId` del contexto en el `where` (guard del ORM):
 * el tema de otra inmobiliaria nunca se lee. Devuelve el JSON tal cual (sin validar): `resolveEmailTheme` filtra cada valor.
 * Nunca el borrador. Sin fila o sin publicar: `null` (los emails usan el azul SmartProp).
 */
export async function loadPublishedSiteConfig(tenantId: string): Promise<unknown> {
  const { transaction } = requireContext();
  const site = await TenantSiteModel.findOne({
    where: { tenantId },
    attributes: ["tenantId", "publishedConfig", "publishedVersion"],
    transaction,
  });
  if (!site || site.publishedVersion < 1) return null;
  return site.publishedConfig ?? null;
}
