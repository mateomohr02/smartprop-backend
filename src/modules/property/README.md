# Módulo `property` (inmuebles)

CRUD del inmueble (`Property`, D12), duplicado y validación contra el catálogo (D9). Superficie `panel`
(`Cache-Control: private, no-store`). El `tenantId` sale del contexto de la transacción, nunca del body, la URL ni
headers. Un inmueble de otro tenant responde **404** igual que uno inexistente.

| Endpoint                         | Roles       | Notas                                                                                                                                                    |
| -------------------------------- | ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /properties`                | todos       | Paginado (tope 100). Filtros: `q` (dirección o título, tolerante a acentos y tipeos), `propertyTypeId`, `localityId`, orden por `createdAt`/`updatedAt`. |
| `POST /properties`               | todos       | 201. `id`, `tenantId` y fechas del body se ignoran.                                                                                                      |
| `GET /properties/:id`            | todos       | Con comodidades, ambientes, medios y resumen de publicaciones.                                                                                           |
| `PUT /properties/:id`            | todos       | Reemplazo completo (campos, comodidades y ambientes). Si algo cambió, encola `revalidate` por cada publicación `published`/`paused`.                     |
| `DELETE /properties/:id`         | owner/admin | 409 si tiene publicaciones (se conserva el historial, D12).                                                                                              |
| `POST /properties/:id/duplicate` | todos       | Copia el inmueble y, con `includeListing`, sus publicaciones no cerradas como **borradores**.                                                            |

Los medios (`/properties/:id/media*`) son de M3-04.

## Reglas

- **Catálogo** (`property.refs.ts`): tipo de inmueble, localidad, comodidades y tipos de ambiente deben existir (422
  con todos los campos inválidos). El **barrio** se valida con un `SELECT` bajo RLS _antes_ de insertar: un barrio
  pendiente de otro tenant, uno inexistente y uno de otra localidad responden **igual** (422, campo
  `neighborhoodId`, mismo mensaje): no hay oráculo de existencia. El trigger `property_validate_neighborhood` es la
  segunda barrera. Los modelos de catálogo no son de tenant: el guard del ORM **no** les inyecta la transacción, hay
  que pasarla explícita (`requireContext().transaction`) o la consulta corre fuera del contexto.
- **Duplicar**: `copyMedia: true` responde 422 por ahora. La base exige que el `cloudinaryId` lleve la carpeta del
  inmueble nuevo, así que copiar fotos requiere la integración de Cloudinary (M3-04). Del listado se copian precio y
  moneda, expensas, traducciones (con slug nuevo, estado `draft`) y el agente si sigue activo; **no** se copia
  `isFeatured`. El cuerpo debe ser un objeto (`{}` alcanza).
- **Auditoría**: `property.create/update/delete/duplicate` sin PII: ids y _nombres_ de campos modificados; nunca
  `address`, `lat` ni `lng`.
- **Borrar un inmueble con fotos** elimina sus filas de `PropertyMedia` (CASCADE) pero no los archivos de Cloudinary:
  la limpieza de la carpeta es de M3-04.

## Privacidad de la ubicación (contrato para M4: endpoints públicos del sitio)

El panel ve `address`, `lat` y `lng` completos (son del propio tenant). **Ningún endpoint público** (`/public/**`,
firma HMAC del sitio) puede devolverlos exactos cuando `showExactLocation = false` (el valor por defecto):

1. `address`: no se devuelve. Se muestra, como mucho, localidad y barrio.
2. `lat`/`lng` exactos: no se devuelven. Se devuelve una ubicación **redondeada a ~300 m** (por ejemplo, el centro de
   una celda de grilla de ~0,003° ≈ 300 m, calculada en el servidor) y la bandera `approximate: true` para que el sitio
   dibuje un círculo en lugar de un pin.
3. Las **consultas de mapa** (`GET /public/listings/map`, caja de límites `geo <@ box`) deben filtrar con la ubicación
   ya redondeada o con el índice GiST sobre `geo` pero **devolver siempre la redondeada**; nunca ordenar por distancia
   exacta (`<->`) contra un punto que el visitante controle, porque el orden revela la posición real.
4. Con `showExactLocation = true` se puede devolver la ubicación exacta, nunca más que `lat`/`lng`/`address` del propio
   inmueble.
5. Ni la dirección ni las coordenadas van a logs, `AuditLog`, outbox, `ErrorLog` ni a las claves o tags de caché.
