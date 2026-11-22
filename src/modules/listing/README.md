# Módulo `listing` (publicaciones)

Publicaciones (`Listing`, D12) y sus transiciones de estado (L02). Superficie `panel`. Todo corre en la transacción
del request, ya bajo `app.tenant_id`; una publicación de otro tenant responde **404**.

| Endpoint                        | Roles                                  | Notas                                                                                                                                                                                                                                       |
| ------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /listings`                 | todos                                  | Paginado (tope 100). Filtros: `status`, `operation`, `propertyTypeId`, `localityId`, `agentId`, `q` (título o dirección); orden por `createdAt`, `updatedAt`, `publishedAt`, `price`. Cada ítem trae `leadCount` y `visits30d` (ver abajo). |
| `POST /listings`                | todos                                  | Siempre nace `draft`. 409 si ya hay una viva (no cerrada) para ese inmueble y operación.                                                                                                                                                    |
| `GET /listings/:id`             | todos                                  | Publicación + traducciones + `history` (`ListingDetailDto`, local al módulo).                                                                                                                                                               |
| `PUT /listings/:id`             | todos                                  | Reemplaza los datos comerciales; `translations` hace upsert por idioma. No cambia inmueble, operación ni estado.                                                                                                                            |
| `DELETE /listings/:id`          | owner/admin                            | Solo borradores.                                                                                                                                                                                                                            |
| `POST /listings/:id/transition` | todos (el servicio decide por destino) | `{ to, reason? }`. Cerrar: owner/admin.                                                                                                                                                                                                     |

## Reglas

- **L02** (`checkTransition` de `@smartprop/shared`): cerrada → 409 `LISTING_CLOSED` (cualquier cambio, también
  `agentId`); arista inexistente → 409 `INVALID_TRANSITION`; rol insuficiente → 403 (la arista se evalúa antes que el
  rol). La base impone la misma máquina con triggers; el servicio la previene para que nunca llegue un 500.
- **Publicar** (`draft → published` y también reactivar `paused → published`) ejecuta `validatePublishable` con los
  datos reales (inmueble, medios contados desde `PropertyMedia`, `Tenant.brokerLicense`, traducciones). Si falla: 422
  `PUBLISH_VALIDATION_FAILED` con `errors: [{ field, code, message }]` y **no cambia nada**.
- **Concurrencia**: la publicación se lee con `SELECT ... FOR UPDATE`; dos transiciones simultáneas se serializan y
  la segunda ve el estado nuevo (409). El alta bloquea el inmueble (`FOR NO KEY UPDATE`), así que dos altas de la
  misma operación dan 201 y 409.
- **Slugs** (`listing.slugs.ts`): `slugifyTitle` por idioma; único por tenant + idioma (sufijo `-2`, `-3`...). La
  asignación se serializa por idioma con un lock de transacción. En un borrador el slug se regenera si cambia el
  título; una vez fuera del borrador se **conserva** (la URL ya pudo indexarse).
- **Historial**: cada transición escribe `ListingStatusHistory` (de, a, motivo, usuario, fecha del `Clock`) y la fila
  de creación (`from = null`). `publishedAt` es la **primera** publicación (reactivar no la cambia); `closedAt` al cerrar.
- **Días en el mercado** (D3, `listing.days.ts`): días de calendario en `Tenant.timezone` entre `publishedAt` y
  `closedAt` (o ahora). Las pausas no se descuentan (supuesto a confirmar).
- **Agente** (`agentId`): usuario **activo** del mismo tenant con rol agente/admin/owner; cualquier otro caso es 422
  con el mismo mensaje.
- **Auditoría** sin PII: `listing.create/update/transition/delete`. El `update` registra los campos modificados con su
  valor anterior y nuevo _solo para datos comerciales_ (precio, moneda, visibilidad, destacada, agente), que es el
  historial de precios de L02.

## `leadCount` y `visits30d` del listado (M5-05/M6-05)

Una sola consulta por página (`repository.pageStats`, sin N+1), siempre con `tenantId` explícito y bajo RLS. `leadCount` = leads del tenant ligados a la publicación (todos los estados). `visits30d` = suma de `property_view` entre hoy y los 29 días anteriores (días de `Tenant.timezone`), **en tiempo real**: los días resumidos salen de `MetricSummary` y los que todavía no tienen marcador (`MetricSummaryDay`), el día en curso incluido, se agregan en vivo del crudo con la misma regla del resumen nocturno (`withSummarySource` de `db/repositories/metric-aggregate.sql.ts`; ventanas de `createOpenWindowsResolver` del módulo `metrics`). Siempre es un número (una publicación sin visitas vale 0); el contrato conserva `null` por compatibilidad pero la API ya no lo emite.

## Revalidación (L08, solo el encolado)

Cada cambio de una publicación que está o estuvo `published`/`paused`/`closed` encola, **en la misma transacción**, un
job `revalidate` con payload solo de IDs: `{ propertyId, listingId?, event }` y una `idempotencyKey` **con un UUID por cambio**
(no `updatedAt` ni el reloj: una edición de solo traducciones no mueve `updatedAt` y el outbox la descartaría). Los
borradores no revalidan. Eventos: `listing.published`, `listing.reactivated`, `listing.paused`, `listing.closed`,
`listing.updated` y `property.updated` (lo encola el módulo `property` por cada publicación `published`/`paused`) y `media.changed` (M3-04,
sin `listingId`). El helper `enqueueRevalidation` es el único punto de encolado. El handler
(`worker/handlers/revalidate.handler.ts`) arma los tags `tenant:<id>:listings|sitemap|locations` y `listing:<id>`,
llama al sitio por `SiteRevalidator` (`integrations/revalidate`, real y falsa), consolida los jobs repetidos del mismo
inmueble, reintenta con el backoff del outbox y, al agotar los intentos, encola un `admin_alert`
(`revalidation.failed`, solo `propertyId`).

## Límites

Escrituras por inmobiliaria y por usuario (`INVENTORY_WRITE_RATE_LIMIT_*`, ver `.env.example`) → 429 con
`Retry-After`.
