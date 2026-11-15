import { FEATURE_KEYS, resolveEffectiveFeatures, type FeatureKey } from "@smartprop/shared";
import type { Transaction } from "sequelize";
import { SubscriptionModel } from "../../db/models/subscription.model.js";
import { TenantFeatureModel } from "../../db/models/tenant-feature.model.js";
import type { FeatureGate } from "../../shared/middlewares/validateSubscription.js";
import { requireContext } from "../../shared/tenancy/index.js";
import type { SiteFeatureSource } from "../public-site/public-site.config.js";

/**
 * Features efectivas de un tenant (M8-02, D5, D24): las del `featuresSnapshot` de su `Subscription` + las filas
 * `TenantFeature` con `enabled = true` (add-ons y a medida). Reemplaza a la fuente inyectada y al `denyAllFeatureGate`
 * de hitos anteriores. FALLA CERRADO:
 *  - sin suscripcion (piloto sin fila, tenant sin contratar) solo cuentan las filas `TenantFeature`;
 *  - un snapshot con forma rara, de una version mas nueva o con claves desconocidas se lee con `featuresFromSnapshot`
 *    (tolerante: ignora lo que no conoce, nunca habilita por error);
 *  - una fila `TenantFeature` con `enabled = false` no quita una feature del plan (D24);
 *  - una consulta fuera del contexto del tenant o de otro tenant no habilita nada.
 * Corre DENTRO de la transaccion del contexto (request o job de UN tenant): el guard del ORM exige el `tenantId` del
 * contexto y RLS es la segunda barrera. Se memoiza por transaccion y tenant: un request que consulta varias features
 * (metricas) lee la base una sola vez.
 */
export interface EffectiveFeatureReader {
  effectiveFeatures(tenantId: string): Promise<FeatureKey[]>;
}

export function createEffectiveFeatureReader(): EffectiveFeatureReader {
  const memo = new WeakMap<Transaction, Map<string, Promise<FeatureKey[]>>>();

  async function load(tenantId: string, transaction: Transaction): Promise<FeatureKey[]> {
    const subscription = await SubscriptionModel.findOne({
      where: { tenantId },
      attributes: ["id", "tenantId", "featuresSnapshot"],
      transaction,
    });
    const rows = await TenantFeatureModel.findAll({
      where: { tenantId, enabled: true },
      attributes: ["tenantId", "featureKey", "enabled"],
      transaction,
    });
    return resolveEffectiveFeatures(
      subscription?.featuresSnapshot ?? null,
      rows.map((row) => ({ featureKey: row.featureKey, enabled: row.enabled })),
    );
  }

  return {
    effectiveFeatures(tenantId) {
      const context = requireContext();
      // Un tenant distinto al del contexto no se consulta ni se habilita: falla cerrado.
      if (context.kind !== "tenant" || context.tenantId?.toLowerCase() !== tenantId.toLowerCase()) {
        return Promise.resolve([]);
      }
      let byTenant = memo.get(context.transaction);
      if (!byTenant) {
        byTenant = new Map();
        memo.set(context.transaction, byTenant);
      }
      const key = tenantId.toLowerCase();
      let pending = byTenant.get(key);
      if (!pending) {
        pending = load(context.tenantId, context.transaction);
        byTenant.set(key, pending);
        // Si la lectura falla no se recuerda el error: el siguiente intento vuelve a consultar.
        pending.catch(() => byTenant.delete(key));
      }
      return pending;
    },
  };
}

const KNOWN: ReadonlySet<string> = new Set(FEATURE_KEYS);

/** `FeatureGate` de `requireFeature` y de los servicios de metricas/blog: lee `Subscription` + `TenantFeature`. */
export function createDbFeatureGate(reader: EffectiveFeatureReader): FeatureGate {
  return {
    async isEnabled({ tenantId, feature }) {
      if (!KNOWN.has(feature)) return false;
      const enabled = await reader.effectiveFeatures(tenantId);
      return enabled.includes(feature as FeatureKey);
    },
  };
}

/** Fuente de features del sitio publico (`/public/site`: `features` del tenant, idiomas efectivos, secciones). */
export function createDbSiteFeatureSource(reader: EffectiveFeatureReader): SiteFeatureSource {
  return { enabledFeatures: (tenantId) => reader.effectiveFeatures(tenantId) };
}

/** Par (gate + fuente del sitio) con la lectura compartida: el cableado de produccion de la API. */
export function createBillingFeatureWiring(): { gate: FeatureGate; site: SiteFeatureSource } {
  const reader = createEffectiveFeatureReader();
  return { gate: createDbFeatureGate(reader), site: createDbSiteFeatureSource(reader) };
}
