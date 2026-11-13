import { Op } from "sequelize";
import { AmenityModel } from "../../db/models/amenity.model.js";
import { LocalityModel } from "../../db/models/locality.model.js";
import { NeighborhoodModel } from "../../db/models/neighborhood.model.js";
import { PropertyTypeModel } from "../../db/models/property-type.model.js";
import { RoomTypeModel } from "../../db/models/room-type.model.js";
import { validationError } from "../../shared/http/errors.js";
import type { ErrorDetail } from "../../shared/errors/AppError.js";
import { requireContext } from "../../shared/tenancy/index.js";
import { NEIGHBORHOOD_INVALID } from "../listing/listing.errors.js";

export interface CatalogRefs {
  propertyTypeId: string;
  localityId?: string | null | undefined;
  neighborhoodId?: string | null | undefined;
  amenityIds: readonly string[];
  roomDetails: readonly { roomTypeId: string }[];
}

/**
 * Valida contra el catalogo (D9) todo lo que el inmueble referencia, y responde 422 con TODOS los campos
 * invalidos juntos. Corre ANTES de insertar y en la transaccion del request, ya bajo `app.tenant_id`:
 * - la localidad, el tipo de inmueble, las comodidades y los tipos de ambiente deben existir;
 * - el barrio se busca con un SELECT bajo RLS y debe ser de esa localidad. Un barrio pendiente de OTRO
 *   tenant es invisible para esta consulta y responde EXACTAMENTE igual que uno inexistente (mismo campo,
 *   mismo mensaje): no hay oraculo de existencia. El trigger de la base (`property_validate_neighborhood`)
 *   es la segunda barrera.
 */
export async function assertCatalogRefs(refs: CatalogRefs): Promise<void> {
  const errors: ErrorDetail[] = [];
  // Los modelos de catalogo NO son de tenant: el guard no les inyecta la transaccion. Hay que pasarla, o la
  // consulta corre fuera del contexto (sin `app.tenant_id`) y no ve los barrios pendientes del propio tenant.
  const { transaction } = requireContext();

  if (!(await PropertyTypeModel.findByPk(refs.propertyTypeId, { transaction }))) {
    errors.push({ field: "propertyTypeId", message: "El tipo de inmueble no existe" });
  }

  const localityId = refs.localityId ?? null;
  if (localityId && !(await LocalityModel.findByPk(localityId, { transaction }))) {
    errors.push({ field: "localityId", message: "La localidad no existe" });
  }

  const neighborhoodId = refs.neighborhoodId ?? null;
  if (neighborhoodId) {
    const visible =
      localityId !== null &&
      (await NeighborhoodModel.findOne({
        where: { id: neighborhoodId, localityId },
        transaction,
      })) !== null;
    if (!visible) errors.push({ field: "neighborhoodId", message: NEIGHBORHOOD_INVALID });
  }

  if (refs.amenityIds.length > 0) {
    const found = await AmenityModel.count({
      where: { id: { [Op.in]: [...refs.amenityIds] } },
      transaction,
    });
    if (found !== refs.amenityIds.length) {
      errors.push({ field: "amenityIds", message: "Alguna comodidad no existe" });
    }
  }

  if (refs.roomDetails.length > 0) {
    const ids = refs.roomDetails.map((room) => room.roomTypeId);
    const found = await RoomTypeModel.count({ where: { id: { [Op.in]: ids } }, transaction });
    if (found !== ids.length) {
      errors.push({ field: "roomDetails", message: "Algún tipo de ambiente no existe" });
    }
  }

  if (errors.length > 0) throw validationError(errors);
}
