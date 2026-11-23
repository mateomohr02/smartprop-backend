import type {
  CreatePropertyInput,
  DuplicatePropertyInput,
  LocationRef,
  Paginated,
  PropertyDto,
  PropertyListItemDto,
  PropertyListQuery,
  PropertyRoomDto,
  PropertyTypeDto,
  PublishError,
  UpdatePropertyInput,
} from "@smartprop/shared";
import { Op, Transaction } from "sequelize";
import { AmenityModel } from "../../db/models/amenity.model.js";
import { ListingModel } from "../../db/models/listing.model.js";
import { ListingTranslationModel } from "../../db/models/listing-translation.model.js";
import { LocalityModel } from "../../db/models/locality.model.js";
import { NeighborhoodModel } from "../../db/models/neighborhood.model.js";
import { PropertyAmenityModel } from "../../db/models/property-amenity.model.js";
import { PropertyMediaModel } from "../../db/models/property-media.model.js";
import { PropertyModel } from "../../db/models/property.model.js";
import { PropertyRoomModel } from "../../db/models/property-room.model.js";
import { PropertyTypeModel } from "../../db/models/property-type.model.js";
import { RoomTypeModel } from "../../db/models/room-type.model.js";
import type { PropertyRepository } from "../../db/repositories/property.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { notFound, validationError } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { requireContext, requireTenantId } from "../../shared/tenancy/index.js";
import { writeAudit } from "../auth/audit.js";
import { conflict } from "../listing/listing.errors.js";
import { loadListingSummaries, loadTenantInfo } from "../listing/listing.loaders.js";
import { collectPublishErrors, publishValidationError } from "../listing/listing.publishable.js";
import { enqueueRevalidation } from "../listing/listing.revalidation.js";
import { assertPageInRange, type ListingService } from "../listing/listing.service.js";
import { toPropertyDto, toPropertyListItemDto } from "./property.mapper.js";
import type { MediaUrls } from "./property.media-urls.js";
import { assertCatalogRefs } from "./property.refs.js";

export interface PropertyServiceDeps {
  repository: PropertyRepository;
  listings: ListingService;
  clock: Clock;
  mediaUrls: MediaUrls;
}

/** Campos escalares del inmueble que el alta y el reemplazo escriben (sin id, tenant ni fechas). */
interface PropertyFields {
  propertyTypeId: string;
  localityId: string | null;
  neighborhoodId: string | null;
  address: string;
  lat: number | null;
  lng: number | null;
  showExactLocation: boolean;
  coveredM2: number | null;
  totalM2: number | null;
  rooms: number | null;
  bedrooms: number | null;
  bathrooms: number | null;
  condition: PropertyModel["condition"];
  ageYears: number | null;
}

function toFields(input: CreatePropertyInput | UpdatePropertyInput): PropertyFields {
  return {
    propertyTypeId: input.propertyTypeId,
    localityId: input.localityId ?? null,
    neighborhoodId: input.neighborhoodId ?? null,
    address: input.address,
    lat: input.geo?.lat ?? null,
    lng: input.geo?.lng ?? null,
    showExactLocation: input.showExactLocation,
    coveredM2: input.coveredM2 ?? null,
    totalM2: input.totalM2 ?? null,
    rooms: input.rooms ?? null,
    bedrooms: input.bedrooms ?? null,
    bathrooms: input.bathrooms ?? null,
    condition: input.condition ?? null,
    ageYears: input.ageYears ?? null,
  };
}

/** Nombres (nunca valores) de los campos escalares que cambian: la auditoria no guarda direccion ni coordenadas. */
function changedFieldNames(before: PropertyModel, next: PropertyFields): string[] {
  return (Object.keys(next) as (keyof PropertyFields)[]).filter((key) => before[key] !== next[key]);
}

const sameSet = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((value) => b.includes(value));

const LIVE_STATUSES = ["published", "paused"] as const;

/**
 * Inmuebles (D12). TODO corre en la transaccion del request, ya bajo `app.tenant_id`: el tenant sale del
 * contexto y un inmueble de otro tenant es invisible (404). El panel ve `address`, `lat` y `lng` completos
 * (son del propio tenant), pero NUNCA van a logs, `AuditLog` ni outbox: la auditoria guarda ids y NOMBRES de
 * campos modificados, no valores de ubicacion.
 */
export function createPropertyService({
  repository,
  listings,
  clock,
  mediaUrls,
}: PropertyServiceDeps) {
  async function findProperty(id: string, lock: boolean): Promise<PropertyModel> {
    const property = await PropertyModel.findOne({
      where: { id, tenantId: requireTenantId() },
      ...(lock
        ? { lock: Transaction.LOCK.NO_KEY_UPDATE, transaction: requireContext().transaction }
        : {}),
    });
    if (!property) throw notFound();
    return property;
  }

  /** Reemplaza las comodidades y los ambientes (el rol `app` no actualiza `PropertyAmenity`: se borra y se inserta). */
  async function replaceChildren(
    propertyId: string,
    amenityIds: readonly string[],
    roomDetails: readonly { roomTypeId: string; quantity: number }[],
  ): Promise<void> {
    const tenantId = requireTenantId();
    await PropertyAmenityModel.destroy({ where: { tenantId, propertyId } });
    await PropertyRoomModel.destroy({ where: { tenantId, propertyId } });
    if (amenityIds.length > 0) {
      await PropertyAmenityModel.bulkCreate(
        amenityIds.map((amenityId) => ({ tenantId, propertyId, amenityId })),
      );
    }
    if (roomDetails.length > 0) {
      await PropertyRoomModel.bulkCreate(
        roomDetails.map((room) => ({
          tenantId,
          propertyId,
          roomTypeId: room.roomTypeId,
          quantity: room.quantity,
        })),
      );
    }
  }

  async function currentChildren(propertyId: string): Promise<{
    amenityIds: string[];
    rooms: { roomTypeId: string; quantity: number }[];
  }> {
    const tenantId = requireTenantId();
    const [amenities, rooms] = await Promise.all([
      PropertyAmenityModel.findAll({ where: { tenantId, propertyId } }),
      PropertyRoomModel.findAll({ where: { tenantId, propertyId } }),
    ]);
    return {
      amenityIds: amenities.map((row) => row.amenityId),
      rooms: rooms.map((row) => ({ roomTypeId: row.roomTypeId, quantity: row.quantity })),
    };
  }

  /** Nombres de tipo, localidad y barrio por id (lote). El barrio no visible bajo RLS queda en `null`. */
  async function loadLookups(
    rows: readonly {
      propertyTypeId: string;
      localityId: string | null;
      neighborhoodId: string | null;
    }[],
  ) {
    const typeIds = [...new Set(rows.map((row) => row.propertyTypeId))];
    const localityIds = [
      ...new Set(rows.flatMap((row) => (row.localityId ? [row.localityId] : []))),
    ];
    const neighborhoodIds = [
      ...new Set(rows.flatMap((row) => (row.neighborhoodId ? [row.neighborhoodId] : []))),
    ];
    // Catalogos globales: el guard no les inyecta la transaccion; se pasa explicita (ver `assertCatalogRefs`).
    const { transaction } = requireContext();
    const [types, localities, neighborhoods] = await Promise.all([
      PropertyTypeModel.findAll({ where: { id: { [Op.in]: typeIds } }, transaction }),
      localityIds.length > 0
        ? LocalityModel.findAll({
            where: { id: { [Op.in]: localityIds } },
            attributes: ["id", "name"],
            transaction,
          })
        : Promise.resolve([]),
      neighborhoodIds.length > 0
        ? NeighborhoodModel.findAll({
            where: { id: { [Op.in]: neighborhoodIds } },
            attributes: ["id", "name"],
            transaction,
          })
        : Promise.resolve([]),
    ]);
    const typeDto = (id: string): PropertyTypeDto => {
      const row = types.find((type) => type.id === id);
      return row ? { id: row.id, name: row.name, slug: row.slug } : { id, name: "", slug: "" };
    };
    const ref = (
      list: readonly { id: string; name: string }[],
      id: string | null,
    ): LocationRef | null => {
      const row = id ? list.find((item) => item.id === id) : undefined;
      return row ? { id: row.id, name: row.name } : null;
    };
    return {
      type: typeDto,
      locality: (id: string | null) => ref(localities, id),
      neighborhood: (id: string | null) => ref(neighborhoods, id),
    };
  }

  async function buildDto(property: PropertyModel): Promise<PropertyDto> {
    const tenantId = requireTenantId();
    const lookups = await loadLookups([property]);
    const [amenityLinks, roomRows, media, summaries] = await Promise.all([
      PropertyAmenityModel.findAll({ where: { tenantId, propertyId: property.id } }),
      PropertyRoomModel.findAll({ where: { tenantId, propertyId: property.id } }),
      PropertyMediaModel.findAll({ where: { tenantId, propertyId: property.id } }),
      loadListingSummaries([property.id]),
    ]);
    const amenities =
      amenityLinks.length > 0
        ? await AmenityModel.findAll({
            where: { id: { [Op.in]: amenityLinks.map((link) => link.amenityId) } },
            order: [["name", "ASC"]],
            transaction: requireContext().transaction,
          })
        : [];
    const roomTypes =
      roomRows.length > 0
        ? await RoomTypeModel.findAll({
            where: { id: { [Op.in]: roomRows.map((row) => row.roomTypeId) } },
            transaction: requireContext().transaction,
          })
        : [];
    const roomDetails: PropertyRoomDto[] = roomRows.flatMap((row) => {
      const type = roomTypes.find((candidate) => candidate.id === row.roomTypeId);
      return type
        ? [{ roomType: { id: type.id, name: type.name, slug: type.slug }, quantity: row.quantity }]
        : [];
    });
    return toPropertyDto(
      property,
      {
        propertyType: lookups.type(property.propertyTypeId),
        locality: lookups.locality(property.localityId),
        neighborhood: lookups.neighborhood(property.neighborhoodId),
        amenities: amenities.map((row) => ({ id: row.id, name: row.name, slug: row.slug })),
        roomDetails: roomDetails.sort((a, b) => a.roomType.name.localeCompare(b.roomType.name)),
        media,
        listings: summaries.get(property.id) ?? [],
      },
      mediaUrls,
    );
  }

  return {
    /** Cartera de inmuebles con filtros, busqueda por direccion y paginacion. Nunca filas de otro tenant. */
    async list(query: PropertyListQuery): Promise<Paginated<PropertyListItemDto>> {
      assertPageInRange(query.page);
      const { rows, total } = await repository.search({
        q: query.q,
        propertyTypeId: query.propertyTypeId,
        localityId: query.localityId,
        sort: query.sort,
        order: query.order,
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      const lookups = await loadLookups(rows);
      const summaries = await loadListingSummaries(rows.map((row) => row.id));
      return {
        items: rows.map((row) =>
          toPropertyListItemDto(
            row,
            {
              propertyType: lookups.type(row.propertyTypeId),
              locality: lookups.locality(row.localityId),
              neighborhood: lookups.neighborhood(row.neighborhoodId),
              listings: summaries.get(row.id) ?? [],
            },
            mediaUrls,
          ),
        ),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.ceil(total / query.pageSize),
      };
    },

    async get(id: string): Promise<PropertyDto> {
      return buildDto(await findProperty(id, false));
    },

    /** Alta. Ni `id`, ni `tenantId`, ni fechas se aceptan del body (el schema descarta lo que no declara). */
    async create(actor: SessionLocals, input: CreatePropertyInput): Promise<PropertyDto> {
      await assertCatalogRefs(input);
      const property = await PropertyModel.create({
        tenantId: requireTenantId(),
        ...toFields(input),
      });
      await replaceChildren(property.id, input.amenityIds, input.roomDetails);
      await writeAudit({
        userId: actor.userId,
        entity: "Property",
        entityId: property.id,
        action: "property.create",
        after: {
          propertyTypeId: property.propertyTypeId,
          localityId: property.localityId,
          neighborhoodId: property.neighborhoodId,
        },
      });
      return buildDto(property);
    },

    /**
     * Reemplazo completo (`PUT`): los campos, las comodidades y los ambientes quedan como vienen. Los medios
     * no viajan aca. Si algo cambia y el inmueble tiene publicaciones vivas, encola su revalidacion (L08).
     */
    async update(
      actor: SessionLocals,
      id: string,
      input: UpdatePropertyInput,
    ): Promise<PropertyDto> {
      // Orden de locks: publicaciones del inmueble y luego el inmueble (el mismo que al publicar: listing ->
      // property). Asi una publicacion no puede pasar a `published` en otra transaccion entre la lectura de sus
      // estados y el commit de este reemplazo. Un inmueble ajeno o inexistente no tiene publicaciones: 404 igual.
      const siblings = await ListingModel.findAll({
        where: { tenantId: requireTenantId(), propertyId: id },
        lock: Transaction.LOCK.UPDATE,
        transaction: requireContext().transaction,
        order: [["id", "ASC"]],
      });
      const property = await findProperty(id, true);
      await assertCatalogRefs(input);
      const next = toFields(input);
      const children = await currentChildren(property.id);
      const fields = changedFieldNames(property, next);
      if (!sameSet(children.amenityIds, input.amenityIds)) fields.push("amenityIds");
      const sameRooms =
        children.rooms.length === input.roomDetails.length &&
        children.rooms.every((room) =>
          input.roomDetails.some(
            (other) => other.roomTypeId === room.roomTypeId && other.quantity === room.quantity,
          ),
        );
      if (!sameRooms) fields.push("roomDetails");

      await property.update(next);
      await replaceChildren(property.id, input.amenityIds, input.roomDetails);

      // Una publicacion `published` debe seguir siendo publicable con los datos nuevos (localidad, tipo,
      // direccion, portada...): si no, 422 PUBLISH_VALIDATION_FAILED y el rollback deshace el reemplazo.
      const published = siblings.filter((listing) => listing.status === "published");
      if (published.length > 0) {
        const tenant = await loadTenantInfo();
        const seen = new Set<string>();
        const errors: PublishError[] = [];
        for (const listing of published) {
          for (const error of await collectPublishErrors(listing, tenant)) {
            const key = `${error.field}|${error.code}`;
            if (!seen.has(key)) {
              seen.add(key);
              errors.push(error);
            }
          }
        }
        if (errors.length > 0) throw publishValidationError(errors);
      }

      if (fields.length > 0) {
        await writeAudit({
          userId: actor.userId,
          entity: "Property",
          entityId: property.id,
          action: "property.update",
          after: { fields },
        });
        for (const listing of siblings.filter((l) => LIVE_STATUSES.some((s) => s === l.status))) {
          await enqueueRevalidation(
            {
              listingId: listing.id,
              propertyId: property.id,
              event: "property.updated",
            },
            clock,
          );
        }
      }
      return buildDto(property);
    },

    /** Baja (el rol lo filtra la ruta: owner/admin). Con publicaciones, 409: se conservan el historial y las metricas (D12). */
    async remove(actor: SessionLocals, id: string): Promise<void> {
      const property = await findProperty(id, true);
      const tenantId = requireTenantId();
      if ((await ListingModel.count({ where: { tenantId, propertyId: property.id } })) > 0) {
        throw conflict("El inmueble tiene publicaciones y no se puede eliminar");
      }
      await PropertyModel.destroy({ where: { id: property.id, tenantId } });
      await writeAudit({
        userId: actor.userId,
        entity: "Property",
        entityId: property.id,
        action: "property.delete",
        before: { propertyTypeId: property.propertyTypeId, localityId: property.localityId },
      });
    },

    /**
     * Duplica el inmueble (datos, comodidades y ambientes) y, con `includeListing`, sus publicaciones no
     * cerradas como BORRADORES nuevos (precio y moneda, expensas, agente si sigue activo, traducciones con
     * slug nuevo; no se copia `isFeatured`). Las fotos son de cada unidad: copiarlas (`copyMedia`) queda para
     * M3-04 (la base exige la carpeta del inmueble nuevo en el `cloudinaryId`) y por ahora responde 422.
     */
    async duplicate(
      actor: SessionLocals,
      id: string,
      input: DuplicatePropertyInput,
    ): Promise<PropertyDto> {
      const source = await findProperty(id, false);
      if (input.copyMedia) {
        throw validationError([
          {
            field: "copyMedia",
            message: "Copiar las fotos todavía no está disponible: cargalas en el inmueble nuevo",
          },
        ]);
      }
      const tenantId = requireTenantId();
      const children = await currentChildren(source.id);
      const copy = await PropertyModel.create({
        tenantId,
        propertyTypeId: source.propertyTypeId,
        localityId: source.localityId,
        neighborhoodId: source.neighborhoodId,
        address: source.address,
        lat: source.lat,
        lng: source.lng,
        showExactLocation: source.showExactLocation,
        coveredM2: source.coveredM2,
        totalM2: source.totalM2,
        rooms: source.rooms,
        bedrooms: source.bedrooms,
        bathrooms: source.bathrooms,
        condition: source.condition,
        ageYears: source.ageYears,
      });
      await replaceChildren(copy.id, children.amenityIds, children.rooms);
      await writeAudit({
        userId: actor.userId,
        entity: "Property",
        entityId: copy.id,
        action: "property.duplicate",
        after: { sourcePropertyId: source.id, includeListing: input.includeListing },
      });

      if (input.includeListing) {
        const sourceListings = await ListingModel.findAll({
          where: { tenantId, propertyId: source.id, status: { [Op.ne]: "closed" } },
          order: [["createdAt", "ASC"]],
        });
        for (const listing of sourceListings) {
          const translations = await ListingTranslationModel.findAll({
            where: { tenantId, listingId: listing.id },
          });
          await listings.createDraft(actor, {
            propertyId: copy.id,
            operation: listing.operation,
            priceAmount: listing.priceAmount,
            priceCurrency: listing.priceCurrency,
            priceVisible: listing.priceVisible,
            expensesAmountArs: listing.expensesAmountArs,
            financingAvailable: listing.financingAvailable,
            financingDetail: listing.financingDetail,
            isFeatured: false,
            agentId: await listings.activeAgentOrNull(listing.agentId),
            translations: translations.map((t) => ({
              locale: t.locale,
              title: t.title,
              description: t.description,
              status: "draft" as const,
            })),
          });
        }
      }
      return buildDto(copy);
    },
  };
}

export type PropertyService = ReturnType<typeof createPropertyService>;
