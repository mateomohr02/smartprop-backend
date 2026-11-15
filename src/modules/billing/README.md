# Módulo `billing` (M8-02 y M8-03)

Planes, features por tenant, suscripción y cobro con Mercado Pago. Decisiones vinculantes: D5 (planes y features), D7 (solo ARS), D11 (ciclo por tiempo), D14 (precios como datos), D20 y **D24**.

## Qué hay

| Archivo                       | Qué hace                                                                                                                                                                                                                     |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `billing.features.ts`         | `FeatureGate` real (lo usa `requireFeature`, métricas, blog) y `SiteFeatureSource` real (idiomas y secciones del sitio). Lee `Subscription.featuresSnapshot` + `TenantFeature`, memoiza por transacción y **falla cerrado**. |
| `billing.plans.ts`            | Snapshot de features de un plan (`snapshotFor`) y los campos de `Subscription` que dependen del plan (`subscriptionFieldsFor`): se regraban al contratar y al cambiar de plan.                                               |
| `billing.payments.service.ts` | Aplica un pago **ya consultado a la API de MP** (núcleo común del webhook y de la conciliación): tenant por id del proveedor, referencia cruzada, idempotencia, solo `approved` cambia estados.                              |
| `billing.webhook.service.ts`  | Clasifica el cuerpo, descarta repeticiones masivas, **consulta el pago a MP** y lo aplica. El cuerpo nunca es la fuente del estado.                                                                                          |
| `billing.checkout.service.ts` | `POST /billing/checkout`: alta o cambio de plan. El precio sale de `Plan`; el tenant, de la sesión.                                                                                                                          |
| `billing.panel.service.ts`    | `GET /billing/subscription`, `/billing/payments`, `/billing/plans` (P8).                                                                                                                                                     |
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

## Migraciones

Una migración que ya pudo aplicarse (en cualquier entorno) **no se reescribe**: todo cambio posterior va en una migración nueva (p. ej. la `030-data-export-safeguards` sobre la 028 y la 029). Las 026 a 029 aún no están en `main`, pero desde su integración rigen igual.

## Exportación a pedido (M8-04, D24 y **D25**)

Rutas de `src/modules/export`: `POST /admin/tenants/:id/export` (202), `GET .../exports/:exportId` y **`POST .../exports/:exportId/download`** (con `{ "code": "<TOTP>" }`). Salvaguardas de D25:

- 2FA del superadmin en **cada** descarga (paso TOTP mayor que el último usado; intentos limitados; el fallo deja `AuditLog` `export.download_denied` sin el código); URL firmada de 15 minutos; **máximo 3 descargas por pedido** (`DataExport.downloadCount`, UPDATE condicional y atómico); **un pedido activo por tenant** (índice único parcial); archivo 7 días; pedidos `failed` o colgados (`requested`/`processing` hace más de 24 h) se pasan a `failed` y su archivo se borra (último intento fallido del handler, o el cron `billing-lifecycle`; `fileDeletedAt` marca el borrado confirmado).
- `AuditLog` con el `tenantId` exportado en `after` (es un id) y quién pidió o descargó; `admin_alert` a `ADMIN_ALERT_EMAIL` en cada solicitud y cada descarga (job del tenant exportado, solo `exportId` y el evento).
- El superadmin solo puede **contar** una descarga: política `superadmin_audit_update` + disparador `DataExport_superadmin_guard` (migración 030).

## Deuda y pedidos abiertos

- **Anonimización a los 180 días: NO implementada.** La purga (`canceled -> purged`) solo cambia `Tenant.status`; los datos personales del tenant siguen en la base. Pedido: tarea propia (qué tablas se anonimizan y cómo; D24).
- **Cloudinary `raw/download` con `expires_at`:** la URL firmada del archivo de exportación se armó según la documentación, **sin verificarla contra una cuenta real** (¿acepta `expires_at` y la firma que usamos?). Pedido: verificarlo con una cuenta de prueba antes de salir a producción. Tampoco se verificaron contra un sandbox las formas reales de la API de Mercado Pago.
- El 2FA de la descarga usa su propio límite de intentos y **no** suma al contador de bloqueo acumulado de D21.1 (login).
- El correo `export_ready` al tenant no lleva enlace: la entrega del archivo al titular es manual (D25.3).

## Fuera de este módulo

La interfaz del backoffice (M9) y el panel (P8).
