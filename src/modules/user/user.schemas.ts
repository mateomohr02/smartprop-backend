import { PASSWORD_MAX_LENGTH } from "@smartprop/shared";
import { z } from "zod";

/**
 * `POST /tenant/transfer-ownership`. Schema LOCAL porque `packages/shared` aun no lo define (se pide al
 * orquestador; ver reporte M1-04). Pide la contraseña del titular: transferir la titularidad es la accion
 * mas delicada del panel y no debe bastar con un access token robado.
 */
export const TransferOwnershipSchema = z.object({
  userId: z.uuid("El usuario no es valido"),
  password: z
    .string("La contraseña es obligatoria")
    .min(1, "La contraseña es obligatoria")
    .max(PASSWORD_MAX_LENGTH, "La contraseña no es valida"),
});
export type TransferOwnershipInput = z.infer<typeof TransferOwnershipSchema>;

/**
 * Invitacion tal como sale de `POST /users` y de `GET /users/invitations` (D21.4). DTO LOCAL (no hay uno en
 * `packages/shared`; propuesta para el orquestador: `InvitationDtoSchema` + `InvitationDto`). Nunca lleva el
 * token ni su hash. Hoy solo se listan las PENDIENTES (sin aceptar ni vencer), con `status: "pending"`.
 */
export const InvitationDtoSchema = z.object({
  id: z.uuid(),
  email: z.string(),
  name: z.string(),
  role: z.enum(["admin", "agent"]),
  status: z.literal("pending"),
  expiresAt: z.iso.datetime(),
});
export type InvitationDto = z.infer<typeof InvitationDtoSchema>;
