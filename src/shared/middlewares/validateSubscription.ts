import type { TenantStatus } from "@smartprop/shared";
import type { RequestHandler } from "express";
import { featureNotAvailable, subscriptionBlocked } from "../http/errors.js";
import { requireSession } from "../http/locals.js";

/**
 * TODO(M8): las tablas `Subscription` y `Plan` aun no existen. Mientras tanto, el estado de la
 * suscripcion es `Tenant.status` (L11: lo mantiene el job del ciclo de suscripcion). En M8 esta
 * decision pasa a leer `Subscription` bajo el mismo contexto de tenant, sin cambiar la interfaz.
 *
 * LISTA BLANCA (falla cerrado): el panel solo se abre en `active` y `past_due` (dias 0 a 6 de mora,
 * L11) y `provisioning` (onboarding en curso: el dueño carga datos antes del primer pago; supuesto: el
 * diseño no lo define, ver reporte). Cualquier otro valor -- `blocked`, `site_suspended`, `canceled`,
 * `purged`, un estado futuro o un valor inesperado, o un estado ausente -- responde 403
 * `SUBSCRIPTION_BLOCKED`. Antes era una lista negra: un valor nuevo o corrupto dejaba pasar.
 */
const PANEL_OPEN: ReadonlySet<string> = new Set<TenantStatus>([
  "active",
  "past_due",
  "provisioning",
]);

/**
 * Suscripcion del tenant (L01 A5-A6). El superadmin no pasa por aca (no tiene tenant). Las rutas de
 * facturacion (`subscription: 'exempt'` en el registro) NO la montan: el panel bloqueado solo puede
 * llegar a la pantalla de pago.
 */
export function validateSubscription(): RequestHandler {
  return (_req, res, next) => {
    const session = requireSession(res);
    if (session.role === "superadmin") {
      next();
      return;
    }
    next(
      session.tenantStatus && PANEL_OPEN.has(session.tenantStatus)
        ? undefined
        : subscriptionBlocked(),
    );
  };
}

/** Decide si el plan del tenant incluye una funcionalidad (clave de `packages/shared`). */
export interface FeatureGate {
  isEnabled(input: {
    tenantId: string;
    tenantStatus: TenantStatus | null;
    feature: string;
  }): Promise<boolean>;
}

/**
 * Compuerta que falla CERRADO (ninguna feature habilitada). Desde M8-02 la compuerta real es
 * `createDbFeatureGate` (`modules/billing/billing.features.ts`: `Subscription.featuresSnapshot` + `TenantFeature`);
 * esta queda para una app sin base (solo rutas internas) y para las pruebas que necesitan todo cerrado.
 */
export const denyAllFeatureGate: FeatureGate = { isEnabled: () => Promise.resolve(false) };

/** Feature del plan (L01 A7-A8): 403 `FEATURE_NOT_AVAILABLE` si el plan no la incluye. */
export function requireFeature(feature: string, gate: FeatureGate): RequestHandler {
  return (_req, res, next) => {
    const session = requireSession(res);
    if (!session.tenantId) {
      next(featureNotAvailable());
      return;
    }
    gate
      .isEnabled({
        tenantId: session.tenantId,
        tenantStatus: session.tenantStatus,
        feature,
      })
      .then(
        (enabled) => next(enabled ? undefined : featureNotAvailable()),
        (error: unknown) => next(error),
      );
  };
}
