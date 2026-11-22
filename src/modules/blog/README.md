# Módulo `blog` (notas)

Notas del blog (`Post`, `PostTranslation`, `PostListing`; E03, D1.4, D5, D17), su API del panel, su API pública y las
métricas por nota. Todo corre en la transacción del request, ya bajo `app.tenant_id`; una nota de otro tenant responde
**404** (nunca 403). Contratos en `packages/shared/src/blog`; migraciones **024** (tablas, RLS, triggers) y **025**
(`post_interaction` en `MetricEvent` y `MetricSummary`).

## Panel (superficie `panel`, todos los roles de D10; feature `blog` obligatoria: 403 `FEATURE_NOT_AVAILABLE`)

| Endpoint                     | Notas                                                                                                                                                                                                       |
| ---------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /posts`                 | Paginado (tope 100, página ≤ 1000). Filtros `status`, `locale`, `q` (título sin acentos); orden `createdAt`/`updatedAt`/`publishedAt`.                                                                      |
| `POST /posts`                | Nace `draft`; autor = sesión. Exige la traducción `es`. El slug lo genera la API.                                                                                                                           |
| `GET /posts/:id`             | Todas las traducciones con su documento y las publicaciones mencionadas.                                                                                                                                    |
| `PUT /posts/:id`             | `translations` hace upsert por idioma; `coverCloudinaryId` y `listingIds` reemplazan si viajan. Se edita en cualquier estado.                                                                               |
| `POST /posts/:id/transition` | `{ to }`: `draft→published\|archived`, `published→archived`, `archived→draft` (`checkPostTransition`).                                                                                                      |
| `POST /posts/media/sign`     | Firma de subida directa a Cloudinary, solo imágenes, carpeta `smartprop/<tenantId>/blog` (de la sesión).                                                                                                    |
| `GET /metrics/posts`         | Vistas, interacciones y compartidos por nota, en tiempo real (días resumidos + el día en curso en vivo del crudo, `withSummarySource`; MET-06). Sin feature de plan (el blog está en todos los planes, D5). |

## Público (superficie `public`, firma HMAC del sitio)

`GET /public/posts?locale=&page=&pageSize=` (tope 24) y `GET /public/posts/:locale/:slug`. Solo notas `published` con
traducción pública (idioma principal, u otro `approved`) en un idioma habilitado y con la feature `blog`. Borrador,
archivada, sin traducción, idioma no habilitado, otro tenant o inexistente: **404 idéntico**. Sin autor, sin `tenantId`
y sin estado. `X-Cache-Tags`: lista → `tenant:<id>:posts`; detalle → ese tag, `post:<id>` y `tenant:<id>:listings`.
Las notas también salen en `GET /public/sitemap` (`posts`, solo con la feature `blog`).

## Reglas

- **Sanitización server-side** (SEC-06, D17): el cuerpo se valida dos veces con `parseTiptapDocument` (`validateBody` con el
  schema de shared y `validatePostBody` con el tenant de la **sesión**: las imágenes solo de su carpeta del blog). Se guarda
  **solo la salida normalizada** (`jsonb`); la entrada cruda nunca llega al servicio. Contenido hostil → 422 con la ruta del
  problema (`translations.0.contentJson...`) y sin repetir el valor. El parser global de Express corta a 100 KB (413).
- **Slugs**: del título, únicos por tenant + idioma (`-2`, `-3`...), serializados con lock de transacción. Una nota que ya se
  publicó alguna vez (aunque se archive) **conserva** el slug (trigger en la base).
- **Publicar** corre `validatePostPublishable` (422 `PUBLISH_VALIDATION_FAILED` con `errors` por campo y sin tocar nada). Una nota
  publicada tiene que seguir siendo publicable tras editarla. El primer `publishedAt` se conserva (trigger).
- **Menciones** (`listingIds`, hasta 10): publicaciones del tenant (404 si no); toda tarjeta `listingCard` del cuerpo tiene que
  estar entre las mencionadas (422). El sitio dibuja solo las que siguen `published` con traducción pública.
- **Revalidación (L08)**: se encola un job `revalidate` `{ postId, event }` (solo ids) en la misma transacción al publicar, archivar
  una nota publicada y editar una publicada. Un borrador no es público: no encola. Los tags salen de `postRevalidateTags`.
- `updatedAt` se fija con el `Clock` inyectado (`PostRepository.touchPost`): Sequelize trata `updatedAt` como solo lectura.
- **Auditoría** sin contenido: `post.create`, `post.update` (nombres de campos) y `post.transition`.
- **`status` de una traducción en `PUT`**: si el cliente no lo manda se conserva el actual (una `approved` sigue aprobada); una traducción
  nueva sin `status` nace `draft`.
- **Detalle público**: las `listingCard` cuyo id no está entre las tarjetas visibles se quitan del documento que sale al visitante.
- **`GET /metrics/posts`**: `totals` hace JOIN con `Post` del tenant (no suma eventos de ids inventados).

## Deuda registrada

- **Barrido de huérfanos** de `smartprop/<tenantId>/blog/` en Cloudinary: una imagen subida con la firma que nunca llega a una nota
  (portada o cuerpo), o que se quita de ella, queda en el proveedor. Falta un job por tenant como `sweep-media-orphans` (hoy solo cubre
  `properties/`).
- **Verificación de existencia de la portada**: al guardar solo se valida la carpeta del tenant, no que el archivo exista ni su formato
  o tamaño reales en Cloudinary (como sí hace `POST /properties/:id/media`).
