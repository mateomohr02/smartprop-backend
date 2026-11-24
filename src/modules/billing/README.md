# Módulo `billing` (M8-02, M8-03 y D43)

Planes, features por tenant, suscripción y cobro con Mercado Pago. Decisiones vinculantes: D5 (planes y features), D7 (solo ARS), D11 (ciclo por tiempo), D14 (precios como datos), D20, **D24** y **D43** (cobro de configuración, períodos y cambios de plan).

## Qué hay

| Archivo                       | Qué hace                                                                                                                                                                                                                     |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `billing.features.ts`         | `FeatureGate` real (lo usa `requireFeature`, métricas, blog) y `SiteFeatureSource` real (idiomas y secciones del sitio). Lee `Subscription.featuresSnapshot` + `TenantFeature`, memoiza por transacción y **falla cerrado**. |
| `billing.plans.ts`            | Snapshot de features de un plan (`snapshotFor`) y los campos de `Subscription` que dependen del plan (`subscriptionFieldsFor`): se regraban al contratar y al cambiar de plan.                                               |
| `billing.payments.service.ts` | Aplica un pago **ya consultado a la API de MP** (núcleo común del webhook y de la conciliación): tenant por id del proveedor, referencia cruzada, idempotencia, solo `approved` cambia estados.                              |
| `billing.webhook.service.ts`  | Clasifica el cuerpo, descarta repeticiones masivas, **consulta el pago a MP** y lo aplica. El cuerpo nunca es la fuente del estado.                                                                                          |
| `billing.checkout.service.ts` | `POST /billing/checkout` (alta, regularización, upgrade prorrateado, cambios programados) y `cancelPending`. El precio sale de `PlanPrice`; el tenant, de la sesión.                                                         |
| `billing.charges.ts`          | Pagos únicos (D43): crea la preferencia de Checkout Pro de un `Charge`, vence su link y arma el DTO (el link solo sale con el cobro `pending` y vigente según el `Clock`).                                                   |
| `billing.setup.service.ts`    | Backoffice: genera, bonifica y lista el cobro de configuración (superadmin, D26; `AuditLog` sin texto libre).                                                                                                                |
| `billing.pending.service.ts`  | Lo pendiente en Mercado Pago: pagos de cobros, vencimiento de links, preaprobaciones pendientes o canceladas y reintento del monto tras un upgrade. Lo usan el cron `billing-pending-poll` y el webhook de preaprobaciones.  |
| `billing.panel.service.ts`    | `GET /billing/subscription` (con `setup`, `pendingCharges`, `pendingBillingCycle`), `/billing/payments`, `/billing/plans` (con precios por ciclo y aranceles) y `/billing/charges` (P8).                                     |
| `billing.routes.ts`           | Rutas del panel (dueño y admin, exentas del bloqueo por falta de pago) y `POST /api/v1/webhooks/mercadopago` (superficie `webhook`, verificación de `x-signature`).                                                          |

La integración está en `src/integrations/mercadopago` (interfaz `MercadoPagoClient`, `HttpMercadoPagoClient` real, `FakeMercadoPagoClient`). Las pruebas **nunca** llaman a Mercado Pago. La conciliación diaria es el cron `billing-reconcile` (`src/worker/jobs/reconcile-payments.ts`).

## Reglas que hay que respetar

- **Webhook:** firma → clasificar → consultar el pago a MP → aplicar. Un pago rechazado (o pendiente, cancelado, reembolsado, contracargo) **solo se registra**: no cambia `Subscription` ni `Tenant.status` (SEC-03, D24).
- **Tenant del webhook:** `system` lee `Subscription` solo por `providerSubscriptionId` (`withProviderLookupContext`; política `system_provider_lookup`); `external_reference` lleva `sub:<subscriptionId>`, nunca el tenant, y se **cruza** con la suscripción encontrada. Apenas se conoce el tenant, todo sigue en `withTenantContext` con RLS.
- **Idempotencia:** `Payment` único por `(provider, providerPaymentId)` y `appliedKey` = `paymentApplyIdempotencyKey(id, status)`. Un mismo (pago, estado) se aplica una vez; la suscripción se bloquea (`FOR UPDATE`) mientras se aplica.
- **Periodo:** un pago aprobado cubre hasta el día anterior al `nextPaymentDay` que informa MP (`currentPeriodEnd` nunca retrocede). Sin ese dato se responde 503 y se reintenta: no se aprueba a ciegas.
- **Cambios de estado de `Tenant`:** `system` actualiza solo `status` (`createTenantStatusRepository`, SQL crudo acotado) después de commitear el pago y solo si el periodo cubre hoy. Es reintentable.
- **Alta, upgrade y downgrade (D24):** el checkout deja el cambio como _pendiente_ (`pendingPlanId` + `pendingProviderSubscriptionId`) y rige cuando se confirma el primer pago de la suscripción nueva en MP; el downgrade empieza a cobrar el día siguiente al fin del periodo pagado. La suscripción anterior se cancela en MP al confirmarse el cambio.
- **Sin datos personales:** el email del pagador viaja solo a MP; ni logs, ni `ErrorLog`, ni `AuditLog`, ni outbox guardan ids de pago, montos o emails (mensajes fijos).
- **Montos:** enteros en la unidad mínima, solo ARS. Nunca `float`; el monto de un cobro nunca viene del cliente.

- **Regularizar un pago vencido (P8):** con el tenant en `past_due` o `blocked`, `POST /billing/checkout` admite el plan **actual** (con la suscripción al día sigue siendo 409 `CONFLICT`; `canceled` y `purged` siguen en 409 `INVALID_TRANSITION`; `site_suspended` no regulariza por este camino). Crea una preaprobación nueva y fija `pendingPriceSnapshot` con el precio **vigente de `Plan`** (del servidor, nunca del cliente); el primer pago aprobado de esa preaprobación reactiva según L11.
- **Reentrega de un pago ya aplicado:** si `Payment.appliedKey` ya es la clave final, la respuesta es `duplicate` **antes** de evaluar anomalías: un cambio de precio o de plan posterior no vuelve "anómalo" un pago viejo. `held` se evalúa solo si el pago es nuevo o estaba retenido.
- **Ciclo L11 y carreras:** cada paso de `runForTenant` relee la suscripción con `SELECT ... FOR UPDATE` en la transacción del tenant y hace un `UPDATE` condicional (periodo y estado sin cambios); si un pago la cambió entre la lectura y el paso, el paso se abandona sin avisos.

## D43: cobro de configuración, períodos y cambios de plan

### Modelo

- `PlanPrice` (global, solo lectura para `app`): precio de cada plan por ciclo (`monthly`, `quarterly`, `semiannual`, `annual`). `Plan.priceAmount` queda como el precio mensual (expand/contract). `Plan.setupListAmount` y `setupCallAmount`: arancel de configuración; **0 = sin precio cargado, no se genera link**.
- `Charge` (de tenant, RLS `FORCE`): `setup` o `proration`. Estados `pending`, `paid`, `expired`, `canceled`, `waived`; los cuatro últimos son finales (trigger `charge_guard`). El monto es **copia del servidor** y se compara exacto con el pago consultado. `targetAmount` (solo prorrateo) fija el precio que rige tras el pago. Índices únicos parciales: un `setup` pendiente, un `proration` pendiente y una configuración cerrada (`paid`/`waived`) por tenant.
- `Payment.chargeId`: un pago pertenece a una suscripción **o** a un cobro (CHECK de exclusividad; FK compuesta con el tenant).
- `Subscription.pendingBillingCycle`, `providerAmountTarget` (monto que la preaprobación debe tener en MP; no nulo = sincronización pendiente) y `providerCancelledAt`.
- Aislamiento: el contexto de tenant lee, inserta solo un prorrateo pendiente y actualiza sin poder dejar `waived`; el superadmin lee y escribe **solo configuración** (D26: INSERT `pending`/`waived`, UPDATE de un `pending` a `canceled`/`waived` con trigger de columnas); `system` lee `Charge` **solo por id** (`app.charge_id`, política `system_charge_lookup`, repositorio `charge-lookup.repository.ts`, solo `id` y `tenantId`). Sin funciones `SECURITY DEFINER` nuevas.

### Rutas

| Método y ruta                                              | Quién         | Notas                                                                                                                                                                                                                                                                                                                                                        |
| ---------------------------------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `POST /admin/tenants/:id/setup-charge` `{planId, variant}` | superadmin    | Monto = `Plan.setupListAmount`/`setupCallAmount` del servidor; vence a 48 h (`call`) o 7 días (`list`); cancela y vence el anterior. 422 plan inexistente/no vendible/sin `PlanPrice` mensual/arancel 0 o bajo `MIN_CHARGE_AMOUNT`; 409 si ya está paga o bonificada; 503 si MP falla. `AuditLog` `admin.charge.create` (ids y variante, sin monto ni link). |
| `POST /admin/tenants/:id/setup-charge/waive` `{reason}`    | superadmin    | Pasa el pendiente a `waived` (o registra uno `waived` del plan vendible más bajo). El motivo vive **solo** en `Charge.waivedReason`; `AuditLog` `admin.charge.waive` lleva acción e id.                                                                                                                                                                      |
| `GET /admin/tenants/:id/charges`                           | superadmin    | Cobros del tenant.                                                                                                                                                                                                                                                                                                                                           |
| `GET /billing/charges`                                     | dueño y admin | Cobros propios (es lo que ve P8 antes de que exista la suscripción: `GET /billing/subscription` sigue siendo 404 hasta el primer pago).                                                                                                                                                                                                                      |
| `DELETE /billing/pending-change`                           | dueño y admin | Cancela el prorrateo (vence su link) o el cambio programado/regularización (cancela la preaprobación pendiente). 404 si no hay. Respuesta `{ canceled: "proration" \| "subscription" }`.                                                                                                                                                                     |
| `POST /billing/checkout` `{planSlug, billingCycle?}`       | dueño y admin | Ver reglas. Respuesta `CheckoutResultDto` (`subscription`, `proration`, `scheduled`, `applied`).                                                                                                                                                                                                                                                             |

### Reglas del checkout

- **Alta** (sin suscripción confirmada): exige configuración `paid`/`waived` (409 `SETUP_REQUIRED`); preaprobación con la frecuencia del ciclo y el precio de `PlanPrice`.
- **Regularizar** (`past_due`, `blocked` o período ya vencido): cualquier plan y ciclo vendible (D24.6), sin exigir la configuración.
- **Al día** (`classifyPlanChange`): mismo plan y ciclo = 409; **upgrade** = `computeProration` con el precio del plan nuevo en el ciclo **actual**, el `priceSnapshot` actual, el período (`billingPeriodStart`/`currentPeriodEnd`) y el día del tenant con el `Clock`; `>= MIN_CHARGE_AMOUNT` crea un `Charge` + preferencia de 48 h (`proration`), por debajo rige ya (`applied`) y se empuja el monto a MP. Un resultado que no sea un entero finito `>= 0` es un error del servidor, **nunca** un upgrade gratis. **Downgrade o cambio de ciclo** = preaprobación nueva desde el día siguiente al fin del período (`scheduled`). **Upgrade + cambio de ciclo** = 422 (un cambio por vez). Con un prorrateo o un cambio programado pendiente = 409 (se cancela con `DELETE /billing/pending-change`).
- Al acreditarse el prorrateo cambian plan, features y `priceSnapshot` (=`Charge.targetAmount`) en el acto y `Subscription.providerAmountTarget` queda puesto hasta que `PUT /preapproval/{id}` responda (inmediato, y luego el cron: idempotente, reintentable). **Desvío:** no hay un tipo de job nuevo en `OUTBOX_JOB_TYPES` (vive en `packages/shared`), así que el reintento usa esa marca durable en lugar de una fila de outbox.

### Aplicación de pagos `chg:`

`applyProviderPayment` despacha por `external_reference`: `chg:<uuid>` ubica el tenant **por el cobro** (lectura puntual de `system`), nunca por el pago. Solo `approved` cambia estados. Se retiene (`:held`, sin efectos, con alerta de devolución manual en `ErrorLog`) un aprobado con: monto o moneda distintos (exacto), cobro no `pending` (pagado, vencido, cancelado, bonificado), pago iniciado **después** del vencimiento del link, tenant cancelado/purgado, configuración ya cerrada por otro cobro, o prorrateo desactualizado (cambió el plan/ciclo). Un ticket pagado **antes** del vencimiento y acreditado después sí se aplica mientras el cobro siga `pending`. Un pago con preaprobación y referencia `chg:`, o un cobro desconocido aprobado, es anomalía sin efectos. Idempotencia por `(provider, providerPaymentId)` + `appliedKey`, con el `Charge` bloqueado (`FOR UPDATE`).

### Cron `billing-pending-poll` (cada `WORKER_BILLING_PENDING_POLL_INTERVAL_MS`, 10 min)

`system` solo lista tenants; por tenant y en su transacción: busca los pagos de sus cobros `pending` (`chg:`), los aplica y vence los links vencidos (salvo un pago `pending` en MP: espera `pendingPaymentGraceDays` = 14); descarta preaprobaciones pendientes dadas de baja y aplica el pago de las autorizadas; reintenta el monto de la preaprobación. Con 2 réplicas lo protege el advisory lock de `cronTask`. La conciliación diaria incluye los `chg:` no cerrados por un pago.

## Migraciones

Una migración que ya pudo aplicarse (en cualquier entorno) **no se reescribe**: todo cambio posterior va en una migración nueva (p. ej. la `030-data-export-safeguards` sobre la 028 y la 029). Las 026 a 029 aún no están en `main`, pero desde su integración rigen igual.

## Exportación a pedido (M8-04, D24 y **D25**)

Rutas de `src/modules/export`: `POST /admin/tenants/:id/export` (202), `GET .../exports/:exportId` y **`POST .../exports/:exportId/download`** (con `{ "code": "<TOTP>" }`). Salvaguardas de D25:

- 2FA del superadmin en **cada** descarga (paso TOTP mayor que el último usado; intentos limitados; el fallo deja `AuditLog` `export.download_denied` sin el código); URL firmada de 15 minutos; **máximo 3 descargas por pedido** (`DataExport.downloadCount`, UPDATE condicional y atómico); **un pedido activo por tenant** (índice único parcial); archivo 7 días; pedidos `failed` o colgados (`requested`/`processing` hace más de 24 h) se pasan a `failed` y su archivo se borra (último intento fallido del handler, o el cron `billing-lifecycle`; `fileDeletedAt` marca el borrado confirmado).
- `AuditLog` con el `tenantId` exportado en `after` (es un id) y quién pidió o descargó; `admin_alert` a `ADMIN_ALERT_EMAIL` en cada solicitud y cada descarga (job del tenant exportado, solo `exportId` y el evento).
- El superadmin solo puede **contar** una descarga: política `superadmin_audit_update` + disparador `DataExport_superadmin_guard` (migración 030).

## Deuda y pedidos abiertos

- **D43, sin verificar contra el sandbox real de Mercado Pago:** los cuerpos de `POST /checkout/preferences`, `PUT /checkout/preferences/{id}` (vencer), `PUT /preapproval/{id}` (monto) y `notification_url` en `/preapproval`; el formato de fechas (`+00:00`); si `date_of_expiration` es aceptado; y el mínimo real (`MIN_CHARGE_AMOUNT` es provisorio). Para probarlo: `pnpm --filter @smartprop/api run mp:sandbox-check` (manual, lee `apps/api/.env.sandbox.local`, no corre en CI).
- **D43, avisos por email:** no hay plantilla de «configuración pagada» ni «link por vencer» (las plantillas de `BillingEmailPayload` viven en `packages/shared`). Pendiente de contrato.
- **D43, contrato:** no existe un DTO para la respuesta de `DELETE /billing/pending-change` ni un código propio para «un cambio por vez» (se usan `VALIDATION_ERROR` 422 y `CONFLICT` 409). `providerCancelledAt` no se expone al panel.
- **D43.8:** si el sandbox muestra que las notificaciones de preaprobaciones llegan sin firma, las cubre el cron; no se abrió ningún camino sin firma.
- La baja de una preaprobación vigente por MP solo se detecta por webhook (no hay consulta periódica de la vigente).

- **Anonimización a los 180 días: NO implementada.** La purga (`canceled -> purged`) solo cambia `Tenant.status`; los datos personales del tenant siguen en la base. Pedido: tarea propia (qué tablas se anonimizan y cómo; D24).
- **Cloudinary `raw/download` con `expires_at`:** la URL firmada del archivo de exportación se armó según la documentación, **sin verificarla contra una cuenta real** (¿acepta `expires_at` y la firma que usamos?). Pedido: verificarlo con una cuenta de prueba antes de salir a producción. Tampoco se verificaron contra un sandbox las formas reales de la API de Mercado Pago.
- El 2FA de la descarga usa su propio límite de intentos y **no** suma al contador de bloqueo acumulado de D21.1 (login).
- El correo `export_ready` al tenant no lleva enlace: la entrega del archivo al titular es manual (D25.3).

## Fuera de este módulo

La interfaz del backoffice (M9) y el panel (P8).
