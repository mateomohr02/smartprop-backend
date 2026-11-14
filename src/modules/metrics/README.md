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

- `x-sp-client-ip`: IP del visitante (v4 o v6). **Obligatoria** en las dos rutas. Es el mismo header y el mismo manejo que el formulario de leads (M5-02): la firma la valida (una IP inválida es 401) y deja el valor en `res.locals.site.clientIp`; ausente es 422.
- `x-sp-user-agent`: user-agent del visitante. **Obligatorio solo en `/searches`** (el beacon lo lleva en `context.userAgent`, dentro del cuerpo firmado).
- Cada uno entra en la cadena firmada SOLO si el request lo lleva, como una línea final: `client-ip:<ip>` y, después, `user-agent:<ua>`. Sin ninguno, la cadena es la de siempre (el resto de las rutas no cambia). Agregar, quitar o cambiar uno de los dos invalida la firma (401).

**No confundir con `client-ip.ts`.** `shared/http/client-ip.ts` resuelve la IP firmada `X-SP-Client-Ip/Ts/Sig` que manda el servidor de **SmartProp** (`apps/smartprop`: login y panel) para el rate limit; solo se usa en las superficies `auth`, `panel` y `admin`. `x-sp-client-ip` es **otro** mecanismo: lo manda el servidor del **sitio** de cada inmobiliaria, va dentro de la firma HMAC del sitio y solo lo lee la ingesta (la superficie `public` sigue limitando por `req.ip`). Los nombres se parecen a propósito del humano, no del código: no se comparten claves ni resolvers.

**Criterio de aceptación para `apps/site` (M6-04):** la IP y el user-agent firmados deben salir **del request real del visitante** al servidor del sitio (encabezados de Vercel, `x-forwarded-for` resuelto con el número exacto de saltos, y su `user-agent`), **nunca del body ni de un dato que mande el navegador por el beacon**. Un beacon que declare su propia IP o user-agent en el body permitiría falsear el hash, esquivar `isbot` y la frecuencia. La API solo puede verificar que la firma cubre el valor, no que sea el del visitante: esa garantía es del sitio.

## Capas anti-bots (orden de L05; cada rechazo suma 1 a `MetricRejection`)

| Orden | Capa de D3                                 | `reason`                | Dónde                                                    |
| ----- | ------------------------------------------ | ----------------------- | -------------------------------------------------------- |
| 1     | Zod                                        | `invalid_payload`       | sobre del lote y, uno por uno, cada evento               |
| 2     | 3 · user-agent (`isbot`)                   | `bot_user_agent`        | todo el lote comparte user-agent                         |
| 3     | 6 · referrer de spam                       | `spam_referrer`         | `metrics.spam-referrers.ts` (dato, se amplía)            |
| 4     | 4 · frecuencia (> N eventos aceptados/min) | `visitor_rate_exceeded` | `METRICS_VISITOR_MAX_EVENTS_PER_MINUTE` (60, a calibrar) |
| 5     | dedup (visitante + tipo + entidad, ~10 s)  | `duplicate`             | `METRICS_DUPLICATE_WINDOW_MS`                            |

Las capas 1, 2 y 5 de D3 (JS, visibilidad, preview/draft) son del navegador y del servidor del sitio. Clasificación de canal/plataforma/campaña (`classifyTraffic` de `shared`) **solo** en el evento de entrada, el que trae `signals` (una entrada directa manda `signals: {}`); los demás eventos guardan `channel/platform/campaign` nulos.

**Límite conocido del anti-repetición.** `NonceCache` (en `validateSiteSignature`) vive **en memoria de cada réplica**: un request firmado capturado se puede repetir una vez por réplica dentro de la ventana de tolerancia (60 s). Para la ingesta el efecto es acotado (el mismo lote cuenta de nuevo como máximo una vez por réplica, y la deduplicación de ~10 s y el tope por minuto del visitante lo frenan), pero no es cero. Si hiciera falta, el nonce pasaría a una tabla o a la base.

## Privacidad

- **La IP y el user-agent no se guardan, no se loguean y no van al outbox**: viven en variables locales de la llamada y se usan para `isbot`, el dispositivo y el hash. Ninguna tabla tiene columna de IP, user-agent, URL ni referrer. Hay una prueba que ingesta con una IP conocida y busca ese texto en **todas** las tablas y en el log.
- `visitorDayHash = sha256(IP + UA + tenantId + sal diaria)` (separados por NUL). Los únicos son **por día** (D3). El hash es un **seudónimo**, no un dato anónimo: mientras existe la sal (hoy y ayer) el espacio de IPs es recorrible.
- **Sal diaria (`DailySalt`, migración 021).** Una sal **aleatoria de 32 bytes** por día UTC, en una tabla **global** (sin `tenantId`, sin RLS, sin datos personales; excepción justificada del catálogo de aislamiento, junto a `LoginRateLimit`). Se crea con `INSERT … ON CONFLICT DO NOTHING` y se lee con caché en memoria (`DbDailySaltProvider`): todas las réplicas usan la misma. Se escribe **fuera de la transacción del request** y con la conexión aparte del rate limit (si el pedido termina en rollback, la sal no desaparece; y no compite con el pool de los tenants). Al estrenar un día nuevo la propia ingesta borra las de **más de 48 h** (quedan hoy y ayer; mejor esfuerzo, se reintenta al día siguiente). **La sal de un día borrado no es recuperable**: el hash de ese día ya no se puede reconstruir desde una IP. No hay secreto de entorno.

## Texto libre del navegador

- `campaign` (de `utm_campaign`): solo `[A-Za-z0-9_.~ -]{1,100}`, con **CHECK en la base**. En la API, `sanitizeSignals` **ignora** cualquier `utm_*` que no cumpla esa regex (el evento no se descarta: una campaña con acento es tráfico legítimo, queda sin campaña). Slugs de las búsquedas: `^[a-z0-9-]+$` (CHECK en la base y `invalid_payload` en la API).
- **PEDIDO para contracts (`packages/shared`):** llevar esas mismas reglas a `UtmParamsSchema` (hoy solo descarta caracteres de control) y a los slugs de `PublicSearchEventSchema`. Mientras tanto la API y la base las imponen por su cuenta.
- **Obligación de M6-03:** `campaign` (y cualquier texto que venga del visitante) se renderiza **siempre con escape** en el panel, y la consulta por campaña **topea la cardinalidad** (las campañas menos frecuentes se agrupan en "otros"): un atacante con la clave del sitio, o un link con UTM inventado, no debe poder llenar el panel de filas.

## Datos

- `MetricEvent` (migración 020): crudo, **append-only** (`app` solo SELECT/INSERT), **particionada por día UTC** (`day`). La PK es `(day, id)`. RLS `ENABLE` + `FORCE` en el padre **y en cada partición**.
- `MetricRejection` (021): una fila por tenant, día UTC y motivo (`UPSERT` suma). `layer` atada al motivo por CHECK.
- `SearchEvent` (021): crudo de búsquedas (filtros como slug; resolverlos a ids y armar rangos es M6-03).
- `DailySalt` (021): ver Privacidad.

## Particiones: se crean en el despliegue, no en el worker

El rol `app` **no puede crear tablas** (D18) y, por decisión del humano, **el worker y la API no llevan ninguna credencial privilegiada**. Por eso:

- **`pnpm db:ensure-partitions`** (`src/db/ensure-partitions.ts`) asegura las particiones de ayer a **hoy + 365 días** con el rol de migraciones (`MIGRATOR_DATABASE_URL`). **Idempotente.** Se corre **en cada despliegue, junto con las migraciones**: `pnpm db:deploy` hace `db:migrate` y después `db:ensure-partitions`. Crea en lotes de 31 días (una transacción por lote) con `SET LOCAL lock_timeout = '2s'` y `SET LOCAL statement_timeout = '10s'`, y **reintenta** cada lote (3 intentos, espera creciente): si no consigue el candado no frena los INSERT de la ingesta ni deja el despliegue colgado, falla con un error claro.
- La migración 020 crea de ayer a +7 días (la creación inicial).
- **Worker (solo lectura):** al arrancar y una vez por día (cron `metrics-horizon`) mide con el rol `app` cuántos días por delante tienen partición. Si quedan **< 60** registra una alerta en `ErrorLog` (tipo fijo `MetricPartitionHorizonLow`, sin datos personales; los días van al log). Si quedan **< 3** la alerta es `MetricPartitionHorizonCritical` y **en producción el worker no arranca**. Intervalo: `WORKER_METRICS_HORIZON_CHECK_INTERVAL_MS`.
- **Una fila sin partición para su día hace fallar el pedido (5xx, visible en `ErrorLog`) y no deja nada a medias.** No se borran particiones: el borrado del crudo (30 días) depende de que exista el resumen (L06, MET-07) y es de M6-03.
