/**
 * Contratos del modulo `user`: viven en `packages/shared` (la API y el panel importan el mismo schema). Se reexportan
 * aca para que el resto del modulo y las pruebas conserven su punto de importacion.
 */
export {
  InvitationDtoSchema,
  TransferOwnershipSchema,
  type InvitationDto,
  type TransferOwnershipInput,
} from "@smartprop/shared";
