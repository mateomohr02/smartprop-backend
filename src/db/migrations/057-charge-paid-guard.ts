import { MIN_CHARGE_AMOUNT } from "@smartprop/shared";
import { DB_ROLES } from "../roles.js";
import { type Migration } from "../sql.js";

/**
 * D43 · endurecimiento de `Charge` (revision de seguridad). Sin funciones SECURITY DEFINER: los disparadores corren como el
 * rol que escribe y la RLS ya le deja ver SOLO lo de su tenant.
 *
 * 1. `charge_guard` (reemplaza la de la 055): un cobro solo pasa a `paid` si existe un `Payment` APROBADO y NO retenido
 *    (`appliedKey` sin el sufijo `:held`) del MISMO tenant y del mismo cobro, con el mismo monto y moneda. Antes la politica de
 *    UPDATE del contexto de tenant dejaba pasar un `pending` a `paid` sin pago. La API ya inserta el `Payment` antes del UPDATE
 *    (`applyChargeInTenant`). Lo que la base no puede saber es si el pago es AUTENTICO: eso lo garantiza el flujo (firma y consulta
 *    a Mercado Pago); aqui se cierra el camino de escritura directa sin pago.
 * 2. `charge_insert_guard`: al insertar un PRORRATEO desde el contexto de tenant, el plan, el ciclo y el monto objetivo deben
 *    cuadrar con `PlanPrice` y con la suscripcion del tenant (existe y esta activada, mismo ciclo, plan distinto, objetivo mayor
 *    que el precio vigente) y el monto cobrado debe estar entre `MIN_CHARGE_AMOUNT` y la diferencia completa de precios (el
 *    prorrateo nunca la supera). Lo que NO se verifica en SQL es el monto EXACTO: depende del dia de hoy del tenant (reloj
 *    inyectado de la API y su zona horaria) y de las fechas del periodo; reproducirlo en un disparador duplicaria la regla
 *    de `computeProration` y no la haria mas segura. El monto exacto lo fija la API (nunca el cliente) y el pago se compara
 *    EXACTO contra el cobro al acreditarse; ademas, el monto de un cobro es inmutable (`charge_guard`).
 * Los inserts del superadmin (solo configuracion) y los del rol `migrator` (arreglos y pruebas) no pasan por la regla 2.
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
  "createdByUserId",
  "createdAt",
] as const;

function chargeGuardSql(withPaidCheck: boolean): string {
  const immutable = IMMUTABLE_COLUMNS.map(
    (column) => `NEW."${column}" IS DISTINCT FROM OLD."${column}"`,
  ).join("\n             OR ");
  const paidCheck = withPaidCheck
    ? `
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
          END IF;`
    : "";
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
          END IF;${paidCheck}
          RETURN NEW;
        END
        $fn$;
    `;
}

export const migration: Migration = {
  name: "057-charge-paid-guard",
  async up(run) {
    await run(chargeGuardSql(true));
    await run(`
      CREATE FUNCTION charge_insert_guard() RETURNS trigger
        LANGUAGE plpgsql
        SET search_path = pg_catalog, pg_temp
        AS $fn$
        DECLARE
          sub_plan uuid;
          sub_cycle text;
          sub_price integer;
          sub_provider text;
          list_amount integer;
        BEGIN
          IF current_user = '${DB_ROLES.migrator}' OR NEW."kind" <> 'proration' THEN
            RETURN NEW;
          END IF;
          SELECT s."planId", s."billingCycle", s."priceSnapshot", s."providerSubscriptionId"
            INTO sub_plan, sub_cycle, sub_price, sub_provider
            FROM public."Subscription" s WHERE s."tenantId" = NEW."tenantId";
          SELECT p."amount" INTO list_amount
            FROM public."PlanPrice" p
           WHERE p."planId" = NEW."planId" AND p."billingCycle" = NEW."billingCycle"
             AND p."currency" = NEW."currency";
          IF sub_plan IS NULL OR sub_provider IS NULL OR list_amount IS NULL
             OR sub_cycle <> NEW."billingCycle"
             OR sub_plan = NEW."planId"
             OR NEW."targetAmount" IS DISTINCT FROM list_amount
             OR NEW."targetAmount" <= sub_price
             OR NEW."amount" < ${String(MIN_CHARGE_AMOUNT)}
             OR NEW."amount" > NEW."targetAmount" - sub_price THEN
            RAISE EXCEPTION 'el prorrateo no cuadra con el plan, el precio ni la suscripcion del tenant'
              USING ERRCODE = 'insufficient_privilege';
          END IF;
          RETURN NEW;
        END
        $fn$;
      CREATE TRIGGER charge_insert_guard BEFORE INSERT ON "Charge"
        FOR EACH ROW EXECUTE FUNCTION charge_insert_guard();
    `);
  },

  async down(run) {
    await run(`
      DROP TRIGGER IF EXISTS charge_insert_guard ON "Charge";
      DROP FUNCTION IF EXISTS charge_insert_guard();
    `);
    await run(chargeGuardSql(false));
  },
};
