/**
 * Almacen de medios (Cloudinary) detras de una interfaz: la API nunca habla con el proveedor desde otro
 * lugar. Hay una implementacion real (`CloudinaryStorage`) y una falsa en memoria (`FakeMediaStorage`).
 * Las pruebas NUNCA llaman al servicio real.
 */

/** Tipo de recurso de Cloudinary. Los planos son imagenes. */
export type CloudinaryResourceType = "image" | "video";

export interface SignUploadInput {
  /** Carpeta a la que queda restringida la subida (la arma el servicio desde la sesion, nunca el cliente). */
  folder: string;
  /** Si se omite, Cloudinary genera un id aleatorio dentro de la carpeta (el cliente tampoco lo elige). */
  publicId?: string;
  resourceType: CloudinaryResourceType;
  /** Segundos desde epoch (del `Clock`). Cloudinary rechaza firmas con mas de una hora. */
  timestamp: number;
  /**
   * Formatos que Cloudinary acepta en esta subida (`allowed_formats`). Va FIRMADO: el `resource_type` viaja en la
   * URL y no se firma, asi que esta restriccion es lo que impide reusar la firma para subir otro tipo de archivo.
   */
  allowedFormats?: readonly string[];
}

/** Lo que recibe el navegador para subir directo. NUNCA incluye el secreto. */
export interface SignedUpload {
  cloudName: string;
  /** Clave PUBLICA de la cuenta (no es el secreto). */
  apiKey: string;
  timestamp: number;
  signature: string;
  folder: string;
  publicId?: string;
  /** `allowed_formats` firmado (separado por comas): el navegador DEBE enviarlo igual para que la firma valga. */
  allowedFormats?: string;
  /** `upload_preset` firmado, si la cuenta tiene uno configurado (maximo de tamano y formatos del lado de Cloudinary). */
  uploadPreset?: string;
  resourceType: CloudinaryResourceType;
}

/** Lo que Cloudinary dice de un archivo ya subido (no lo que declara el cliente). */
export interface UploadedResource {
  publicId: string;
  resourceType: CloudinaryResourceType;
  /** Formato en minusculas (`jpg`, `png`, `webp`, `mp4`). */
  format: string;
  bytes: number;
  /** Cuando se subio (lo informa el proveedor al listar; `verifyUploaded` no lo necesita). */
  createdAt?: Date;
}

/** Una pagina del listado de una carpeta del proveedor. */
export interface ListedResources {
  resources: UploadedResource[];
  /** Cursor para la pagina siguiente; ausente si no hay mas. */
  nextCursor?: string;
}

export interface DeliveryUrls {
  url: string;
  thumbnailUrl: string;
}

export interface MediaStorage {
  /** Nombre de la nube (dato publico: forma parte de las URLs). */
  readonly cloudName: string;
  /** Firma una subida directa restringida a `folder`. */
  signUpload(input: SignUploadInput): SignedUpload;
  /**
   * Consulta a Cloudinary (Admin API) el archivo `publicId`. `null` si no existe. Lanza
   * `MediaStorageError` si el proveedor falla o no responde.
   */
  verifyUploaded(
    publicId: string,
    resourceType: CloudinaryResourceType,
  ): Promise<UploadedResource | null>;
  /**
   * Lista (Admin API) los archivos cuyo id publico empieza con `prefix`, de a una pagina. Solo lo usa el
   * barrido de huerfanos, SIEMPRE con el prefijo de la carpeta de un tenant. Lanza `MediaStorageError` si el
   * proveedor falla o no responde.
   */
  listResources(
    prefix: string,
    resourceType: CloudinaryResourceType,
    cursor?: string,
  ): Promise<ListedResources>;
  /** Borra un archivo. Que no exista no es un error. Lanza `MediaStorageError` si el proveedor falla. */
  destroy(publicId: string, resourceType: CloudinaryResourceType): Promise<void>;
  /** URLs de entrega (original y miniatura) de un archivo. Funcion pura: no llama al proveedor. */
  deliveryUrls(
    type: "image" | "video" | "floorplan" | "tour",
    publicId: string,
    format?: string,
  ): DeliveryUrls;
}

export type MediaStorageErrorCode =
  /** El proveedor no respondio a tiempo, devolvio 5xx/429 tras los reintentos o no hubo red. */
  | "unavailable"
  /** El proveedor rechazo el pedido (4xx): credenciales, firma o parametros. No se reintenta. */
  | "rejected"
  /** La respuesta del proveedor no tiene la forma esperada. */
  | "invalid_response";

/**
 * Error de la integracion. El mensaje y los campos NUNCA llevan el cuerpo de la respuesta, la URL con
 * credenciales ni las claves: solo el codigo, la operacion y el status HTTP.
 */
export class MediaStorageError extends Error {
  readonly code: MediaStorageErrorCode;
  readonly operation: "verify" | "destroy" | "list";
  readonly status: number | undefined;

  constructor(
    code: MediaStorageErrorCode,
    operation: "verify" | "destroy" | "list",
    status?: number,
  ) {
    super(
      `Cloudinary ${operation}: ${code}${status === undefined ? "" : ` (HTTP ${String(status)})`}`,
    );
    this.name = "MediaStorageError";
    this.code = code;
    this.operation = operation;
    this.status = status;
  }
}

/** Tipo de recurso de Cloudinary que corresponde a un tipo de medio de SmartProp. */
export function resourceTypeOf(
  type: "image" | "video" | "floorplan" | "tour",
): CloudinaryResourceType {
  return type === "video" ? "video" : "image";
}
