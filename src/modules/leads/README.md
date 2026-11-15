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
  es nuevo **y** el contacto tiene email. El handler es de M5-03 (ver abajo).

## Pipeline (L04)

`checkLeadTransition` de `@smartprop/shared`. `firstResponseAt` = primera salida de `new`. Perder exige motivo; reabrir (`lost` →
`contacted`) lo borra. La visita **no** cambia el estado del lead. Cada cambio deja una `LeadActivity` con su autor; la
reasignación, una fila de `AuditLog` (solo ids).

El selector de agente para reasignar sale de `GET /users/lookup` (módulo `user`: `{ id, name }` de usuarios activos, también para el rol agente), no de `GET /users` (solo gestión).

## Deuda anotada

- **Atribución del lead (BUG-M5-06-1).** Solo cuenta la página de ENTRADA, unida al lead por el hash diario del visitante, sin storage:
  al abrir un lead nuevo desde el formulario, la API calcula el mismo `visitorDayHash` que la ingesta (`visitorDayHash` de `metrics`, misma
  sal diaria; IP y user-agent firmados del request, solo en memoria) y busca el primer evento con `signals` (canal no nulo) de ese visitante,
  tenant y día UTC en `MetricEvent`. El lead guarda canal, plataforma, campaña y `visitorDayHash`. Sin evento de entrada ese día (o sin
  user-agent firmado, o con las métricas apagadas) vale la clasificación de las señales del propio formulario (`attribution`) y, si no hay,
  `direct`. El hash es por tenant y por día (sal distinta): no hay cruces. `GET /leads`, el filtro por canal y P6 leen `Lead.channel`, así que
  heredan la corrección sin cambios. `Lead.landingPageType` sigue nulo (fuera de alcance).
- El honeypot, Turnstile inválido y los límites de velocidad (429) se cuentan en `MetricRejection` (M6-03; ver el README de `metrics`).
- Anonimización a pedido y a los 24 meses (D6, RN-08): fuera de M5; necesitará `UPDATE` sobre `Contact`/`LeadActivity` (otra migración).

## Emails (M5-03, `worker/handlers/email.handler.ts`)

- Escapar `name` y `message` del visitante: plantilla de texto o lista blanca, **sin enlaces** del visitante. Prueba SEC de XSS/inyección
  en el email (un nombre o mensaje con HTML, `<script>` o URLs no llega al cuerpo como marcado ni como enlace).
- Tope de confirmaciones al visitante por tenant y por hora dentro del handler (el límite del formulario no alcanza si hay muchos leads).

Implementado en M5-03 (los criterios de arriba son los que cumple):

- El handler recibe solo `leadId` y `activityId`; abre una transaccion corta con el `app.tenant_id` del job y lee ahi
  nombre, mensaje, contacto, remitente y destinatarios (`db/repositories/lead-email.repository.ts`). La llamada al
  proveedor corre fuera de la transaccion. El mensaje y el nombre nunca se guardan ni se loguean fuera de esa lectura.
- Contenido de **solo texto plano** (`email-content.ts`): nombre y mensaje pasan por `neutralizeVisitorText` (sin
  control ni bidi, `<`/`>` neutralizados, **todo enlace reemplazado por `[enlace omitido]`**); el asunto y el
  remitente nunca llevan texto del visitante; la confirmacion no repite el mensaje. Prueba SEC-06 de XSS en
  `email.test`/`email-content.test`/`email-leads.int.test`.
- Destinatarios del aviso: el agente asignado si esta activo; si no, el dueno y los administradores activos (un
  mensaje por destinatario; cada uno ve solo su direccion).
- Remitente (L03): el dominio del tenant solo si `Tenant.emailDomainStatus = 'verified'`, hay `emailFromAddress` y su
  dominio es EXACTAMENTE `Tenant.domain` (sin `www.`; un subdominio o un sufijo no valen); si no, el dominio de respaldo de SmartProp (`EMAIL_FALLBACK_FROM_ADDRESS`) con
  el nombre de la inmobiliaria. `Reply-To` (`Tenant.emailReplyTo`) solo en lo que recibe el visitante.
- **Tope de confirmaciones** por tenant y por hora (`LEAD_CONFIRMATION_PER_TENANT_PER_HOUR`, 60 por defecto): la
  confirmacion se omite (el job termina `done`) si el lead es el n-esimo del formulario con email de ese tenant en la
  hora que termina en su `createdAt` y n supera el tope. Se calcula desde columnas con el reloj inyectado: la decision
  es la misma en cada reintento y no hay tabla nueva. Aproximacion: los leads omitidos tambien cuentan en la ventana, y
  el aviso a la inmobiliaria nunca se topa.
- Reintentos con backoff (del runner) y, en el ultimo intento fallido, un `admin_alert` del tenant
  (`email.delivery_failed`, solo ids) igual que la revalidacion.
- Un contacto anonimizado (sin email) antes del envio: la confirmacion se omite y el job termina `done`.
- Nombre visible del remitente: `emailFromName` (lo fija el superadmin) o el `slug`, **nunca `legalName`** (lo edita el
  tenant). Siempre pasa por `neutralizeVisitorText`, se trunca a 120 y no puede hacer fallar el envio.
- Si Resend **rechaza (4xx)** un mensaje que sale del dominio del tenant, se reintenta UNA vez en el mismo intento con el
  remitente de respaldo (otra clave de idempotencia). Un 5xx o un corte de red no cambia de remitente (reintento con backoff).
- Tope por **destinatario y dia** (`LEAD_CONFIRMATION_PER_RECIPIENT_PER_DAY`, 3 por defecto): la confirmacion se omite
  si el destinatario (email canonico: minusculas, sin `+etiqueta`, sin puntos en gmail) ya recibio ese numero en las 24 h
  que terminan en el lead. Se calcula por tenant (RLS): no cuenta lo que otro tenant le envio.
