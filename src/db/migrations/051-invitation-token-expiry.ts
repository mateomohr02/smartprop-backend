import type { Migration } from "../sql.js";

/**
 * D29 · el vencimiento del ENLACE de invitacion (30 minutos) se separa del de la INVITACION (`expiresAt`, dias). Cada envio o
 * reenvio emite un enlace nuevo con su propio vencimiento mientras la invitacion siga vigente; aceptar exige las dos
 * condiciones. Es la misma tabla `Invitation`: RLS y `FORCE` no cambian (la columna nueva no abre ninguna via de acceso).
 * `NULL` = enlace nunca emitido (solo existe el hash provisional que nadie conoce).
 */
export const migration: Migration = {
  name: "051-invitation-token-expiry",
  async up(run) {
    await run(`ALTER TABLE "Invitation" ADD COLUMN "tokenExpiresAt" timestamptz;`);
  },
  async down(run) {
    await run(`ALTER TABLE "Invitation" DROP COLUMN "tokenExpiresAt";`);
  },
};
