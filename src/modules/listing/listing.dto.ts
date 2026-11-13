import { ListingDtoSchema, ListingStatusHistoryDtoSchema } from "@smartprop/shared";
import { z } from "zod";

/**
 * `GET /listings/:id`: la publicacion con su historial de estados (de, a, motivo, usuario, fecha), de donde
 * salen los dias en el mercado. Extiende el contrato de M3-01 (`ListingDto`) con `history`; cuando el
 * panel lo consuma conviene moverlo a `@smartprop/shared` (pedido al orquestador, ver el reporte de M3-03).
 */
export const ListingDetailDtoSchema = ListingDtoSchema.extend({
  history: z.array(ListingStatusHistoryDtoSchema),
});
export type ListingDetailDto = z.infer<typeof ListingDetailDtoSchema>;
