# Seed de ubicaciones y catálogos

Carga los catálogos globales (D9 y su ampliación del 2026-11-12, D16) desde un **snapshot versionado** del repo. No llama a ningún servicio externo: las APIs públicas de Georef e IBGE se consultan una sola vez, con un script aparte, para generar el snapshot.

## Qué carga

| Tabla                                 | Origen                                | Clave de UPSERT                 |
| ------------------------------------- | ------------------------------------- | ------------------------------- |
| `Country` (AR, BR)                    | snapshot                              | `code`                          |
| `Province` (estado/UF en Brasil)      | snapshot                              | `externalSource` + `externalId` |
| `Department` (microrregión en Brasil) | snapshot                              | `externalSource` + `externalId` |
| `Locality` (município en Brasil)      | snapshot                              | `externalSource` + `externalId` |
| `PropertyType`, `Amenity`, `RoomType` | `data/catalog-defaults.ts` (editable) | `slug`                          |

No crea **barrios**: los proponen las inmobiliarias y los aprueba el superadmin.

Provincias del seed: Entre Ríos, Santa Fe, Córdoba y Misiones (Georef). Estados: Santa Catarina, Rio Grande do Sul y Paraná (IBGE).

## Correr el seed

```bash
pnpm --filter @smartprop/api run db:seed:geo
```

- Usa `MIGRATOR_DATABASE_URL` (rol `migrator`), nunca la URL de la aplicación. Las tablas de catálogo solo admiten escritura del superadmin por RLS; el rol `app` las lee y el seed se niega a correr con él.
- **Idempotente**: re-ejecutarlo no duplica filas, no cambia `id` ni `slug` y no toca barrios, alias ni aprobaciones (no hay ningún `DELETE`). Si la fuente corrige un nombre, lo actualiza.
- Una transacción por provincia (con sus departamentos y localidades, en lotes de 1000) y otra por catálogo: una falla no deja una provincia a medias.
- Se ejecuta con `tsx` desde el repo (el snapshot vive en `src/`; el build de `dist` no lo copia).
- Desde las pruebas: `seedGeo(pg)` de `apps/api/test-utils/seed-geo.ts` (recibe el Postgres de `startPostgres()` o la URI del `migrator`).

### Slugs

`slug` = nombre sin tildes (`ñ`, `ç`, `ã`…), en minúsculas, con guiones. Es único **dentro del padre** (restricción de la base). Si una localidad nueva repite el slug de otra del mismo departamento (Georef devuelve homónimas, por ejemplo la localidad y la _entidad_ "Concordia"), recibe `slug-<externalId>`. Un slug ya asignado **no cambia** al re-ejecutar (es parte de las URLs); solo cambia si la fuente reubica la unidad en otro padre.

## El snapshot

- Archivo: `data/geo-snapshot.v1.json` (JSON, ~230 KB). Estructura: `version`, `generatedAt`, `sources`, `counts`, `sha256` (del contenido de `countries`) y `countries → provinces → departments → localities`. Sin datos personales.
- El seed valida el snapshot antes de sembrar: versión, forma, hash, conteos declarados, fuente de cada país (`SEED_SOURCE_BY_COUNTRY`) y `externalId` únicos. Un snapshot alterado o truncado no se siembra.
- Los nombres son los oficiales de la fuente, en NFC y sin traducir. De las localidades de Georef se guarda también `category` (informativa: `Localidad simple`, `Componente de localidad compuesta`, `Entidad`); la tabla no la guarda.

### Regenerarlo

Lo hace `scripts/snapshots/build-geo-snapshot.mjs` (Node puro, sin dependencias). **No se usa en tests ni en CI**: los tests leen el snapshot y los fakes de `infra/fakes`.

```bash
node scripts/snapshots/build-geo-snapshot.mjs                 # AR + BR -> apps/api/src/db/seeds/data/geo-snapshot.v1.json
node scripts/snapshots/build-geo-snapshot.mjs --countries AR  # solo Argentina
```

Consulta Georef (`https://apis.datos.gob.ar/georef/api`) y la API de Localidades del IBGE (`https://servicodados.ibge.gov.br/api/v1/localidades`), verifica que cada unidad pedida sea la esperada (id y nombre), que cada localidad apunte a un departamento existente y que no haya ids repetidos, y **falla sin escribir el archivo** si una API no responde o cambia de forma: nunca completa con datos propios. Después de regenerar, correr `pnpm --filter @smartprop/api run test` y `test:integration`, y revisar el diff.

> La API del IBGE no es accesible desde todas las redes (el host puede no responder desde algunos países). Si falla, generar el snapshot desde una red con acceso.

### Ampliar a otra provincia o estado

1. Agregarla a `TARGETS` en `scripts/snapshots/build-geo-snapshot.mjs` (id oficial de la fuente y nombre esperado). Georef: `GET /provincias`; IBGE: `GET /estados`.
2. Regenerar el snapshot (sin versión nueva mientras el formato no cambie; un cambio de formato sube `GEO_SNAPSHOT_VERSION` en `geo-snapshot.ts` y el nombre del archivo a `v2`).
3. Actualizar los conteos esperados en `src/db/seeds/geo-snapshot.test.ts`.
4. Correr el seed: las provincias nuevas se insertan y las existentes no cambian.

Quitar una provincia del snapshot **no** la borra de la base (puede tener inmuebles asociados).

## Integración detrás de una interfaz

`src/integrations/geo` define `GeoSource` (provincias/estados, departamentos/microrregiones, localidades/municipios en un formato neutro) con `GeorefSource`, `IbgeSource` y `FakeGeoSource` (en memoria). Las implementaciones reales se prueban contra el servidor de fakes de `infra/fakes` (rutas `/georef/api/*` y `/ibge/api/v1/localidades/*`), con reintento acotado ante 5xx, 429 y timeouts. El seed no las usa en runtime; quedan para ampliar el snapshot desde código si hiciera falta.

## Planes (M8-02, D5 y D24)

`pnpm --filter @smartprop/api run db:seed:plans` (rol `migrator`, `MIGRATOR_DATABASE_URL`) carga los 4 planes (`base`, `premium`, `pro`, `full`) con las features de D5 (`PLAN_FEATURES` de `packages/shared`) y los deja **no vendibles** (`isSellable = false`): el alumno carga el precio real y marca vendibles Base y Premium (D5) antes de activar clientes. Con `NODE_ENV=production` el seed se niega salvo `--allow-production`. **Los precios sembrados son de PRUEBA, claramente falsos** (múltiplos de 1111: `TEST_PLAN_PRICES`): los reales los carga el alumno en la tabla `Plan` antes de activar clientes (D14 sigue abierto). El seed es idempotente y **nunca pisa un precio ya cargado**; si D5 cambia las features de un plan las actualiza, pero los `featuresSnapshot` de las suscripciones existentes no cambian (solo un cambio de plan los regraba).
