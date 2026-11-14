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
- El honeypot y los rechazos de bot no se cuentan en `MetricRejection` (M6).
- Anonimización a pedido y a los 24 meses (D6, RN-08): fuera de M5; necesitará `UPDATE` sobre `Contact`/`LeadActivity` (otra migración).
