# Módulo `media` (M3-04 / M3-04b)

Medios (fotos, videos y planos) de un inmueble. El navegador **sube directo a Cloudinary** con una firma que entrega la API; después la API **registra** el archivo verificándolo contra el proveedor. Los endpoints (superficie `panel`, todos los roles de D10) son:

| Ruta                                           | Qué hace                                                                                                                                                              |
| ---------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /api/v1/properties/:id/media/sign`       | Firma la subida: carpeta `smartprop/<tenantId>/properties/<propertyId>`, `timestamp` del `Clock` y `allowed_formats`.                                                 |
| `POST /api/v1/properties/:id/media`            | Registra un archivo ya subido: prefijo de carpeta reconstruido desde la sesión, `verifyUploaded`, formato y tamaño reales, tope y duplicado bajo `FOR NO KEY UPDATE`. |
| `PUT /api/v1/properties/:id/media/order`       | Reordena (un solo `UPDATE`; el único diferible se verifica al final de la sentencia).                                                                                 |
| `PUT /api/v1/properties/:id/media/:mediaId`    | Edita `altByLocale`.                                                                                                                                                  |
| `DELETE /api/v1/properties/:id/media/:mediaId` | Borra la fila, recompacta y pide `destroy` del id **de la fila** después de confirmar la transacción.                                                                 |

## Cómo se acota lo que el navegador puede subir

La firma de Cloudinary cubre `folder`, `timestamp` y `allowed_formats` (`jpg,png,webp` para imagen y plano, `mp4` para video), y `upload_preset` si hay uno configurado. El `resource_type` va **en la URL** y no se firma: la misma firma se puede usar contra `/image/upload`, `/raw/upload` o `/auto/upload`. Lo que impide subir HTML, SVG u otros archivos por esas vías es `allowed_formats`, que el navegador **debe enviar con el mismo valor** (la respuesta de `sign` lo trae en `allowedFormats`).

Cloudinary **no** permite restringir el tamaño con parámetros de una subida firmada: eso solo se logra con un `upload_preset`. Por eso el registro vuelve a verificar formato y tamaño con los datos **reales** del proveedor y, si no cumplen, hace `destroy` best-effort del archivo (solo si el id pasó la validación de prefijo) y responde 422.

> Contrato pendiente (`packages/shared`): `MediaSignResponseDto` no tiene el campo `allowedFormats`; la API lo envía igual (los schemas Zod no son estrictos). Hay que agregarlo al contrato para que el panel lo tipe.

## Configuración requerida en la cuenta de Cloudinary

Estas cuentas no se pueden configurar desde el código; son requisitos de despliegue:

1. **Modo de carpetas fijas (fixed folder mode).** El diseño y el `CHECK` de la base exigen que el `public_id` sea `smartprop/<tenantId>/properties/<propertyId>/<archivo>`. En el modo de carpetas _dinámico_, `folder` solo fija la ubicación (`asset_folder`) y el `public_id` **no** lleva el prefijo: el registro lo rechaza con un 422 claro (no es un 500), pero ninguna subida podría registrarse. Si no se puede usar el modo fijo, hay que firmar además `public_id_prefix`/`asset_folder` y revisar `isOwnMediaId` (decisión nueva).
2. **Desactivar la subida `raw`** y la entrega de tipos restringidos (en _Settings → Security → Restricted media types_, deshabilitar `raw`, `auto` y los formatos que no se usan, como SVG, PDF y ZIP). `allowed_formats` ya frena el abuso con la firma de SmartProp; esto es la defensa de la cuenta.
3. **Un `upload_preset` firmado** (modo _signed_) con `allowed_formats = jpg,png,webp,mp4`, `max_file_size` (10 MB; 100 MB si admite video: preferible un preset por tipo) y la carpeta fija. Se configura en la variable `CLOUDINARY_UPLOAD_PRESET`; la API lo firma y lo devuelve en `uploadPreset`. Es la **única** forma de limitar el tamaño del lado de Cloudinary.
4. **Cuota de la Admin API.** `verifyUploaded` usa la Admin API, con cuota por hora de la cuenta (varía por plan). `MEDIA_GLOBAL_RATE_LIMIT_PER_HOUR` (por defecto 1500, para toda la API) debe ser **menor** que esa cuota; al agotarse, el registro devuelve 429 con `Retry-After`.

## Variables de entorno

`CLOUDINARY_CLOUD_NAME`, `CLOUDINARY_API_KEY`, `CLOUDINARY_API_SECRET` (obligatorias en producción, las tres juntas, secreto distinto de los demás), `CLOUDINARY_UPLOAD_PRESET`, `CLOUDINARY_API_BASE_URL` y `CLOUDINARY_DELIVERY_BASE_URL` (en producción solo `https` y host `*.cloudinary.com`), `MEDIA_MAX_PER_PROPERTY`, `MEDIA_RATE_LIMIT_TENANT_PER_HOUR`, `MEDIA_RATE_LIMIT_USER_PER_HOUR`, `MEDIA_GLOBAL_RATE_LIMIT_PER_HOUR`, `MEDIA_VERIFY_CONCURRENCY`, `MEDIA_VERIFY_BUDGET_MS`.

Sin claves, la API **solo** arranca con el almacén falso en memoria si `NODE_ENV=test` o `MEDIA_STORAGE=fake` **y** la base de datos es de loopback; `MEDIA_STORAGE` se rechaza en producción.

## La verificación y la transacción

El middleware de L01 abre la transacción del request antes de llegar al handler, por lo que `verifyUploaded` corre **dentro** de ella y retiene una conexión del pool. Para que un Cloudinary lento no agote el pool:

- presupuesto **total** de `MEDIA_VERIFY_BUDGET_MS` (3 s por defecto, reintento incluido) y un solo reintento;
- como mucho `MEDIA_VERIFY_CONCURRENCY` verificaciones simultáneas por proceso (4 por defecto, **sin cola**): la siguiente recibe 503 `Servicio no disponible` con `Retry-After: 1`. Mantener `MEDIA_VERIFY_CONCURRENCY` por debajo de la mitad del pool de Sequelize.

## Resuelto en M3-05

- **Barrido de huérfanos** (`worker/jobs/sweep-media-orphans.ts`, cron `media-orphans`): por tenant, lista en Cloudinary solo `smartprop/<tenantId>/properties/`, descarta lo reciente (`MEDIA_ORPHAN_GRACE_HOURS`) y lo que no cumple `<carpeta>/<propertyId>/<archivo>`, y destruye lo que no tiene fila en `PropertyMedia`. Idempotente; usa `MediaStorage.listResources`.
- **Revalidación**: los cambios de medios usan el helper único `enqueueRevalidation` (evento `media.changed`, sin `listingId`).
- **`AuditLog`** de altas (`media.add`) y bajas (`media.remove`): solo ids y tipo.
- **Regla de portada** en `order` y `PUT :mediaId` (409 si el cambio deja a una publicación `published` sin portada con texto alternativo), y `PUT :mediaId` toma el lock del inmueble.

## Pendiente

- La regla de portada sigue sin integrarse con `validatePublishable` (las dos comparten `getCoverMedia`).
