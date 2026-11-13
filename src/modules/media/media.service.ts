import type {
  MediaOrderInput,
  MediaRegisterInput,
  MediaSignResponseDto,
  MediaSignRequest,
  PropertyMediaDto,
  UpdateMediaInput,
} from "@smartprop/shared";
import type { Logger } from "pino";
import { Semaphore, SemaphoreFullError } from "../../shared/crypto/semaphore.js";
import type { MediaRepository } from "../../db/repositories/media.repository.js";
import {
  MediaStorageError,
  resourceTypeOf,
  type CloudinaryResourceType,
  type MediaStorage,
} from "../../integrations/cloudinary/index.js";
import type { Clock } from "../../shared/clock/index.js";
import { CodedError, notFound, validationError } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { writeAudit } from "../auth/audit.js";
import { enqueueRevalidation } from "../listing/listing.revalidation.js";
import type { MediaConfig } from "./media.config.js";
import { toMediaDto, toMediaDtos, toSignResponse } from "./media.mapper.js";
import {
  changeBreaksCover,
  deletionBreaksCover,
  describeUploadProblem,
  isOwnMediaId,
  mediaFolder,
  SIGNED_ALLOWED_FORMATS,
} from "./media.rules.js";

export interface MediaServiceDeps {
  repository: MediaRepository;
  storage: MediaStorage;
  clock: Clock;
  config: MediaConfig;
  logger: Logger;
  /** Tope de verificaciones simultaneas contra Cloudinary (sin cola). Por defecto, uno propio con `config.verifyConcurrency`. */
  verifyGate?: Semaphore;
}

/** Borrado pendiente en el proveedor: el handler lo ejecuta DESPUES de confirmar la transaccion. */
export interface PendingDestroy {
  run: () => Promise<void>;
}

export interface MediaService {
  sign(
    session: SessionLocals,
    propertyId: string,
    input: MediaSignRequest,
  ): Promise<MediaSignResponseDto>;
  addUploaded(
    session: SessionLocals,
    propertyId: string,
    input: MediaRegisterInput,
  ): Promise<PropertyMediaDto>;
  updateAlt(
    propertyId: string,
    mediaId: string,
    input: UpdateMediaInput,
  ): Promise<PropertyMediaDto>;
  reorder(propertyId: string, input: MediaOrderInput): Promise<PropertyMediaDto[]>;
  remove(session: SessionLocals, propertyId: string, mediaId: string): Promise<PendingDestroy>;
}

const unavailable = (): CodedError =>
  // El errorHandler solo deja pasar este mensaje en un 5xx (y no expone `code`).
  new CodedError("Servicio no disponible", 503, "SERVICE_UNAVAILABLE");

/** Demasiadas verificaciones en curso contra Cloudinary: 503 con `Retry-After` (el errorHandler lo envia). */
export class MediaBusyError extends CodedError {
  readonly retryAfterSeconds = 1;
  constructor() {
    super("Servicio no disponible", 503, "SERVICE_UNAVAILABLE");
    this.name = "MediaBusyError";
  }
}

/** 409 compartido por reordenar y editar el texto de la portada de una publicacion publicada. */
function coverConflict(): CodedError {
  return new CodedError(
    "La publicación necesita una foto de portada con texto alternativo. Mantené una imagen primera con su texto alternativo, o pausá la publicación antes de este cambio.",
    409,
    "CONFLICT",
  );
}

function tenantOf(session: SessionLocals): string {
  // Las rutas de panel siempre tienen tenant; un superadmin no llega aca (restrictTo).
  if (!session.tenantId) throw notFound();
  return session.tenantId;
}

export function createMediaService(deps: MediaServiceDeps): MediaService {
  const { repository, storage, clock, config, logger } = deps;
  const verifyGate = deps.verifyGate ?? new Semaphore(config.verifyConcurrency, 0);

  /** Borra un archivo de Cloudinary sin propagar el fallo: el archivo huerfano no afecta a nadie. Sin ids ni datos en el log. */
  async function destroyQuietly(
    publicId: string,
    resourceType: CloudinaryResourceType,
  ): Promise<void> {
    try {
      await storage.destroy(publicId, resourceType);
    } catch (error) {
      if (error instanceof MediaStorageError) {
        logger.warn(
          { op: error.operation, errorCode: error.code, status: error.status },
          "media destroy failed",
        );
      } else {
        logger.warn({ op: "destroy" }, "media destroy failed");
      }
    }
  }

  /** Cambios de medios con una publicacion `published`: el sitio debe regenerar la ficha (mismo job que M3-03). */
  async function revalidateIfLive(propertyId: string): Promise<void> {
    if (!(await repository.hasPublishedListing(propertyId))) return;
    await enqueueRevalidation({ propertyId, event: "media.changed" }, clock);
  }

  function assertRoom(count: number): void {
    if (count >= config.maxPerProperty) {
      throw new CodedError(
        `El inmueble ya tiene el máximo de ${String(config.maxPerProperty)} archivos. Eliminá alguno para subir otro.`,
        409,
        "CONFLICT",
      );
    }
  }

  return {
    async sign(session, propertyId, input) {
      const tenantId = tenantOf(session);
      // El inmueble debe ser del tenant de la sesion (404 si no existe o es de otro).
      if (!(await repository.propertyExists(propertyId))) throw notFound();
      assertRoom((await repository.listMedia(propertyId)).length);
      // Carpeta y tipo salen del servidor: la firma solo sirve para subir a ESTA carpeta. El nombre del
      // archivo lo genera Cloudinary (aleatorio): el cliente no lo elige.
      const signed = storage.signUpload({
        folder: mediaFolder(tenantId, propertyId),
        resourceType: resourceTypeOf(input.type),
        timestamp: Math.floor(clock.now().getTime() / 1000),
        // Firmado: sin esto la misma firma serviria en /raw/upload o /auto/upload (el tipo va en la URL).
        allowedFormats: SIGNED_ALLOWED_FORMATS[input.type],
      });
      return toSignResponse(signed);
    },

    async addUploaded(session, propertyId, input) {
      const tenantId = tenantOf(session);
      if (!(await repository.propertyExists(propertyId))) throw notFound();
      // No se confia en el id del cliente: debe ser de la carpeta de ESTE inmueble (prefijo reconstruido).
      if (!isOwnMediaId(tenantId, propertyId, input.cloudinaryId)) {
        throw validationError([
          { field: "cloudinaryId", message: "El archivo no corresponde a este inmueble" },
        ]);
      }
      // El archivo tiene que existir en Cloudinary y cumplir tipo, formato y tamaño segun el PROVEEDOR.
      // Esta llamada corre DENTRO de la transaccion del request (retiene una conexion): por eso tiene un
      // presupuesto total corto (ver `CloudinaryStorage`) y un tope de verificaciones simultaneas SIN cola, para
      // que un Cloudinary lento no agote el pool.
      let resource;
      try {
        resource = await verifyGate.run(() =>
          storage.verifyUploaded(input.cloudinaryId, resourceTypeOf(input.type)),
        );
      } catch (error) {
        if (error instanceof SemaphoreFullError) throw new MediaBusyError();
        if (error instanceof MediaStorageError) {
          logger.warn(
            { op: error.operation, errorCode: error.code, status: error.status },
            "media verify failed",
          );
          throw unavailable();
        }
        throw error;
      }
      if (!resource) {
        throw validationError([
          { field: "cloudinaryId", message: "No encontramos el archivo subido. Subilo de nuevo." },
        ]);
      }
      const problem = describeUploadProblem(input.type, resource);
      if (problem) {
        // El archivo existe pero no cumple: se borra de Cloudinary (best-effort, sin esperar ni cambiar la
        // respuesta). El id ya paso la validacion de prefijo: es de la carpeta de este inmueble.
        void destroyQuietly(input.cloudinaryId, resourceTypeOf(input.type));
        throw validationError([{ field: "cloudinaryId", message: problem }]);
      }

      // Con el inmueble bloqueado: tope, duplicado y posicion final sin carreras.
      if (!(await repository.lockProperty(propertyId))) throw notFound();
      const current = await repository.listMedia(propertyId);
      assertRoom(current.length);
      if (current.some((item) => item.cloudinaryId === input.cloudinaryId)) {
        throw new CodedError("Ese archivo ya está cargado en el inmueble", 409, "CONFLICT");
      }
      const created = await repository.insertMedia({
        propertyId,
        type: input.type,
        cloudinaryId: input.cloudinaryId,
        altByLocale: input.altByLocale ?? {},
      });
      await writeAudit({
        userId: session.userId,
        entity: "PropertyMedia",
        entityId: created.id,
        action: "media.add",
        after: { propertyId, type: created.type },
      });
      await revalidateIfLive(propertyId);
      return toMediaDto(created, [...current, created], storage);
    },

    async updateAlt(propertyId, mediaId, input) {
      // Con el inmueble bloqueado: serializa contra publicar, reordenar y borrar (la regla de portada se
      // comprueba sobre un estado que nadie mas cambia).
      if (!(await repository.lockProperty(propertyId))) throw notFound();
      const current = await repository.listMedia(propertyId);
      if (!current.some((item) => item.id === mediaId)) throw notFound();
      if (await repository.hasPublishedListing(propertyId)) {
        const after = current.map((item) =>
          item.id === mediaId ? { ...item, altByLocale: input.altByLocale } : item,
        );
        if (changeBreaksCover(current, after)) throw coverConflict();
      }
      const updated = await repository.updateAlt(propertyId, mediaId, input.altByLocale);
      if (!updated) throw notFound();
      await revalidateIfLive(propertyId);
      return toMediaDto(updated, await repository.listMedia(propertyId), storage);
    },

    async reorder(propertyId, input) {
      if (!(await repository.lockProperty(propertyId))) throw notFound();
      const current = await repository.listMedia(propertyId);
      const known = new Set(current.map((item) => item.id));
      // Exactamente los medios del inmueble: ni de menos, ni de mas, ni ajenos (indistinguibles de inexistentes).
      const exact =
        input.mediaIds.length === current.length && input.mediaIds.every((id) => known.has(id));
      if (!exact) {
        throw validationError([
          {
            field: "mediaIds",
            message: "La lista debe incluir exactamente los archivos del inmueble, sin repetir",
          },
        ]);
      }
      if (await repository.hasPublishedListing(propertyId)) {
        const byId = new Map(current.map((item) => [item.id, item]));
        const after = input.mediaIds.map((id, position) => ({ ...byId.get(id)!, position }));
        if (changeBreaksCover(current, after)) throw coverConflict();
      }
      await repository.reorder(propertyId, input.mediaIds);
      await revalidateIfLive(propertyId);
      return toMediaDtos(await repository.listMedia(propertyId), storage);
    },

    async remove(session, propertyId, mediaId) {
      const tenantId = tenantOf(session);
      if (!(await repository.lockProperty(propertyId))) throw notFound();
      const target = await repository.findMedia(propertyId, mediaId);
      if (!target) throw notFound();
      const live = await repository.hasPublishedListing(propertyId);
      if (live && deletionBreaksCover(await repository.listMedia(propertyId), mediaId)) {
        throw new CodedError(
          "No se puede eliminar la portada: la publicación necesita una foto de portada con texto alternativo. Subí otra foto o cambiá la portada antes de eliminarla.",
          409,
          "CONFLICT",
        );
      }
      if (!(await repository.deleteMedia(propertyId, mediaId))) throw notFound();
      await repository.compactPositions(propertyId);
      await writeAudit({
        userId: session.userId,
        entity: "PropertyMedia",
        entityId: mediaId,
        action: "media.remove",
        before: { propertyId, type: target.type },
      });
      await revalidateIfLive(propertyId);

      // El id publico a destruir sale de la FILA del propio tenant, nunca del request; y se vuelve a
      // comprobar que pertenece a la carpeta de este inmueble antes de pedirlo.
      const publicId = target.cloudinaryId;
      const resourceType: CloudinaryResourceType = resourceTypeOf(target.type);
      const own = isOwnMediaId(tenantId, propertyId, publicId);
      return {
        run: async () => {
          if (!own) {
            logger.error(
              { op: "destroy" },
              "media destroy skipped: id outside the property folder",
            );
            return;
          }
          await destroyQuietly(publicId, resourceType);
        },
      };
    },
  };
}
