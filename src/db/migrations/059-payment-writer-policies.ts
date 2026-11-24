import { tenantIsolationCondition } from "../rls.js";
import { type Migration } from "../sql.js";

/**
 * D43 · `Payment` ya no es escribible desde el contexto de un request de tenant (revision de seguridad). Sin SECURITY DEFINER.
 *
 * Antes la politica `tenant_isolation` (FOR ALL) dejaba al rol `app`, en el contexto de cualquier tenant, insertar o modificar un
 * `Payment` (estado, `appliedKey`, monto): con eso un `Charge` podia pasar a `paid` con un pago inventado (el disparador
 * `charge_guard` de la 057 comprueba que exista un pago aprobado, no que sea autentico). Ahora:
 *  - SELECT: igual que antes (el tenant lee lo suyo).
 *  - INSERT y UPDATE: ademas del aislamiento por tenant exigen `app.payment_writer = 'on'`, que fija UNICAMENTE
 *    `withPaymentWriterContext` (`shared/tenancy`), que abre la transaccion del webhook y del cron al aplicar un pago YA consultado
 *    a la API de Mercado Pago. El middleware de un request nunca lo fija. Sin DELETE (como antes).
 *
 * LIMITE (riesgo aceptado, documentado en el README del modulo): el webhook, el cron y el request usan el mismo rol de base de datos
 * (`app`) y la misma conexion, y un GUC lo puede fijar cualquier sentencia de la sesion (`set_config`). Esta barrera frena un bug del
 * codigo de un request (el modulo de panel no tiene forma de escribir un pago) y obliga a que una escritura sea deliberada; NO frena
 * a un atacante con ejecucion arbitraria de SQL en el rol `app`, que igualmente podria fijar `app.tenant_id` y cruzar de tenant:
 * ese caso lo cubren las capas anteriores (validacion de entradas, consultas parametrizadas, guard del ORM). Separar el rol del
 * webhook (un rol de base de datos propio) exigiria otra conexion y otra credencial: queda como mejora, no se hizo en este MVP.
 */
const WRITER = `COALESCE(current_setting('app.payment_writer', true), '') = 'on'`;

export const migration: Migration = {
  name: "059-payment-writer-policies",
  async up(run) {
    await run(`
      DROP POLICY tenant_isolation ON "Payment";
      CREATE POLICY tenant_isolation_select ON "Payment" FOR SELECT
        USING (${tenantIsolationCondition()});
      CREATE POLICY tenant_isolation_insert ON "Payment" FOR INSERT
        WITH CHECK (${tenantIsolationCondition()} AND ${WRITER});
      CREATE POLICY tenant_isolation_update ON "Payment" FOR UPDATE
        USING (${tenantIsolationCondition()} AND ${WRITER})
        WITH CHECK (${tenantIsolationCondition()} AND ${WRITER});
    `);
  },

  async down(run) {
    await run(`
      DROP POLICY IF EXISTS tenant_isolation_select ON "Payment";
      DROP POLICY IF EXISTS tenant_isolation_insert ON "Payment";
      DROP POLICY IF EXISTS tenant_isolation_update ON "Payment";
      CREATE POLICY tenant_isolation ON "Payment"
        USING (${tenantIsolationCondition()})
        WITH CHECK (${tenantIsolationCondition()});
    `);
  },
};
