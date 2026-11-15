import { QueryTypes, type Sequelize } from "sequelize";
import { withProviderLookupContext } from "../../shared/tenancy/index.js";

export interface SubscriptionRef {
  subscriptionId: string;
  tenantId: string;
}

/**
 * Lectura PUNTUAL de la suscripcion que identifica un id del proveedor de cobro (ampliacion de D20, D24): el webhook de
 * Mercado Pago no trae tenant. Es la UNICA forma en que el rol `system` toca `Subscription`, y solo por
 * `providerSubscriptionId` (o por el id del cambio de plan pendiente, que es el mismo tipo de id):
 *  - corre con `app.role = 'system'` y `app.provider_subscription_id` fijado por el helper de contexto (politica
 *    `system_provider_lookup` de la migracion 027); sin esa variable la base no devuelve nada;
 *  - selecciona SOLO `id` y `tenantId` (RLS no recorta columnas por contexto: es este repositorio quien lo hace; una
 *    prueba lo verifica) y pide a lo sumo 2 filas para detectar una ambiguedad;
 *  - es lectura: ninguna escritura, ninguna funcion SECURITY DEFINER.
 * Apenas se conoce el tenant, todo lo demas corre con `withTenantContext` y RLS.
 *
 * Es SQL crudo a proposito: el guard del ORM no admite que `system` lea modelos de tenant, y esta es la unica excepcion
 * (la cubre la politica de la base). Devuelve `"ambiguous"` si mas de una fila coincide: se trata como anomalia.
 */
export function createSubscriptionLookupRepository(sequelize: Sequelize) {
  return {
    findByProviderSubscriptionId(
      providerSubscriptionId: string,
    ): Promise<SubscriptionRef | "ambiguous" | null> {
      return withProviderLookupContext(
        sequelize,
        providerSubscriptionId,
        async ({ transaction }) => {
          const rows = await sequelize.query<{ id: string; tenantId: string }>(
            `SELECT "id", "tenantId" FROM "Subscription"
            WHERE "providerSubscriptionId" = $1 OR "pendingProviderSubscriptionId" = $1
            LIMIT 2`,
            { bind: [providerSubscriptionId], type: QueryTypes.SELECT, transaction },
          );
          if (rows.length === 0) return null;
          if (rows.length > 1) return "ambiguous";
          return { subscriptionId: rows[0]!.id, tenantId: rows[0]!.tenantId };
        },
      );
    },
  };
}

export type SubscriptionLookupRepository = ReturnType<typeof createSubscriptionLookupRepository>;
