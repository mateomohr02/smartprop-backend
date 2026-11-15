import { ASSIGNABLE_ROLES } from "@smartprop/shared";
import { type Migration, sqlList } from "../sql.js";

/**
 * Invitacion del TITULAR (M9-03, L09 paso H3): el script `onboard` invita al dueno de la inmobiliaria; aceptar esa
 * invitacion crea al `owner` (el servicio de auth ya crea al usuario con el rol de la invitacion).
 *
 * Solo se ensancha el `CHECK` de `Invitation.role` para admitir `'owner'`. No cambia ninguna politica RLS ni funcion:
 * - Las invitaciones de `owner` las escribe SOLO el script con el rol `migrator`; la API del panel sigue aceptando
 *   unicamente roles asignables (`admin`, `agent`: `AssignableRoleSchema`), asi que un usuario del panel no puede
 *   invitar a un titular.
 * - Un tenant tiene a lo sumo UN titular (indice unico parcial de la 011): aceptar una segunda invitacion de `owner`
 *   falla por unicidad y la transaccion hace rollback.
 * - El email del dueno vive solo en la invitacion (con su ciclo de retencion) y viaja como argumento del comando.
 */
const WITH_OWNER = ["owner", ...ASSIGNABLE_ROLES] as const;

export const migration: Migration = {
  name: "035-invitation-owner",
  async up(run) {
    await run(`
      ALTER TABLE "Invitation" DROP CONSTRAINT "Invitation_role_check";
      ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_role_check" CHECK ("role" IN (${sqlList(WITH_OWNER)}));
    `);
  },

  async down(run) {
    await run(`
      DELETE FROM "Invitation" WHERE "role" = 'owner';
      ALTER TABLE "Invitation" DROP CONSTRAINT "Invitation_role_check";
      ALTER TABLE "Invitation" ADD CONSTRAINT "Invitation_role_check" CHECK ("role" IN (${sqlList(ASSIGNABLE_ROLES)}));
    `);
  },
};
