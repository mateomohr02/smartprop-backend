import { ASSIGNABLE_ROLES } from "@smartprop/shared";
import { type Migration, sqlList } from "../sql.js";

/**
 * Invitacion del TITULAR (M9-03, L09 paso H3): el script `onboard` invita al dueno de la inmobiliaria; aceptar esa
 * invitacion crea al `owner` (el servicio de auth ya crea al usuario con el rol de la invitacion).
 *
 * Se ensancha el `CHECK` de `Invitation.role` para admitir `'owner'` y, para que la API NO pueda usarlo, se agrega una
 * politica RESTRICTIVA de INSERT: `role <> 'owner'`. Las politicas restrictivas se combinan con AND a las permisivas y
 * valen para el rol `app` (API y worker, todos los contextos); el script `onboard` usa el rol `migrator`, que no pasa por
 * RLS, asi que no queda afectado. Resultado: un usuario del panel (ni su servicio, ni un bug) puede invitar a un titular.
 * - Un tenant tiene a lo sumo UN titular (indice unico parcial de la 011): aceptar otra invitacion de `owner` falla.
 * - El email del dueno vive solo en la invitacion (con su ciclo de retencion) y viaja como argumento del comando.
 */
const WITH_OWNER = ["owner", ...ASSIGNABLE_ROLES] as const;

export const migration: Migration = {
  name: "047-invitation-owner",
  async up(run) {
    await run(`
      ALTER TABLE "Invitation" DROP CONSTRAINT "Invitation_role_check";
      ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_role_check" CHECK ("role" IN (${sqlList(WITH_OWNER)}));
      CREATE POLICY invitation_no_owner_insert ON "Invitation" AS RESTRICTIVE FOR INSERT
        WITH CHECK ("role" <> 'owner');
    `);
  },

  async down(run) {
    await run(`
      DROP POLICY IF EXISTS invitation_no_owner_insert ON "Invitation";
      DELETE FROM "Invitation" WHERE "role" = 'owner';
      ALTER TABLE "Invitation" DROP CONSTRAINT "Invitation_role_check";
      ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_role_check" CHECK ("role" IN (${sqlList(ASSIGNABLE_ROLES)}));
    `);
  },
};
