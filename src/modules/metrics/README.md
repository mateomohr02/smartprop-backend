# Módulo `metrics` (ingesta M6-02, resumen y panel M6-03)

Ingesta de eventos de métricas del sitio (L05, D3). Rutas **públicas** que llama el _servidor_ de cada sitio (Next, firma HMAC). Cadena de L01 del registro: rate limit por IP → firma HMAC → rate limit por tenant → `validateTenant` → transacción de tenant. El `tenantId` sale **solo** de la firma.

El resumen nocturno (L06), las búsquedas en rangos y la demanda insatisfecha, RT-12, el gating por plan y los endpoints del panel son **M6-03** y están al final de este documento.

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

**Atomicidad de la frecuencia (BUG-M6-06-1).** El chequeo de la capa 4 y el registro de los eventos del visitante corren bajo `pg_advisory_xact_lock` por tenant + hash diario (`lockVisitor`), tomado en la transacción del request y liberado al confirmarla: lotes concurrentes del mismo visitante se serializan y el segundo lee lo que el primero ya confirmó (el tope de 60/min vale también en paralelo). Otros visitantes y tenants no se bloquean; no usa un pool aparte. Semántica igual: 204 siempre y rechazos a `MetricRejection`.

Las capas 1, 2 y 5 de D3 (JS, visibilidad, preview/draft) son del navegador y del servidor del sitio. Clasificación de canal/plataforma/campaña (`classifyTraffic` de `shared`) **solo** en el evento de entrada, el que trae `signals` (una entrada directa manda `signals: {}`); los demás eventos guardan `channel/platform/campaign` nulos.

**Límite conocido del anti-repetición.** `NonceCache` (en `validateSiteSignature`) vive **en memoria de cada réplica**: un request firmado capturado se puede repetir una vez por réplica dentro de la ventana de tolerancia (60 s). Para la ingesta el efecto es acotado (el mismo lote cuenta de nuevo como máximo una vez por réplica, y la deduplicación de ~10 s y el tope por minuto del visitante lo frenan), pero no es cero. Si hiciera falta, el nonce pasaría a una tabla o a la base.

## Privacidad

- **La IP y el user-agent no se guardan, no se loguean y no van al outbox**: viven en variables locales de la llamada y se usan para `isbot`, el dispositivo y el hash. Ninguna tabla tiene columna de IP, user-agent, URL ni referrer. Hay una prueba que ingesta con una IP conocida y busca ese texto en **todas** las tablas y en el log.
- `visitorDayHash = sha256(IP + UA + tenantId + sal diaria)` (separados por NUL). Los únicos son **por día** (D3). El hash es un **seudónimo**, no un dato anónimo: mientras existe la sal (hoy) el espacio de IPs es recorrible.
- **Sal diaria (`DailySalt`, migración 021).** Una sal **aleatoria de 32 bytes** por día UTC, en una tabla **global** (sin `tenantId`, sin RLS, sin datos personales; excepción justificada del catálogo de aislamiento, junto a `LoginRateLimit`). Se crea con `INSERT … ON CONFLICT DO NOTHING` y se lee con caché en memoria (`DbDailySaltProvider`): todas las réplicas usan la misma. Se escribe **fuera de la transacción del request** y con la conexión aparte del rate limit (si el pedido termina en rollback, la sal no desaparece; y no compite con el pool de los tenants). Al estrenar un día nuevo la propia ingesta descarta las anteriores y el cron `metrics-summary` lo repite (D3: la sal se descarta a las 24 h; queda **solo la de hoy**). El corte lo acota `now()` de la base (`LEAST(hoy según el reloj, hoy según la base)`): el reloj de una réplica no puede adelantar el borrado de la sal vigente. `getOrCreate` **rechaza** (lanza) los días anteriores al `now()` de la base: ni crea ni devuelve la sal de un día vencido; solo `NODE_ENV=test` lo permite (relojes falsos). **La sal de un día borrado no es recuperable**: el hash de ese día ya no se puede reconstruir desde una IP. No hay secreto de entorno.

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
- **Una fila sin partición para su día hace fallar el pedido (5xx, visible en `ErrorLog`) y no deja nada a medias.** No se borran particiones (hacerlo exige DDL): la retención del crudo de 30 días la hace M6-03 con `DELETE` por tenant (ver abajo).

## Resumen nocturno y retención (M6-03, L06)

**Cron `metrics-summary`** (`worker/jobs/summarize-metrics.ts`, intervalo `WORKER_METRICS_SUMMARY_INTERVAL_MS`, 15 min; protegido por advisory lock como los demás). Es **idempotente**: en cada pasada resume solo los días **vencidos** (pasaron las 03:00 de la zona horaria del tenant) que todavía no tienen marcador, así que correrlo varias veces, o con el cron caído varios días, da el mismo resultado (los atrasados se alcanzan en orden, hasta 45 días por tenant y pasada).

- **Aislamiento (D20).** `system` solo **lista** los tenants (`Tenant.id`, `timezone`, `status`; se omiten los `purged`). Cada tenant se trabaja en **su** transacción con `SET LOCAL app.tenant_id` y RLS: una para el resumen y otra para la retención. Un tenant que falla no frena a los demás: se registra `MetricSummaryFailed` en `ErrorLog` (tipo fijo, solo el id del tenant), su crudo **no** se borra y se reintenta en la próxima pasada. La retención solo corre si el resumen del tenant salió bien (L06: "todo OK" antes de borrar).
- **Qué agrega.** `MetricSummary` (por día y todas las dimensiones de D3, `UPSERT` idempotente con clave `NULLS NOT DISTINCT`; migración 023, requiere Postgres 15 o superior), `SearchSummary` (combinación en rangos; ver abajo) y el marcador `MetricSummaryDay` (la ventana UTC `[windowStart, windowEnd)` que cubrió y la zona con que se cortó). La atribución (canal, plataforma, campaña) **no** se vuelve a clasificar: la ingesta ya la dejó en el evento de entrada con `classifyTraffic`; `entries` = `page_view` con atribución. Un día ya marcado no se recalcula solo; `recomputeDay` lo recalcula (mismo resultado, MET-06) mientras el crudo exista completo y lo rechaza pasados los 30 días (pisaría el resumen permanente con cifras menores).
- **Cortes de día (MET-05).** El día es del calendario de `Tenant.timezone`; las ventanas de un tenant son **contiguas**: la del día D empieza donde terminó la anterior, así un cambio de zona (o el horario de verano: el día del cambio dura 23 o 25 h) no deja huecos ni cuenta dos veces. Un cambio de zona solo rige hacia adelante; los días ya resumidos conservan la zona con que se cortaron. `zonedDayStart` (`metrics.time.ts`) resuelve la medianoche local con el horario de verano; si el cambio de hora se come las 00:00, el día empieza en el primer instante válido.
- **Retención del crudo (MET-07).** Se borran los eventos y las búsquedas crudas de **más de 30 días (día UTC)** que una ventana de un día **ya resumido** cubre. El crudo que ninguna ventana cubre (cron caído, hueco entre marcadores) **no se borra**, aunque sea viejo. **Decisión D23, aprobada por el humano el 2026-11-14:** `MetricEvent` era append-only y su retención era "DROP de la partición", pero el worker no tiene credencial de DDL, así que la migración 023 le da a `app` `DELETE` sobre `MetricEvent` (y sus particiones; las nuevas lo heredan). Sigue sin `UPDATE`, RLS acota el `DELETE` al tenant del contexto y solo lo usa este job. Alternativa más estricta (mejora futura): borrar particiones enteras con el rol de migraciones en el despliegue.
- **L06 que NO se hace acá:** recalcular contadores de `Listing` (no existen todavía) y el dataset `market.*` (D13, fuera del MVP-A).
- **Sales diarias.** El mismo cron descarta las sales vencidas (global, sin tenant), así no depende de que haya tráfico.

### Búsquedas en rangos y demanda insatisfecha

Los límites son **dato** (`metrics.buckets.ts`) y se pueden ajustar sin tocar la lógica; cada fila del resumen guarda el rango (moneda, mínimo, máximo) que usó. Dormitorios: `any` (sin filtro), `1`, `2`, `3`, `4_plus`. Precio: precio de referencia = el tope (`priceMax`) o, si solo hay mínimo, el mínimo; por moneda y por grupo de operación (venta; alquiler y temporal); en unidad mínima; rangos `[min, max)`, el último sin tope; sin operación se usa la tabla de venta. Los slugs se resuelven a ids: tipo (global), localidad (slug **público** del tenant sobre sus localidades activas, y si ya no tiene publicaciones, el slug del catálogo si es inequívoco) y barrio (un alias resuelve a su destino, D9). Una búsqueda cuyos slugs no resuelven **no entra** al resumen (se cuenta en `unresolvedSearches` del job). Sin FK a los catálogos: una fusión de barrios no rompe un resumen permanente; el alias se resuelve también **al leer**.

## Panel (M6-03, P1/P6)

Superficie `panel` (sesión; todos los roles del tenant, D10; recurso de otro tenant → 404; el superadmin no llega: es rol de otra audiencia y D20 no le da métricas). Respuestas con los DTO de `packages/shared`. Lecturas con rate limit por tenant y por usuario de la sesión (`readPerTenantPerMinute`, `readPerUserPerMinute`). Rangos `from`/`to` (`AAAA-MM-DD`, días del tenant, máx. 366) o `?preset=last_7_days|last_30_days|last_90_days` (se resuelve con la zona del tenant y el reloj; mezclar preset y fechas es 422).

| Ruta (`/api/v1/metrics/…`) | Plan                                                                      | Qué devuelve                                                                                                                      |
| -------------------------- | ------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `GET /overview`            | todos                                                                     | visitas, únicos por día, leads, serie (día/semana desde lunes/mes, sin huecos), intención de contacto, blog, más vistas, `access` |
| `GET /traffic`             | `metrics.segmented` (403)                                                 | visitas por 1 a 3 dimensiones; RT-12; campañas topeadas                                                                           |
| `GET /listings/:id/funnel` | `metrics.funnel` (403)                                                    | vistas → interacciones → leads → visitas → ganados, días en el mercado                                                            |
| `GET /leads`               | todos; tiempo de respuesta y motivos con `metrics.funnel` (si no, `null`) | recibidos, abiertos, ganados, perdidos, por origen; primera respuesta (**excluye** `new → lost`)                                  |
| `GET /searches/unmet`      | todos; detalle con `search.unmet.full` (si no, top 5 sin páginas)         | combinaciones buscadas con 0 resultados, de mayor a menor                                                                         |
| `GET /rejections`          | todos                                                                     | eventos descartados por motivo y día UTC (calibrar anti-bots)                                                                     |

- **Gating.** `FeatureGate` (la misma interfaz de `requireFeature`, con su fake inyectable; falla cerrado hasta M8). `metricsAccess` de `shared` arma el `access` de la respuesta. La ruta de embudo exige `metrics.funnel` con 403 (contrato de `gating.ts`); en `GET /leads` el plan solo recorta (`null`).
- **Tiempo real (D3: el crudo "sirve para el hoy en vivo").** Los días del rango que **todavía no tienen marcador** (`MetricSummaryDay`) —el día en curso y, hasta que corre el cron de las 03:00 locales, el de ayer— se calculan **en vivo del crudo** y se combinan con los días ya resumidos, en `overview`, `traffic`, `listings/:id/funnel` y `searches/unmet` (`leads` y `rejections` siempre se leyeron de sus tablas). Un evento ingerido aparece en la respuesta siguiente; sin caché (la lectura cuesta de 1 a 20 ms y un caché de segundos permitiría el "ingerí y no lo veo").
  - **Una sola regla de agregación.** `db/repositories/metric-aggregate.sql.ts` es el `SELECT` que usan el cron (`INSERT … SELECT` en `MetricSummary`) y el panel (`WITH "ms" AS (MetricSummary de los días resumidos UNION ALL agregación en vivo de los días abiertos)`); solo cambia la fuente de ventanas (una para el cron, `unnest` de varias para el panel). Los únicos del día usan la misma expresión que el marcador (`UNIQUE_VISITORS_SQL`). Las búsquedas en vivo pasan por `liveSearchSummary` del servicio de resumen (mismos rangos de dormitorios y precio, misma resolución de slugs a ids, mismo descarte de lo no resuelto). **MET-06: vivo(día) == resumen(día)** para el mismo crudo; el número no salta cuando el cron resume el día (prueba de integración que compara cada endpoint antes y después de correr el job).
  - **Ventanas.** `openDayWindows` (`metrics.time.ts`, pura) da la ventana UTC de cada día abierto del rango con `summaryWindow`, encadenada al fin del último marcador (igual que el cron, también tras un cambio de zona horaria); el corte de día usa `Tenant.timezone` y el `Clock` inyectado; nunca incluye días futuros.
  - **Costo.** La consulta en vivo toca solo las particiones de `MetricEvent` de los días UTC de las ventanas abiertas (1 o 2: el día local de una zona al oeste de UTC cruza la medianoche UTC) con el índice `(tenantId, occurredAt)` de cada partición; el resto del rango sale del resumen. Con el triple del volumen promedio por tenant de D3 (1.500 eventos/día) y otro tenant con 50.000/día, la agregación del día en curso ejecuta en ~1 a 20 ms y `GET /overview` de 30 días tiene p95 ≈ 120 ms (`metrics-realtime-perf.int.test.ts`, que además verifica el plan con `EXPLAIN`). **Tope de días abiertos (`MAX_LIVE_OPEN_DAYS` = 7, `metrics.config.ts`).** Con el cron caído o un tenant sin marcadores solo se agregan en vivo los 7 días abiertos **más recientes** (`capOpenWindows`); el costo por request queda acotado aunque el rango sea de 366 días (peor caso medido: p95 de 40 a 220 ms). Si había días abiertos más viejos **con crudo**, la respuesta lleva `range.hasPendingDays: true` (campo opcional de `MetricsRangeDto`, expand) y el panel avisa «Hay días pendientes de procesar; los números de esas fechas pueden estar incompletos»; un tenant sin datos no dispara el aviso. `GET /listings` aplica el mismo tope (su respuesta no lleva el campo).
  - **Alerta de atraso.** Si el resumen nocturno encuentra **más de 2 días vencidos sin resumir** de un tenant (`SUMMARY_BACKLOG_ALERT_DAYS`), registra en `ErrorLog` el tipo fijo `MetricSummaryBacklog` (`source: api`, ruta `worker:metrics-summary`, solo el `tenantId`, sin datos de la inmobiliaria ni PII) para que el backoffice lo vea; la misma corrida se pone al día (hasta `maxDaysPerRun`).
  - **Sin doble conteo.** La parte almacenada (`MetricSummary` y `SearchSummary`) excluye los días abiertos (`"day" <> ALL(...)`).
  - **Búsquedas en vivo.** `liveSearchSummary` hace una sola consulta con `unnest` de las ventanas de todos los días abiertos.
  - **Límites de lectura de `GET /listings`.** Los mismos `readPerTenantPerMinute` y `readPerUserPerMinute` que `/metrics/*`, con contadores propios (`listings-read:*`).
  - **Aislamiento.** Todo corre en la transacción del request (`app.tenant_id` + RLS) y cada sentencia filtra por `tenantId`; el crudo de otro tenant no se ve (suite de aislamiento y `metrics-realtime.int.test.ts`). Los límites de lectura por tenant y usuario no cambian.
  - **Otros lectores de `MetricSummary`.** La columna `visits30d` del listado de propiedades (`listing.repository.pageStats`) y `GET /metrics/posts` (`post-metrics.repository`) usan el mismo `withSummarySource` y `createOpenWindowsResolver` (`metrics.open-windows.ts`): tiempo real, vivo == resumen, mismo aislamiento. Los contadores `visualizations` y `heat` de D3 no existen todavía (ni en el modelo ni en el panel); si se agregan, deben calcularse sobre la misma fuente.
- **Únicos y RT-12.** El resumen guarda únicos por fila fina (un visitante que ve dos tipos de página está en dos filas), así que no se pueden sumar sin más. Por día y grupo: `page_view` suma solo las filas de entrada (una por visita) y se toma el mayor con el máximo por fila (cota inferior de los únicos del día). **RT-12 se aplica por celda y por día, en SQL, antes de sumar los días** (cuando el cruce incluye geografía): una celda-día con cota inferior menor que 3 no entra en ninguna suma, así que ningún rango ni preset puede sumar celdas chicas hasta pasar el umbral, ni deducir una celda restando dos rangos. `maskSmallCells` de `shared` corre después como red de seguridad. La respuesta lleva `hasHiddenCells` (booleano del contrato, M6-05) y, durante la transición (expand/contract, D4), el `hiddenCells` deprecado: **nunca** el conteo exacto, vale `0` o `1` ("hay celdas ocultas"). Se retira `hiddenCells` (contract) cuando ningún cliente lo lea.
  - **Riesgo residual (documentado, no evitable sin romper la semántica).** El contrato exige que la geografía **sola** (`groupBy=country` o `region`) se vea completa. Restar la suma de las celdas visibles de `country,device` al total de `country` da el tamaño **agregado** de las celdas ocultas de ese país (exacto si hay una sola). Evitarlo exige supresión complementaria (ocultar también celdas visibles), que la decisión del contrato descartó y que borraría los totales por país. Mitigaciones: el rate limit de lecturas, que el valor sea un agregado de visitas (no identifica a una persona) y que `hiddenCells` no sea exacto. Si el humano quiere cerrarlo, la salida es la supresión complementaria o un umbral mínimo también para la geografía sola.
  - Los únicos mostrados en agrupaciones sin entrada (p. ej. solo geografía) pueden sobreestimar; los únicos del `overview` son exactos (marcador por día).
- **Atribución.** Como el canal, la plataforma y la campaña solo están en el evento de entrada, `GET /traffic` agrupado por ellas debe leerse con `entries`; las vistas que no son entrada caen en la fila "sin dato" (`null`).
- **Campañas.** Texto del visitante: se renderiza **siempre con escape** en el panel y la consulta topea la cardinalidad (20 campañas; el resto en `(otros)`, valor que la regex de campaña no admite, así que no choca con una real).
- **Leads por dimensión.** `leads` y `won` salen de `Lead` solo si todas las dimensiones son canal, plataforma, campaña, tipo de página de entrada o idioma; con otra son `null`.
- **Embudo.** Visitas agendadas = no canceladas (incluye las realizadas), por fecha de la visita; `daysOnMarket` con `daysOnMarket()` de listing (días de calendario del tenant).

### Generador de links con UTM (M6-05, P7, UC-10)

`POST /api/v1/utm-links` (panel, **todos los roles**, mismo rate limit de lecturas que el resto del panel). Body: `UtmLinkRequestSchema` de `shared` (`destination` = `home` o `listing` + `placement` + `campaign?`). Respuesta `{ url }`. Solo lectura: **sin outbox ni auditoría**.

- **Dominio** = `Tenant.domain` (canónico, `https://`). Sin dominio: **409** (el sitio no se publica sin dominio propio, RT-18).
- **Home** → `https://<dominio>/` + UTM. **Publicación** → `https://<dominio>/<operación>/<slug>` en el **idioma principal** del sitio publicado (`TenantSite.publishedConfig.locales.default`, sin prefijo de idioma), con el slug de esa traducción (el idioma principal no pasa por aprobación). La tabla de segmentos (`venta`/`alquiler`/`temporario`, `venda`/`aluguel`/`temporada`, `sale`/`rent`/`short-term`) **espeja** `OPERATION_SEGMENT` de `apps/site/src/lib/routes/site-routes.ts`; PEDIDO para contracts: moverla a `shared` (hoy solo `es` está allí, como `OPERATION_URL_VALUES`, y una prueba lo cruza).
- **Errores.** Publicación de otro tenant o inexistente: **404** idéntico. Publicación propia no publicada (borrador, pausada, cerrada), sitio sin publicar o sin traducción en el idioma principal: **409 `CONFLICT`** con el motivo en `message` (códigos propios, p. ej. `SITE_DOMAIN_MISSING`, son un pedido para contracts: `ERROR_CODES` es de `shared`). Body inválido: 422.
- Los UTM salen de `buildUtmParams` / `appendUtmParams` de `shared` (los mismos que `classifyTraffic` entiende).

## Rechazos del formulario de leads (M6-03, L03)

El honeypot, Turnstile inválido o ausente y los límites de velocidad (por visitante y por contacto) suman a `MetricRejection` con los motivos `lead_honeypot`, `lead_turnstile` y `lead_rate_limited` (sin capa de D3). El 429 de un límite hace rollback de la transacción del pedido, así que se cuenta por un acumulador en memoria (`metrics.rejections.ts`) que descarga una transacción por tenant cada 5 s; es mejor esfuerzo (se pierde lo acumulado si el proceso cae antes de descargar; tope de 10.000 claves y 5 intentos por clave). El 503 por Cloudflare caído **no** es un rechazo y no se cuenta. **PEDIDO para contracts:** llevar esos tres motivos a `METRIC_REJECTION_REASONS`; mientras tanto `GET /rejections` los omite.

## Visitas, apariciones y métricas por publicación (D33, D34; migración 053)

- **Visitas = entradas (D33).** El beacon manda `entry` en cada `page_view`; la ingesta lo guarda en `MetricEvent.entry`
  (`NULL`/ausente = entrada, igual que todo evento anterior a D33). `eventAggregateSelect` (compartido por el resumen y el
  panel en vivo) calcula `visits` = `page_view` con `entry IS NOT FALSE`; `count` sigue siendo "páginas vistas".
  `MetricSummary.visits` nace con `visits = count` en los `page_view` ya resumidos. El overview devuelve `totals.visits`,
  `series[].visits` y `pageViewsByPage` (por `pageType`: D3 no guarda URLs; los únicos son la suma de los únicos diarios,
  cota superior). Paridad vivo == resumen probada con el reloj cruzando el corte de día.
- **Apariciones (D34).** `search_impression` pasa los mismos filtros que el resto (bot, frecuencia, referrer) y suma a
  `ListingImpressionDay` (tenant, publicación, día de `Tenant.timezone`, `count`) con `UPSERT` incremental. Cada id se valida contra
  la base: solo cuentan publicaciones `published` del tenant de la firma; las demás se descartan sin error ni rechazo. Además
  deja una fila LIVIANA en `MetricEvent` (tipo `search_impression`, sin `listingId` ni nada nuevo del visitante) con el mismo
  TTL: es lo que hace valer los topes entre requests. Topes propios (constantes en `metrics.config.ts`): 3 por lote y 10 por
  visitante y minuto; el excedente se rechaza como `visitor_rate_exceeded` y no suma. El resumen las agrupa como su propio
  tipo (no son `page_view`). El contador es un agregado permanente (no entra en la retención de 30 días del crudo).
- **`GET /metrics/listings/:id?from&to` (D34).** Todos los roles del tenant (D10), mismo rate limit de lectura, publicación de otro
  tenant = 404. Las vistas del detalle por canal y campaña salen de `MetricSummary` + días abiertos en vivo (tope
  `MAX_LIVE_OPEN_DAYS`, `range.hasPendingDays`). Solo el `page_view` de entrada lleva atribución (D3): las vistas internas del
  detalle caen en "sin atribución".
