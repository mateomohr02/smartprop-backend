import { DB_ROLES } from "../roles.js";
import { type Migration } from "../sql.js";

/**
 * D43.5 (expand) · el prorrateo recuerda el periodo en que se creo.
 *
 * `Charge.referencePeriodEnd` guarda el `Subscription.currentPeriodEnd` vigente al crear un prorrateo. Si el periodo ya avanzo
 * cuando el cobro se acredita (se renovo mientras el link seguia abierto), un upgrade pagado con la diferencia del periodo VIEJO
 * no puede aplicarse al periodo nuevo: la API lo retiene como `charge_stale` y alerta. Solo lo llena el prorrateo; `NULL` en un
 * prorrateo anterior a esta migracion (no se compara) y en la configuracion. Es inmutable, como el resto de la identidad del cobro
 * (`charge_guard`, que se reemplaza aqui con la misma regla de la 057 mas esta columna). Sin SECURITY DEFINER.
 */
const IMMUTABLE_COLUMNS = [
  "id",
  "tenantId",
  "kind",
  "planId",
  "billingCycle",
  "amount",
  "currency",
  "targetAmount",
  "priceVariant",
  "providerPreferenceId",
  "checkoutUrl",
  "expiresAt",
  "referencePeriodEnd",
  "createdByUserId",
  "createdAt",
] as const;

function chargeGuardSql(columns: readonly string[]): string {
  const immutable = columns
    .map((column) => `NEW."${column}" IS DISTINCT FROM OLD."${column}"`)
    .join("\n             OR ");
  return `
      CREATE OR REPLACE FUNCTION charge_guard() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $fn$
        BEGIN
          IF current_user = '${DB_ROLES.migrator}' THEN
            RETURN NEW;
          END IF;
          IF ${immutable} THEN
            RAISE EXCEPTION 'un cobro no puede cambiar su identidad, monto, plan, link ni vencimiento'
              USING ERRCODE = 'insufficient_privilege';
          END IF;
          IF OLD."status" <> 'pending' AND (
               NEW."status" IS DISTINCT FROM OLD."status"
               OR NEW."paidAt" IS DISTINCT FROM OLD."paidAt"
               OR NEW."canceledAt" IS DISTINCT FROM OLD."canceledAt"
               OR NEW."waivedReason" IS DISTINCT FROM OLD."waivedReason"
             ) THEN
            RAISE EXCEPTION 'un cobro cerrado no se modifica'
              USING ERRCODE = 'insufficient_privilege';
          END IF;
          IF NEW."status" = 'paid' AND OLD."status" <> 'paid' AND NOT EXISTS (
               SELECT 1 FROM public."Payment" p
                WHERE p."chargeId" = NEW."id"
                  AND p."tenantId" = NEW."tenantId"
                  AND p."status" = 'approved'
                  AND p."appliedKey" NOT LIKE '%:held'
                  AND p."amount" = NEW."amount"
                  AND p."currency" = NEW."currency"
             ) THEN
            RAISE EXCEPTION 'un cobro solo pasa a pagado con un pago aprobado del mismo monto'
              USING ERRCODE = 'insufficient_privilege';
          END IF;
          RETURN NEW;
        END
        $fn$;
    `;
}

export const migration: Migration = {
  name: "060-charge-reference-period",
  async up(run) {
    await run(`ALTER TABLE "Charge" ADD COLUMN "referencePeriodEnd" date;`);
    await run(chargeGuardSql(IMMUTABLE_COLUMNS));
  },

  async down(run) {
    await run(
      chargeGuardSql(IMMUTABLE_COLUMNS.filter((column) => column !== "referencePeriodEnd")),
    );
    await run(`ALTER TABLE "Charge" DROP COLUMN IF EXISTS "referencePeriodEnd";`);
  },
};
