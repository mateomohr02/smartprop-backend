# Módulo `leads` (M5-02)

CRM de consultas: formulario público del sitio, bandeja y detalle de leads, pipeline L04, actividades, visitas y carga manual.
Decisiones de contrato de M5 en `docs/desarrollo/estado.md`; diagramas L03 y L04; D3, D6, D10, D20.

## Rutas

| Superficie | Ruta                                                                                                              | Notas                                                                                     |
| ---------- | ----------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------- |
| `public`   | `POST /api/v1/public/leads`                                                                                       | Firma HMAC del sitio; el `tenantId` sale solo de la firma. 201 / 200 simulado / 429 / 503 |
| `panel`    | `GET/POST /api/v1/leads`, `GET/PUT /api/v1/leads/:id`, `POST /api/v1/leads/:id/transition`, `POST .../activities` | Todos los roles del tenant (D10). Recurso de otro tenant: 404                             |
| `panel`    | `GET/POST /api/v1/visits`, `PUT /api/v1/visits/:id`                                                               | `PUT` completa, cancela o reprograma una visita agendada                                  |

## Formulario público (L03)

Orden: IP del servidor del sitio → firma → tenant → `validateTenant` (503) → transacción → **honeypot** → **rate limit por IP del
visitante** (`x-sp-client-ip` firmado) → **Turnstile** → Zod → **rate limit por contacto** → servicio.

- **IP del visitante obligatoria**: `x-sp-client-ip` va dentro de la firma HMAC; si falta, 422 en `clientIp` (después de verificar la
  firma), y nunca se saltea el límite por visitante. El servidor del sitio la toma del `cf-connecting-ip` que agrega Cloudflare y que
  él mismo verifica; **nunca** de un `X-Forwarded-For`, que el visitante puede falsificar.
- El límite por contacto usa claves **canónicas**: email en minúsculas, sin `+etiqueta` (y sin puntos en gmail/googlemail) y teléfono en
  E.164. Las variantes de formato de la misma persona comparten contador.
- `consentTextVersion` debe ser la `TenantSite.legal.privacy.version` publicada: otra versión es 422 en `consentTextVersion` (no se
  registra un consentimiento a un texto que el visitante no vio). Sin sitio publicado no hay contra qué comparar y se acepta.
- Honeypot lleno, token de Turnstile ausente o inválido → **200 simulado** (mismo cuerpo que el 201), no se guarda nada.
- Cloudflare caído → **503** `SERVICE_UNAVAILABLE` con `Retry-After`: el sitio muestra el fallback de WhatsApp.
- Rate limit → **429** `RATE_LIMITED` con `Retry-After` (estado visible "limitado" en el sitio).
- Todo el servicio corre en la transacción del request: si algo falla no queda nada (ni el email encolado).
- No usa `body:` del registro (valida antes de los middlewares propios): el honeypot y Turnstile van antes del Zod.

## Deduplicación y leads (FUN-03, FUN-04)

- Contacto: prioridad al email; si no, teléfono E.164 (`libphonenumber-js`, región AR). Un contacto existente **no se modifica**.
- Lead: se suma a uno **abierto** del mismo contacto y la misma publicación (o la consulta general); `won`/`lost` no cuentan.
  Un índice único parcial lo garantiza aun con consultas simultáneas.
- Cada consulta suma una actividad `inquiry` (un reenvío idéntico también).
- Emails por outbox (solo IDs, `OutboxJob` tipo `email`): `lead_new` en cada consulta; `lead_visitor_confirmation` solo si el lead
  es nuevo **y** el contacto tiene email. El handler lo escribe M5-03.

## Pipeline (L04)

`checkLeadTransition` de `@smartprop/shared`. `firstResponseAt` = primera salida de `new`. Perder exige motivo; reabrir (`lost` →
`contacted`) lo borra. La visita **no** cambia el estado del lead. Cada cambio deja una `LeadActivity` con su autor; la
reasignación, una fila de `AuditLog` (solo ids).

## Deuda anotada

- `Lead.landingPageType` y `Lead.visitorDayHash` quedan nulos hasta M6: el hash diario necesita la sal diaria de la ingesta y el
  primer `page_view` del día. La atribución guardada es la clasificación de las señales que manda el formulario (`attribution`).
- El honeypot, Turnstile inválido y los límites de velocidad (429) se cuentan en `MetricRejection` (M6-03; ver el README de `metrics`).
- Anonimización a pedido y a los 24 meses (D6, RN-08): fuera de M5; necesitará `UPDATE` sobre `Contact`/`LeadActivity` (otra migración).

## Criterios de aceptación para M5-03 (handler de email)

- Escapar `name` y `message` del visitante: plantilla de texto o lista blanca, **sin enlaces** del visitante. Prueba SEC de XSS/inyección
  en el email (un nombre o mensaje con HTML, `<script>` o URLs no llega al cuerpo como marcado ni como enlace).
- Tope de confirmaciones al visitante por tenant y por hora dentro del handler (el límite del formulario no alcanza si hay muchos leads).
