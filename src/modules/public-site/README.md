# Módulo `public-site`

Rutas **públicas de lectura** que llama el _servidor_ de cada sitio (Next, con firma HMAC) para renderizar: configuración publicada, listado, mapa, detalle, ubicaciones y sitemap (M4-02). Superficie `public` del registro de rutas: rate limit por IP → firma HMAC → rate limit por tenant → `validateTenant` (503) → transacción de tenant (`SET LOCAL app.tenant_id`). El `tenantId` sale **solo** de la firma verificada; ningún handler lo lee de la query, la URL ni los headers.

| Ruta (`/api/v1/public/…`)     | Respuesta                                                                     | Tag (`X-Cache-Tags`)                                 |
| ----------------------------- | ----------------------------------------------------------------------------- | ---------------------------------------------------- |
| `GET /site`                   | `PublicSiteDto` (config **publicada**, secciones visibles, idiomas efectivos) | `tenant:<id>:site`                                   |
| `GET /listings`               | `PublicListingsPageDto` (filtros y paginación de `PublicListingsQuerySchema`) | `tenant:<id>:listings`                               |
| `GET /listings/map`           | `PublicMapDto` (hasta 500 puntos; `truncated`)                                | `tenant:<id>:listings`                               |
| `GET /listings/:locale/:slug` | 200 `PublicListingDetailDto` · 404 `NOT_FOUND` · 410 `LISTING_GONE`           | 200: `listing:<id>`; 404/410: `tenant:<id>:listings` |
| `GET /locations`              | `PublicLocationsDto` (solo con publicaciones activas y traducción pública)    | `tenant:<id>:locations`                              |
| `GET /sitemap`                | `SitemapDto` (solo `published` con traducción pública, con `alternates`)      | `tenant:<id>:sitemap`                                |

## Reglas de privacidad (todas con prueba)

- **404 indistinguible**: publicación inexistente, de otro tenant, `paused`, `draft`, sin traducción pública en ese idioma, idioma no habilitado, o parámetros mal formados → mismo cuerpo. **410** solo si la publicación está `closed` **y** su traducción era pública en ese idioma; el cuerpo no dice el motivo.
- **Solo traducciones públicas** (`isTranslationPublic` de `@smartprop/shared`): el idioma principal no pasa por aprobación; cualquier otro, solo `approved`. Sin la feature `i18n` solo existe el idioma principal.
- **Ubicación aproximada** (`showExactLocation = false`): el DTO nunca lleva dirección ni el punto real. El centro del círculo de 300 m es el **centro de la celda** (cuadrado de 270 m) de una grilla con fase secreta propia de cada tenant (`HMAC(PUBLIC_LOCATION_SECRET, tenantId)`): el centro es función de la celda y no del punto, así que los inmuebles de una misma celda (unidades de un edificio, una cuadra) comparten el centro exacto, promediar publicaciones o pedidos no converge, e intersecar los círculos de inmuebles vecinos no revela más que la celda (el punto real queda a menos de ~191 m del centro). Un desplazamiento por inmueble (real + vector) sí lo permitiría, por eso no se usa.
- **`PUBLIC_LOCATION_SECRET`**: secreto propio (≥ 32 bytes, distinto de los demás secretos, obligatorio en producción; fuera de producción, si falta, es efímero por proceso). **Rotarlo solo ante un compromiso**: mueve el círculo de todos los inmuebles y hay que revalidar el sitio.
- **`updatedAt` del detalle**: es el máximo entre publicación, inmueble, textos y medios; `Property.updatedAt` se mueve también con campos no públicos (p. ej. la dirección o el pin), así que un observador puede saber _cuándo_ cambió algo, no _qué_. No hay marca por columna; se deja así (deuda registrada).
- **Rate limit** (falla cerrado): presupuesto liviano para `/site`, el detalle y `/locations` (`PUBLIC_RATE_LIMIT_*`; por tenant 1.200/min) y presupuesto **aparte y más estricto** para `/listings`, `/listings/map` y `/sitemap` (`PUBLIC_HEAVY_RATE_LIMIT_*`; por tenant 300/min). Cada presupuesto es por IP (antes de la firma) y por tenant (después). `activeLocalities` se consulta una vez por request.
- **Precio oculto** (`priceVisible = false`): el monto y la moneda **no salen de la base** (la consulta devuelve `NULL`) y la publicación no participa de ningún filtro por moneda/precio ni del orden por precio (evita deducir el monto por bisección). Las expensas sí se muestran.
- Sin agente, sin ids internos (`tenantId`, `propertyId`, ids de medios), sin datos de leads. Cada DTO se valida con su schema de `@smartprop/shared` al salir (lista blanca).
- **Slug de localidad único por tenant** (`locality-slugs.ts`): si dos localidades activas comparten slug de catálogo se les agrega la provincia (y el departamento) para el slug público.
- **Precio de la URL**: la URL del visitante lleva unidades enteras; la API recibe unidad mínima (`toPublicListingsQuery` ×100). Nunca `float`.

## Piezas

- `public-site.routes.ts`: `defineRoute` de las seis rutas (rate limit obligatorio) y el header `X-Cache-Tags`.
- `public-site.service.ts`: reglas (404/410, idiomas, features, slugs de localidad); una respuesta que no cumple el contrato es un 500 genérico, nunca un 422 con datos.
- `public-site.mapper.ts`, `location-privacy.ts`, `locality-slugs.ts`: proyección a DTO, desplazamiento y slugs.
- `src/db/repositories/public-listing.repository.ts` y `tenant-site.repository.ts`: el SQL y el acceso a `TenantSite` (guard del ORM + transacción del contexto + `tenantId` explícito).
- Features del tenant: `SiteFeatureSource` (`public-site.config.ts`). **Hasta M8 (`Subscription`/`TenantFeature`) falla cerrado**: ninguna feature (solo idioma principal). Las pruebas inyectan su propia fuente.

## Datos de desarrollo

La configuración del sitio se carga con `pnpm --filter @smartprop/api run db:seed:site -- --tenant <slug> [--domain <host>] [--config archivo.json]` (rol `migrator`, idempotente, valida con `TenantSiteSchema`; **se niega con `NODE_ENV=production`** salvo `--allow-production`). El editor con borrador y versiones llega en M9.
