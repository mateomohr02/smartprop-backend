# Módulo `metrics` (ingesta, M6-02)

Ingesta de eventos de métricas del sitio (L05, D3). Rutas **públicas** que llama el _servidor_ de cada sitio (Next, firma HMAC). Cadena de L01 del registro: rate limit por IP → firma HMAC → rate limit por tenant → `validateTenant` → transacción de tenant. El `tenantId` sale **solo** de la firma.

El resumen nocturno (L06), las búsquedas agregadas y la demanda insatisfecha, RT-12, el gating por plan y los endpoints del panel son **M6-03** y no están acá.

| Ruta (`/api/v1/public/…`) | Cuerpo                                                  | Respuesta                                                           |
| ------------------------- | ------------------------------------------------------- | ------------------------------------------------------------------- |
| `POST /events`            | `IngestRequest` (`events` ≤ 20 + `context`) de `shared` | **204** siempre que el pedido esté bien armado (aunque se descarte) |
| `POST /searches`          | `PublicSearchEvent` de `shared`                         | **204**                                                             |

422 solo si el **pedido del sitio** está mal armado a nivel protocolo (falta o es inválida la IP del visitante, o falta el user-agent en `/searches`): no hay evento que contar. Un cuerpo inválido **sí** se cuenta (`invalid_payload`) y responde 204: un bot no aprende qué filtro lo frenó.

## Protocolo de firma (extensión retrocompatible)

La IP y el user-agent del visitante viajan en headers **dentro de la firma** (`validateSiteSignature.protocol.ts`):

- `x-sp-client-ip`: IP del visitante (v4 o v6). **Obligatoria** en las dos rutas.
- `x-sp-user-agent`: user-agent del visitante. **Obligatorio solo en `/searches`** (el beacon lo lleva en `context.userAgent`, dentro del cuerpo firmado).
- Si el request lleva alguno de los dos, la cadena firmada suma dos líneas al final: `…\n<SHA256(cuerpo)>\n<IP>\n<USER_AGENT>` (vacía la que falte). Sin ninguno, la cadena es la de siempre (el resto de las rutas no cambia). Agregar, quitar o cambiar uno de los dos invalida la firma (401).

## Capas anti-bots (orden de L05; cada rechazo suma 1 a `MetricRejection`)

| Orden | Capa de D3                                 | `reason`                | Dónde                                                    |
| ----- | ------------------------------------------ | ----------------------- | -------------------------------------------------------- |
| 1     | Zod                                        | `invalid_payload`       | sobre del lote y, uno por uno, cada evento               |
| 2     | 3 · user-agent (`isbot`)                   | `bot_user_agent`        | todo el lote comparte user-agent                         |
| 3     | 6 · referrer de spam                       | `spam_referrer`         | `metrics.spam-referrers.ts` (dato, se amplía)            |
| 4     | 4 · frecuencia (> N eventos aceptados/min) | `visitor_rate_exceeded` | `METRICS_VISITOR_MAX_EVENTS_PER_MINUTE` (60, a calibrar) |
| 5     | dedup (visitante + tipo + entidad, ~10 s)  | `duplicate`             | `METRICS_DUPLICATE_WINDOW_MS`                            |

Las capas 1, 2 y 5 de D3 (JS, visibilidad, preview/draft) son del navegador y del servidor del sitio. Clasificación de canal/plataforma/campaña (`classifyTraffic` de `shared`) **solo** en el evento de entrada, el que trae `signals` (una entrada directa manda `signals: {}`); los demás eventos guardan `channel/platform/campaign` nulos.

## Privacidad

- **La IP y el user-agent no se guardan, no se loguean y no van al outbox**: viven en variables locales de la llamada y se usan para `isbot`, el dispositivo y el hash. Ninguna tabla tiene columna de IP, user-agent, URL ni referrer. Hay una prueba que ingesta con una IP conocida y busca ese texto en **todas** las tablas y en el log.
- `visitorDayHash = sha256(IP + UA + tenantId + sal diaria)` (separados por NUL). La sal es `HMAC(METRICS_VISITOR_SALT_SECRET, día UTC)`: la misma en todas las réplicas. Los únicos son **por día**. Límite conocido: quien tenga el secreto puede recalcular la sal de un día pasado (D3 dice que "se descarta a las 24 h"); `DailySaltProvider` permite pasar a una tabla de sales con borrado a las 24 h sin tocar el resto.

## Datos

- `MetricEvent` (migración 020): crudo, **append-only** (`app` solo SELECT/INSERT), **particionada por día UTC** (`day`). La PK es `(day, id)`. RLS `ENABLE` + `FORCE` en el padre **y en cada partición**.
- `MetricRejection` (021): una fila por tenant, día UTC y motivo (`UPSERT` suma). `layer` atada al motivo por CHECK.
- `SearchEvent` (021): crudo de búsquedas (filtros como slug; resolverlos a ids y armar rangos es M6-03).

## Particiones (job `metrics-partitions`)

El rol `app` **no puede crear tablas** (D18). El cron `metrics-partitions` del worker asegura las particiones de ayer a hoy + 7 con una conexión propia con DDL (`PARTITION_ADMIN_DATABASE_URL`; hoy, la URL del rol dueño) que solo usa ese job. Sin esa variable el cron no se programa (el worker lo avisa) y la migración 020 deja creadas las de ayer a +7 días. **Una fila sin partición para su día hace fallar el pedido (5xx, visible en `ErrorLog`) y no deja nada a medias.** El job **no borra** particiones: el borrado del crudo (30 días) depende de que exista el resumen (L06, MET-07) y es de M6-03.
