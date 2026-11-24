import {
  BILLING_CURRENCIES,
  BILLING_CYCLES,
  CHARGE_KINDS,
  CHARGE_STATUSES,
  MAX_BILLING_AMOUNT,
  PROVIDER_ID_REGEX,
  SETUP_PRICE_VARIANTS,
} from "@smartprop/shared";
import { DB_ROLES } from "../roles.js";
import { ROLE_EXPR, tenantIsolationCondition } from "../rls.js";
import { type Migration, sqlList } from "../sql.js";

/**
 * D43.1 a D43.3 · pagos unicos con Checkout Pro (expand).
 *
 * - `Charge` (tabla de TENANT): la configuracion (D14) y el prorrateo de un upgrade. `external_reference` = `chg:<id>`, nunca el
 *   tenant. El monto es una COPIA del precio del servidor al crear el link: el webhook lo compara EXACTO con el pago consultado.
 *   Estados: `pending`, `paid`, `expired`, `canceled`, `waived`; los cuatro ultimos son finales (trigger `charge_guard`).
 *   Indices unicos parciales: un solo `setup` pendiente, un solo `proration` pendiente y una sola configuracion cerrada
 *   (`paid` o `waived`) por tenant. CHECK de coherencia estado <-> fechas.
 * - `Payment.chargeId`: un pago pertenece a una suscripcion O a un `Charge` (CHECK de exclusividad). `subscriptionId` pasa a
 *   admitir nulo; la FK compuesta `(chargeId, tenantId)` impide colgar un pago de un cobro de otro tenant.
 * - Aislamiento (smartprop-aislamiento): `tenantId NOT NULL`, indices que empiezan por `tenantId`, RLS `ENABLE` + `FORCE` en
 *   ESTA migracion. El contexto de tenant LEE, INSERTA solo un `proration` pendiente y ACTUALIZA sin poder dejar `waived`;
 *   el superadmin LEE y, solo para `setup` (D26): INSERTA `pending`/`waived` y ACTUALIZA un `pending` a `canceled`/`waived`
 *   (trigger de columnas `admin_limit_columns`: solo `status`, `canceledAt`, `waivedReason`, `updatedAt`). Sin DELETE.
 * - D20/D24.2: el webhook de un pago `chg:` no trae tenant. `system` lee `Charge` SOLO por id: la politica
 *   `system_charge_lookup` exige `app.role = 'system'` Y `app.charge_id` (fijado por el helper de contexto, nunca por un dato
 *   del request) Y que la fila tenga ese id. Sin la variable, 0 filas. Mismo patron que `system_provider_lookup` (027): el
 *   repositorio selecciona solo `id` y `tenantId`. NO se crea ninguna funcion SECURITY DEFINER.
 * - Los tenants que YA tienen una suscripcion confirmada quedan con la configuracion `waived` (motivo fijo): D43.3 exige la
 *   configuracion solo para el alta; un cliente anterior no debe volver a pagarla.
 */

function pgRegex(regex: RegExp): string {
  if (regex.source.includes("'")) throw new Error(`Regex no apta para SQL: ${regex.source}`);
  return regex.source;
}

const CHARGE_ID_VAR = `NULLIF(current_setting('app.charge_id', true), '')::uuid`;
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

export const migration: Migration = {
  name: "055-charge-and-payment-link",
  async up(run) {
    await run(`
      CREATE TABLE "Charge" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid NOT NULL REFERENCES "Tenant" ("id"),
        "kind" text NOT NULL,
        "status" text NOT NULL DEFAULT 'pending',
        "planId" uuid NOT NULL REFERENCES "Plan" ("id"),
        "billingCycle" text NOT NULL,
        "amount" integer NOT NULL,
        "currency" text NOT NULL DEFAULT 'ARS',
        -- Solo el prorrateo: precio del plan nuevo en el ciclo actual, FIJADO al crear el link (el que rige tras el pago).
        "targetAmount" integer,
        "priceVariant" text,
        "providerPreferenceId" text,
        "checkoutUrl" text,
        "expiresAt" timestamptz,
        "paidAt" timestamptz,
        "canceledAt" timestamptz,
        "waivedReason" text,
        "createdByUserId" uuid REFERENCES "User" ("id"),
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "Charge_id_tenantId_key" UNIQUE ("id", "tenantId"),
        CONSTRAINT "Charge_kind_check" CHECK ("kind" IN (${sqlList(CHARGE_KINDS)})),
        CONSTRAINT "Charge_status_check" CHECK ("status" IN (${sqlList(CHARGE_STATUSES)})),
        CONSTRAINT "Charge_billingCycle_check" CHECK ("billingCycle" IN (${sqlList(BILLING_CYCLES)})),
        CONSTRAINT "Charge_amount_check" CHECK ("amount" BETWEEN 0 AND ${String(MAX_BILLING_AMOUNT)}),
        CONSTRAINT "Charge_currency_check" CHECK ("currency" IN (${sqlList(BILLING_CURRENCIES)})),
        CONSTRAINT "Charge_targetAmount_check" CHECK (
          ("kind" = 'proration') = ("targetAmount" IS NOT NULL)
          AND ("targetAmount" IS NULL OR "targetAmount" BETWEEN 1 AND ${String(MAX_BILLING_AMOUNT)})
        ),
        -- La variante de precio es solo de la configuracion.
        CONSTRAINT "Charge_priceVariant_check" CHECK (
          ("kind" = 'setup' AND "priceVariant" IN (${sqlList(SETUP_PRICE_VARIANTS)}))
          OR ("kind" = 'proration' AND "priceVariant" IS NULL)
        ),
        CONSTRAINT "Charge_providerPreferenceId_check"
          CHECK ("providerPreferenceId" IS NULL OR "providerPreferenceId" ~ '${pgRegex(PROVIDER_ID_REGEX)}'),
        CONSTRAINT "Charge_checkoutUrl_check"
          CHECK ("checkoutUrl" IS NULL OR ("checkoutUrl" ~ '^https://' AND char_length("checkoutUrl") <= 2048)),
        -- Un cobro pendiente tiene link, preferencia y vencimiento.
        CONSTRAINT "Charge_pending_fields_check" CHECK (
          "status" <> 'pending'
          OR ("providerPreferenceId" IS NOT NULL AND "checkoutUrl" IS NOT NULL AND "expiresAt" IS NOT NULL)
        ),
        -- Coherencia estado <-> fechas.
        CONSTRAINT "Charge_paidAt_check" CHECK (("status" = 'paid') = ("paidAt" IS NOT NULL)),
        CONSTRAINT "Charge_canceledAt_check" CHECK (("status" = 'canceled') = ("canceledAt" IS NOT NULL)),
        CONSTRAINT "Charge_waivedReason_check" CHECK (
          ("status" = 'waived') = ("waivedReason" IS NOT NULL)
          AND ("waivedReason" IS NULL OR char_length("waivedReason") BETWEEN 3 AND 200)
        ),
        CONSTRAINT "Charge_waived_setup_check" CHECK ("status" <> 'waived' OR "kind" = 'setup'),
        CONSTRAINT "Charge_expired_check" CHECK ("status" <> 'expired' OR "expiresAt" IS NOT NULL)
      );
      CREATE UNIQUE INDEX "Charge_providerPreferenceId_key" ON "Charge" ("providerPreferenceId")
        WHERE "providerPreferenceId" IS NOT NULL;
      -- Un solo cobro de configuracion activo por tenant (D43.2) y un solo prorrateo en curso (D43.5).
      CREATE UNIQUE INDEX "Charge_one_pending_setup_key" ON "Charge" ("tenantId")
        WHERE "kind" = 'setup' AND "status" = 'pending';
      CREATE UNIQUE INDEX "Charge_one_pending_proration_key" ON "Charge" ("tenantId")
        WHERE "kind" = 'proration' AND "status" = 'pending';
      -- La configuracion se cierra una sola vez (pagada o bonificada).
      CREATE UNIQUE INDEX "Charge_one_closed_setup_key" ON "Charge" ("tenantId")
        WHERE "kind" = 'setup' AND "status" IN ('paid', 'waived');
      CREATE INDEX "Charge_tenantId_createdAt_idx" ON "Charge" ("tenantId", "createdAt" DESC);
      CREATE INDEX "Charge_tenantId_status_expiresAt_idx" ON "Charge" ("tenantId", "status", "expiresAt");

      GRANT SELECT, INSERT, UPDATE ON "Charge" TO app;
    `);

    // Inmutabilidad y estados finales, para TODOS los roles (el rol migrator, que no se usa en runtime, queda exento para
    // los arreglos de datos y las pruebas). Sin SECURITY DEFINER.
    const immutable = IMMUTABLE_COLUMNS.map(
      (column) => `NEW."${column}" IS DISTINCT FROM OLD."${column}"`,
    ).join("\n             OR ");
    await run(`
      CREATE FUNCTION charge_guard() RETURNS trigger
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
          RETURN NEW;
        END
        $fn$;
      CREATE TRIGGER charge_guard BEFORE UPDATE ON "Charge"
        FOR EACH ROW EXECUTE FUNCTION charge_guard();
      CREATE TRIGGER charge_admin_columns BEFORE UPDATE ON "Charge"
        FOR EACH ROW EXECUTE FUNCTION admin_limit_columns('{status,canceledAt,waivedReason,updatedAt}');
    `);

    await run(`
      ALTER TABLE "Charge" ENABLE ROW LEVEL SECURITY;
      ALTER TABLE "Charge" FORCE ROW LEVEL SECURITY;

      -- Contexto de tenant (rol vacio): lee lo suyo; inserta solo un prorrateo pendiente; actualiza sin dejar 'waived'.
      CREATE POLICY tenant_isolation_select ON "Charge" FOR SELECT
        USING (${tenantIsolationCondition()});
      CREATE POLICY tenant_isolation_insert ON "Charge" FOR INSERT
        WITH CHECK (${tenantIsolationCondition()} AND "kind" = 'proration' AND "status" = 'pending');
      CREATE POLICY tenant_isolation_update ON "Charge" FOR UPDATE
        USING (${tenantIsolationCondition()})
        WITH CHECK (${tenantIsolationCondition()} AND "status" <> 'waived');

      -- Backoffice (D20, D26): lee todos; escribe solo la configuracion.
      CREATE POLICY superadmin_read ON "Charge" FOR SELECT USING (${ROLE_EXPR} = 'superadmin');
      CREATE POLICY superadmin_insert ON "Charge" FOR INSERT
        WITH CHECK (${ROLE_EXPR} = 'superadmin' AND "kind" = 'setup' AND "status" IN ('pending', 'waived'));
      CREATE POLICY superadmin_update ON "Charge" FOR UPDATE
        USING (${ROLE_EXPR} = 'superadmin' AND "kind" = 'setup' AND "status" = 'pending')
        WITH CHECK (${ROLE_EXPR} = 'superadmin' AND "kind" = 'setup' AND "status" IN ('canceled', 'waived'));

      -- D20/D24.2 ampliada: lectura puntual por id para ubicar el tenant de un pago 'chg:' (webhook, conciliacion).
      CREATE POLICY system_charge_lookup ON "Charge" FOR SELECT
        USING (${ROLE_EXPR} = 'system' AND ${CHARGE_ID_VAR} IS NOT NULL AND "id" = ${CHARGE_ID_VAR});
    `);

    await run(`
      ALTER TABLE "Payment" ALTER COLUMN "subscriptionId" DROP NOT NULL;
      ALTER TABLE "Payment" ADD COLUMN "chargeId" uuid;
      ALTER TABLE "Payment" ADD CONSTRAINT "Payment_charge_fkey" FOREIGN KEY ("chargeId", "tenantId")
        REFERENCES "Charge" ("id", "tenantId") ON DELETE RESTRICT;
      -- Un pago pertenece a una suscripcion o a un cobro (D43.1), nunca a los dos ni a ninguno.
      ALTER TABLE "Payment" ADD CONSTRAINT "Payment_owner_check"
        CHECK (("subscriptionId" IS NULL) <> ("chargeId" IS NULL));
      CREATE INDEX "Payment_tenantId_chargeId_idx" ON "Payment" ("tenantId", "chargeId")
        WHERE "chargeId" IS NOT NULL;

      -- Expand: los clientes anteriores a D43 no pagan la configuracion (waived, motivo fijo).
      INSERT INTO "Charge" ("tenantId", "kind", "status", "planId", "billingCycle", "amount", "currency",
                            "priceVariant", "waivedReason")
        SELECT s."tenantId", 'setup', 'waived', s."planId", 'monthly', 0, s."currency", 'list',
               'Cliente anterior al cobro de configuracion (D43)'
          FROM "Subscription" s WHERE s."providerSubscriptionId" IS NOT NULL;
    `);
  },

  async down(run) {
    await run(`
      DELETE FROM "Payment" WHERE "chargeId" IS NOT NULL;
      DROP INDEX IF EXISTS "Payment_tenantId_chargeId_idx";
      ALTER TABLE "Payment" DROP CONSTRAINT IF EXISTS "Payment_owner_check";
      ALTER TABLE "Payment" DROP CONSTRAINT IF EXISTS "Payment_charge_fkey";
      ALTER TABLE "Payment" DROP COLUMN IF EXISTS "chargeId";
      ALTER TABLE "Payment" ALTER COLUMN "subscriptionId" SET NOT NULL;
      DROP TABLE IF EXISTS "Charge";
      DROP FUNCTION IF EXISTS charge_guard();
    `);
  },
};
