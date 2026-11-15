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

## Fuera de este módulo (M8-04)

El job del ciclo L11 (gracia, bloqueo, suspensión, baja, purga), los avisos por email y la exportación a pedido.
