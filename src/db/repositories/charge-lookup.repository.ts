import { QueryTypes, type Sequelize } from "sequelize";
import { withChargeLookupContext } from "../../shared/tenancy/index.js";

export interface ChargeRef {
  chargeId: string;
  tenantId: string;
}

/**
 * Lectura PUNTUAL del cobro que nombra la `external_reference` `chg:<id>` de un pago (ampliacion de D20, D43, migracion 055):
 * el webhook de Mercado Pago no trae tenant. Es la UNICA forma en que el rol `system` toca `Charge`, y solo por `id`:
 *  - corre con `app.role = 'system'` y `app.charge_id` fijado por el helper de contexto (politica `system_charge_lookup`); sin
 *    esa variable la base no devuelve nada;
 *  - selecciona SOLO `id` y `tenantId` (RLS no recorta columnas: lo hace este repositorio; una prueba lo verifica) y pide a lo
 *    sumo 2 filas por defensa (el id es la clave primaria);
 *  - es lectura: ninguna escritura, ninguna funcion SECURITY DEFINER.
 * Apenas se conoce el tenant, todo lo demas corre con `withTenantContext` y RLS.
 *
 * Es SQL crudo a proposito: el guard del ORM no admite que `system` lea modelos de tenant y esta es la unica excepcion.
 */
export function createChargeLookupRepository(sequelize: Sequelize) {
  return {
    findById(chargeId: string): Promise<ChargeRef | null> {
      return withChargeLookupContext(sequelize, chargeId, async ({ transaction }) => {
        const rows = await sequelize.query<{ id: string; tenantId: string }>(
          `SELECT "id", "tenantId" FROM "Charge" WHERE "id" = $1 LIMIT 2`,
          { bind: [chargeId], type: QueryTypes.SELECT, transaction },
        );
        if (rows.length !== 1) return null;
        return { chargeId: rows[0]!.id, tenantId: rows[0]!.tenantId };
      });
    },
  };
}

export type ChargeLookupRepository = ReturnType<typeof createChargeLookupRepository>;
