# Módulo `billing` (M8-02, M8-03 y D43)

Planes, features por tenant, suscripción y cobro con Mercado Pago. Decisiones vinculantes: D5 (planes y features), D7 (solo ARS), D11 (ciclo por tiempo), D14 (precios como datos), D20, **D24** y **D43** (cobro de configuración, períodos y cambios de plan).

## Qué hay

| Archivo                       | Qué hace                                                                                                                                                                                                                         |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `billing.features.ts`         | `FeatureGate` real (lo usa `requireFeature`, métricas, blog) y `SiteFeatureSource` real (idiomas y secciones del sitio). Lee `Subscription.featuresSnapshot` + `TenantFeature`, memoiza por transacción y **falla cerrado**.     |
| `billing.plans.ts`            | Snapshot de features de un plan (`snapshotFor`) y los campos de `Subscription` que dependen del plan (`subscriptionFieldsFor`): se regraban al contratar y al cambiar de plan.                                                   |
| `billing.payments.service.ts` | Aplica un pago **ya consultado a la API de MP** (núcleo común del webhook y de la conciliación): tenant por id del proveedor, referencia cruzada, idempotencia, solo `approved` cambia estados.                                  |
| `billing.webhook.service.ts`  | Clasifica el cuerpo, descarta repeticiones masivas, **consulta el pago a MP** y lo aplica. El cuerpo nunca es la fuente del estado.                                                                                              |
| `billing.checkout.service.ts` | `POST /billing/checkout` (alta, regularización, upgrade prorrateado, cambios programados) y `cancelPending`. El precio sale de `PlanPrice`; el tenant, de la sesión.                                                             |
| `billing.charges.ts`          | Pagos únicos (D43): crea la preferencia de Checkout Pro de un `Charge`, vence su link y arma el DTO (el link solo sale con el cobro `pending` y vigente según el `Clock`).                                                       |
| `billing.setup.service.ts`    | Backoffice: genera, bonifica y lista el cobro de configuración (superadmin, D26; `AuditLog` sin texto libre).                                                                                                                    |
| `billing.pending.service.ts`  | Lo pendiente en Mercado Pago: pagos de cobros, vencimiento de links, preaprobaciones pendientes o canceladas y reintento del monto tras un upgrade. Lo usan el cron `billing-pending-poll` y el webhook de preaprobaciones.      |
| `billing.panel.service.ts`    | `GET /billing/subscription` (con `setup`, `pendingCharges`, `pendingBillingCycle`), `/billing/payments`, `/billing/plans` (con precios por ciclo y aranceles), `/billing/charges` y `/billing/overview` (D45, bonificadas) (P8). |
| `billing.routes.ts`           | Rutas del panel (dueño y admin, exentas del bloqueo por falta de pago) y `POST /api/v1/webhooks/mercadopago` (superficie `webhook`, verificación de `x-signature`).                                                              |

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
| `GET /admin/plans`                                         | superadmin    | Planes con `id`, `setupListAmount` **y** `setupCallAmount` y precios por ciclo (`AdminPlanListResponseSchema`): es de donde el backoffice toma el `planId` del cobro de configuración. El precio «en llamada» **no** sale nunca por `GET /billing/plans` (panel). Dueño/agente de un tenant: 403; sin sesión: 401.                                           |
| `GET /billing/charges`                                     | dueño y admin | Cobros propios (es lo que ve P8 antes de que exista la suscripción: `GET /billing/subscription` sigue siendo 404 hasta el primer pago).                                                                                                                                                                                                                      |
| `DELETE /billing/pending-change`                           | dueño y admin | Cancela el prorrateo (vence su link) o el cambio programado/regularización (cancela la preaprobación pendiente). 404 si no hay. Respuesta `{ canceled: "proration" \| "subscription" }` (`CancelPendingChangeResponseSchema`).                                                                                                                               |
| `POST /billing/checkout` `{planSlug, billingCycle?}`       | dueño y admin | Ver reglas. Respuesta `CheckoutResultDto` (`subscription`, `proration`, `scheduled`, `applied`).                                                                                                                                                                                                                                                             |

### Reglas del checkout

- **Alta** (sin suscripción confirmada): exige configuración `paid`/`waived` (409 `SETUP_REQUIRED`); preaprobación con la frecuencia del ciclo y el precio de `PlanPrice`.
- **Regularizar** (`past_due`, `blocked` o período ya vencido): cualquier plan y ciclo vendible (D24.6), sin exigir la configuración.
- **Al día** (`classifyPlanChange`): mismo plan y ciclo = 409; **upgrade** = `computeProration` con el precio del plan nuevo en el ciclo **actual**, el `priceSnapshot` actual, el período (`billingPeriodStart`/`currentPeriodEnd`) y el día del tenant con el `Clock`; `>= MIN_CHARGE_AMOUNT` crea un `Charge` + preferencia de 48 h (`proration`), por debajo rige ya (`applied`) y se empuja el monto a MP. Un resultado que no sea un entero finito `>= 0` es un error del servidor, **nunca** un upgrade gratis. **Downgrade o cambio de ciclo** = preaprobación nueva desde el día siguiente al fin del período (`scheduled`). **Upgrade + cambio de ciclo** = 422 (un cambio por vez). Con un prorrateo o un cambio programado pendiente = 409 `PENDING_CHANGE_EXISTS` (se cancela con `DELETE /billing/pending-change`; «el mismo plan» sigue siendo 409 `CONFLICT`). Regularizar con un prorrateo **vivo** tambien es 409 (un prorrateo vencido que el cron aun no cerro no bloquea).
- Al acreditarse el prorrateo cambian plan, features y `priceSnapshot` (=`Charge.targetAmount`) en el acto y `Subscription.providerAmountTarget` queda puesto hasta que `PUT /preapproval/{id}` responda (inmediato, y luego el cron: idempotente, reintentable; ver "Marca del monto"). **Desvío (aprobado):** no hay un tipo de job nuevo en `OUTBOX_JOB_TYPES` (vive en `packages/shared`), así que el reintento usa esa marca durable en lugar de una fila de outbox.

### Aplicación de pagos `chg:`

`applyProviderPayment` despacha por `external_reference`: `chg:<uuid>` ubica el tenant **por el cobro** (lectura puntual de `system`), nunca por el pago. Solo `approved` cambia estados. Se retiene (`:held`, sin efectos, con alerta de devolución manual en `ErrorLog`) un aprobado con: monto o moneda distintos (exacto), cobro no `pending` (pagado, vencido, cancelado, bonificado), pago iniciado **después** del vencimiento del link, tenant cancelado/purgado, configuración ya cerrada por otro cobro, o prorrateo desactualizado (cambió el plan/ciclo). Un ticket pagado **antes** del vencimiento y acreditado después sí se aplica mientras el cobro siga `pending`. Un pago con preaprobación y referencia `chg:`, o un cobro desconocido aprobado, es anomalía sin efectos. Idempotencia por `(provider, providerPaymentId)` + `appliedKey`, con el `Charge` bloqueado (`FOR UPDATE`).

### `ChargeDto.paymentInProgress`

`true` en un cobro `pending` que tiene un `Payment` registrado en estado `pending` (lo que Mercado Pago informa como `pending` o `in_process`: un ticket de Rapipago o Pago Fácil sin acreditar). No hay un campo nuevo en la base: el webhook y el cron `billing-pending-poll` ya registran los pagos no aprobados **sin aplicar nada**; cuando el pago se aprueba (el cobro pasa a `paid`), se rechaza o se cancela, deja de contar. Solo se informa con el cobro `pending` (`false` si no hay pago en curso); en cualquier otro estado se omite. Sale en `GET /billing/charges`, `GET /billing/subscription` (`setup.charge` y `pendingCharges`) y `GET /admin/tenants/:id/charges` (`chargesWithPendingPayment`, lectura acotada por `tenantId`).

### Cron `billing-pending-poll` (cada `WORKER_BILLING_PENDING_POLL_INTERVAL_MS`, 10 min)

`system` solo lista tenants; por tenant y en su transacción: busca los pagos de sus cobros `pending` (`chg:`), los aplica y vence los links vencidos (salvo un pago `pending` en MP: espera `pendingPaymentGraceDays` = 14); descarta preaprobaciones pendientes dadas de baja y aplica el pago de las autorizadas; reintenta el monto de la preaprobación. Con 2 réplicas lo protege el advisory lock de `cronTask`. La conciliación diaria incluye los `chg:` no cerrados por un pago.

### Orden de locks (evita 40P01)

Toda transaccion que toca mas de una de estas filas las bloquea (`FOR UPDATE`) **siempre en este orden**:

1. `Tenant` (solo `setup` lo bloquea, con `FOR NO KEY UPDATE`: el INSERT de un `Payment` toma `FOR KEY SHARE` sobre el tenant y con `FOR UPDATE` se interbloqueaba con el webhook; y nada lo bloquea despues de una `Subscription` o un `Charge`; el ciclo L11 cambia `Tenant.status` con la suscripcion ya bloqueada, por eso el checkout **no** bloquea el tenant).
2. `Subscription` del tenant.
3. `Charge` de prorrateo pendiente.
4. `Charge` de configuracion (`setup`).

Quien lo cumple: `checkout` (suscripcion y despues el prorrateo pendiente, **antes** de llamar a Mercado Pago), `cancelPending` (idem), `applyChargeInTenant` (un `chg:` de prorrateo se identifica sin bloquear y, si lo es, bloquea la suscripcion antes que el cobro; el de configuracion solo bloquea su cobro) y `applyInTenant` (solo la suscripcion). `setup.create` y `setup.waive` bloquean el tenant y los `Charge` de configuracion **pendientes** en una sentencia aparte de la lectura de todos los de configuracion: con el rol del superadmin `SELECT ... FOR UPDATE` solo devuelve filas que tambien pasen su politica de UPDATE (solo `pending`), y la lectura posterior (otra sentencia, READ COMMITTED) ve lo que un webhook confirmo mientras se esperaba el bloqueo. Cada `UPDATE` de estado verifica que afecto una fila antes de auditar o crear nada.

Llamadas a Mercado Pago: las que crean un link o una preaprobacion se hacen **con los bloqueos ya tomados**; si el guardado falla despues, el link se vence (`expireChargePreference`) o la preaprobacion se cancela (mejor esfuerzo). Un alta simultanea (dos checkouts sin fila `Subscription`) pierde el `UNIQUE (tenantId)`: 409 `CONFLICT` y se cancela la preaprobacion huerfana.

### Marca del monto de la preaprobacion (`providerAmountTarget`)

Tras un upgrade, `Subscription.providerAmountTarget` guarda el monto que la preaprobacion debe tener en Mercado Pago (no hay un job de outbox: es una marca durable que reintenta el cron `billing-pending-poll`; decision aprobada). Junto a ella (migracion 056) viven `providerAmountPrevious` (el monto con que se cobraba hasta ahora) y `providerAmountTargetSince` (desde cuando esta puesta). Reglas:

- **Ventana del monto previo:** mientras la marca este activa, un pago `sub:` se acepta por `priceSnapshot`, por `providerAmountPrevious` **o** por cualquiera de `providerAmountPushed` (migracion 058: cada monto que un `PUT /preapproval` empujo o estaba por empujar desde la marca; se registra de forma durable **antes** de llamar a Mercado Pago). Asi, con dos upgrades seguidos y el PUT del primero en vuelo, el cobro por el monto de ese PUT se acepta. Es el conjunto mas estricto posible: solo montos que Mercado Pago pudo haber cobrado. Sin marca, o en un cambio pendiente, solo vale el monto esperado. Un tercer monto sigue siendo `amount_mismatch`.
- **Tope temporal:** pasados `PROVIDER_AMOUNT_PREVIOUS_MAX_DAYS` (14) desde `providerAmountTargetSince`, el previo y los empujados dejan de valer: el pago se registra **retenido** (`:held`, sin efectos) con la alerta `BillingAmountMismatch` (texto fijo). Sigue valiendo `priceSnapshot`.
- **No se intenta el PUT** si `providerCancelledAt` esta puesto, o si `GET /preapproval/{id}` no devuelve `authorized` (pausada, cancelada, pendiente o desconocida): el cron lo reintenta cuando vuelva a estarlo. Un rechazo definitivo del PUT alerta en cada intento.
- **Se limpia** (las cuatro columnas) al sincronizar, o cuando una preaprobacion nueva pasa a ser la vigente. Una segunda marca antes de sincronizar conserva el previo y la fecha mas viejos.

### Alertas de `ErrorLog` de facturacion (texto fijo, sin ids, montos ni datos del pagador)

| `errorType`                         | Cuando                                                                                                                                            |
| ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `BillingProviderAmountSyncRejected` | Mercado Pago rechazo el `PUT /preapproval` del monto (cada intento del cron).                                                                     |
| `BillingProviderAmountSyncStale`    | La marca del monto lleva mas de `AMOUNT_SYNC_STALE_HOURS` (24 h) sin sincronizar (tambien si no se puede intentar el PUT).                        |
| `BillingPaymentReversed`            | Un pago llega `refunded` o `charged_back` (o aprobado con devolucion: `transaction_amount_refunded > 0` se informa `refunded`): solo se registra. |
| `BillingChargeClosed` y las demas   | Ver "Aplicacion de pagos `chg:`" y `ANOMALY_MESSAGES` en `billing.payments.service.ts`.                                                           |

### Webhook: pago que Mercado Pago aun no devuelve

Un `data.id` con firma valida cuyo `GET` da 404 responde **503** (Mercado Pago reintenta) mientras la notificacion firmada tenga menos de `WEBHOOK_PAYMENT_NOT_FOUND_RETRY_MINUTES` (3 min, con el `Clock` inyectado y el `ts` de la firma); despues, 200 `unmatched`. Es menor que la tolerancia de la firma (5 min) a proposito: una notificacion mas vieja ya se rechazo con 401.

### `Payment` solo lo escribe quien aplica pagos (migracion 059)

Las politicas de `Payment` dejan **SELECT** al contexto de tenant, pero **INSERT y UPDATE** exigen ademas `app.payment_writer = 'on'`, que fija unicamente `withPaymentWriterContext` (`shared/tenancy`), usado por `applyProviderPayment` (webhook y cron) al aplicar un pago ya consultado a la API de Mercado Pago. Un request del panel (middleware o `withTenantContext`) no puede insertar ni modificar un pago: ni `approved` ni `status`/`appliedKey`/`amount`. Test: `billing-charge.iso.test.ts`.

**Limite (riesgo aceptado):** el webhook, el cron y el request usan el mismo rol de base de datos (`app`) y cualquier sentencia de la sesion puede fijar un GUC con `set_config`. La barrera frena un bug del codigo de un request y obliga a que escribir un pago sea deliberado; no frena a un atacante con ejecucion arbitraria de SQL como `app` (que igualmente podria fijar `app.tenant_id`). Separar el webhook en un rol de base de datos propio (otra credencial y otra conexion) queda como mejora futura.

### Defensa en la base (migracion 057)

`charge_guard` exige un `Payment` aprobado, no retenido (`appliedKey` sin `:held`), del mismo tenant, cobro, monto y moneda para pasar un `Charge` a `paid`; `charge_insert_guard` obliga a que un prorrateo insertado por el tenant cuadre con `PlanPrice` y su suscripcion (plan distinto, ciclo igual, objetivo = precio de lista, `MIN_CHARGE_AMOUNT <= monto <= diferencia de precios`). El monto **exacto** del prorrateo no se verifica en SQL: depende del dia de hoy del tenant (reloj inyectado y zona horaria); lo fija la API, es inmutable y se compara exacto contra el pago.

### Revision adversarial final (H1 a M9)

- **H1 · prorrateo tras renovarse el periodo.** `Charge.referencePeriodEnd` (migracion 060, solo prorrateos, inmutable) guarda el `currentPeriodEnd` vigente al crearlo. Si al acreditarse el pago el periodo de la suscripcion ya avanzo, el pago queda **retenido** (`charge_stale`, `BillingChargeStale`): la diferencia se calculo para el periodo viejo y no puede cubrir el nuevo. Ademas el link del prorrateo vence a `min(48 h, fin del periodo vigente en la zona del tenant)`. Un prorrateo anterior a la 060 (`NULL`) no se compara.
- **H2 · pago aprobado que no se ubica.** Un pago `approved` que no se ubica (sin referencia ni preaprobacion, preaprobacion que ninguna suscripcion conoce, o reemplazada entre la busqueda y la aplicacion) queda con `BillingPaymentUnmatched` (texto fijo; el mensaje lleva solo los **ultimos 4 caracteres** del id del pago para ubicarlo en Mercado Pago, nunca el id completo, el monto ni datos del pagador). El resultado lleva `anomaly: "payment_unmatched"` y la conciliacion lo suma a `summary.alerts` (ademas de `unmatched`). Un pago no aprobado que no se ubica no alerta. **No se registra en una tabla de pagos huerfanos:** una tabla global escrita por `system` ampliaria D20 (hoy `system` solo lista `Tenant`/`Subscription` y hace lecturas puntuales) y exige una decision nueva y una politica nueva en el catalogo de aislamiento; queda como propuesta. Un `data.id` que Mercado Pago ya no devuelve (404 pasada la ventana) sigue siendo `unmatched` sin alerta: no hay datos del pago para describirlo.
- **H3 · doble cobro al programar un cambio.** Cuando la preaprobacion del cambio programado (downgrade o cambio de periodo) queda `authorized` (webhook `subscription_preapproval` o el cron `billing-pending-poll`), la vigente se **cancela en Mercado Pago** (se consulta antes: una ya cancelada no se vuelve a cancelar; si falla, `BillingSupersededCancelFailed` y el cron reintenta en cada pasada). El periodo ya pagado sigue por tiempo (D24.3). **No se fija `auto_recurring.end_date`** en la vigente al programar: si el titular nunca autoriza la nueva, la vigente dejaria de cobrar y la inmobiliaria se quedaria sin facturacion; ademas el soporte de ese campo en `PUT /preapproval` esta sin verificar. **Debe validarse en el sandbox:** que cancelar la vigente no corte el periodo pagado y que la nueva cobre el primer dia.
- **M4 · mediacion.** Un pago ya `approved` nunca retrocede a `pending` (en Mercado Pago eso es `in_mediation`): se conserva y avisa `BillingPaymentInMediation`. `charge_closed` no se reevalua contra el pago que cerro el cobro (se reconoce por `Charge.paidAt` = fecha de aprobacion del pago).
- **M5 · cobros cerrados.** Al pasar un cobro a `paid` se vence su preferencia en Mercado Pago (mejor esfuerzo). La conciliacion diaria tambien consulta los cobros `paid` y `waived` de la ventana: un segundo pago aprobado sobre uno ya cerrado queda retenido y alertado aunque su webhook se haya perdido.
- **M6.** `Payment.amount` y `currency` se actualizan junto con el estado (antes un pago registrado `pending` por otro monto y aprobado despues chocaba para siempre con `charge_guard`).
- **M7 · `MP_COLLECTOR_ID`.** Variable opcional (id numerico de la cuenta vendedora). Con ella, un pago de `/v1/payments` (consulta y busqueda) solo se acepta si `collector_id` coincide y `operation_type` es `regular_payment` o `recurring_payment`; si no, no se aplica y avisa `BillingPaymentForeign` (texto fijo). No alcanza a `/authorized_payments`, cuyo cuerpo no trae esos campos. **Decision:** es opcional (no hace fallar el arranque, para no tumbar un despliegue que todavia no la tiene); en produccion el arranque de la API avisa si falta. Conviene cargarla en el checklist de produccion. Hay que confirmar contra el sandbox los valores reales de `operation_type`.
- **M9.** La clave de idempotencia de `createSubscription` suma un nonce de la fila (su ultima modificacion y la preaprobacion pendiente): tras cancelar el cambio pendiente, pedir lo mismo en la misma hora crea una preaprobacion nueva.

### Residuales de la verificacion final

- **Eco de la baja de la vigente (H3).** Antes de pedir la cancelacion de la preaprobacion reemplazada, la API la recuerda en `Subscription.supersededProviderSubscriptionId` (migracion 061, condicional a que siga siendo la vigente). El webhook `cancelled` de ese id no marca `providerCancelledAt`, no emite `BillingProviderSubscriptionCancelled` y no bloquea la sincronizacion del monto. Funciona en los dos ordenes: si el eco llega con la fila aun apuntando a la vigente, `handlePreapproval` lo ignora por la marca; si llega despues de que la nueva paso a ser la vigente, ningun registro lo ubica (la busqueda es por la vigente o la pendiente) y se ignora. Una baja REAL de Mercado Pago de la vigente sigue marcando y alertando.
- **Sin ninguna preaprobacion activa.** Si despues de cancelar la vigente se cancela la nueva (webhook `cancelled`, el cron la ve `cancelled` o ausente, o el titular usa `DELETE /billing/pending-change`), la fila queda con la vigente ya cancelada y sin cambio pendiente. La API **no rearma el cobro** (no esta en D43): emite `BillingNoActiveProviderSubscription` (texto fijo; en el webhook al instante y, en cualquier camino, en cada pasada del cron mientras dure el estado; el registro de errores agrupa). El panel deja `nextCharge: null` (no promete un proximo cobro automatico) y al terminar el periodo rige la mora (D43.7: `past_due`, aviso, bloqueo) hasta que el titular regulariza con un checkout nuevo (cualquier plan y ciclo).
- **Prorrateo legado (`referencePeriodEnd` NULL).** Un prorrateo creado antes de la 060 no se compara con el periodo (no hay referencia): se aplica como antes, aunque el periodo se haya renovado. La ventana residual es la del propio link: el prorrateo vence a las 48 h de creado como maximo (y el pago debe haberse iniciado antes del vencimiento, `charge_closed` si no), y con el tiempo ya no quedan prorrateos legados pendientes.
- **`MP_COLLECTOR_ID` con un `operation_type` no listado.** El cliente real descarta el pago (como si Mercado Pago no lo devolviera) y avisa `BillingPaymentForeign`; el webhook lo trata como un pago que Mercado Pago aun no devuelve: 503 durante `WEBHOOK_PAYMENT_NOT_FOUND_RETRY_MINUTES` desde el `ts` firmado y despues 200 `unmatched`. Nunca se registra ni se aplica.

### Deuda registrada

Hallazgos de la revision adversarial que **no se implementaron** en esta pasada (M8, M10, M11 y M12):

| Id  | Estado    | Descripcion                                                                                                                                                                                                                                                                                                                                                                                          |
| --- | --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| M8  | pendiente | Las alertas de pagos retenidos no llevan el id del pago y el `ErrorLog` agrupa por huella: el operador sabe el tenant pero no que pago devolver, y el panel del tenant muestra `approved` para un pago retenido. Propuesta: listado de retenidos en el backoffice (`tenantId`, `providerPaymentId`, monto; sin datos personales) y mostrar el pago retenido como "en revision" en el DTO del tenant. |
| M10 | pendiente | Un reembolso o contracargo posterior solo alerta (`BillingPaymentReversed`): una configuracion pagada y luego contracargada deja el alta habilitada. Aceptado con alerta; opcionalmente marcar el cobro.                                                                                                                                                                                             |
| M11 | pendiente | Bordes de calendario: en dias 29-31 y anos bisiestos `billingPeriodStart` se desvia unos 3 dias y el prorrateo queda algo menor (3-10 % de la diferencia); con un tenant al oeste de Argentina `cycleEnd(paidDay)` puede acortar el periodo 1 dia. Aceptado; mejora: calcular con el inicio real guardado.                                                                                           |
| M12 | pendiente | El `type` del cuerpo del webhook no esta firmado (la firma cubre `data.id`, `request-id` y `ts`): quien capture una notificacion valida puede cambiarle el `type` durante 5 minutos. Dano minimo porque la consulta la hace nuestro token. Aceptado y documentado.                                                                                                                                   |

## Migraciones

Una migración que ya pudo aplicarse (en cualquier entorno) **no se reescribe**: todo cambio posterior va en una migración nueva (p. ej. la `030-data-export-safeguards` sobre la 028 y la 029). Las 026 a 029 aún no están en `main`, pero desde su integración rigen igual.

## Exportación a pedido (M8-04, D24 y **D25**)

Rutas de `src/modules/export`: `POST /admin/tenants/:id/export` (202), `GET .../exports/:exportId` y **`POST .../exports/:exportId/download`** (con `{ "code": "<TOTP>" }`). Salvaguardas de D25:

- 2FA del superadmin en **cada** descarga (paso TOTP mayor que el último usado; intentos limitados; el fallo deja `AuditLog` `export.download_denied` sin el código); URL firmada de 15 minutos; **máximo 3 descargas por pedido** (`DataExport.downloadCount`, UPDATE condicional y atómico); **un pedido activo por tenant** (índice único parcial); archivo 7 días; pedidos `failed` o colgados (`requested`/`processing` hace más de 24 h) se pasan a `failed` y su archivo se borra (último intento fallido del handler, o el cron `billing-lifecycle`; `fileDeletedAt` marca el borrado confirmado).
- `AuditLog` con el `tenantId` exportado en `after` (es un id) y quién pidió o descargó; `admin_alert` a `ADMIN_ALERT_EMAIL` en cada solicitud y cada descarga (job del tenant exportado, solo `exportId` y el evento).
- El superadmin solo puede **contar** una descarga: política `superadmin_audit_update` + disparador `DataExport_superadmin_guard` (migración 030).

## Deuda y pedidos abiertos

- **D43, `mp:sandbox-check`:** aborta si el token no es de una cuenta de prueba (`GET /users/me`: etiqueta `test_user` o `nickname` que empieza con `TEST`; esa senal **no se verifico** contra la API real) y, con `MP_CHECK_MIN_AMOUNT=1`, comprueba el minimo cobrable.
- **D43, sin verificar contra el sandbox real de Mercado Pago:** los cuerpos de `POST /checkout/preferences`, `PUT /checkout/preferences/{id}` (vencer), `PUT /preapproval/{id}` (monto) y `notification_url` en `/preapproval`; el formato de fechas (`+00:00`); si `date_of_expiration` es aceptado; y el mínimo real (`MIN_CHARGE_AMOUNT` es provisorio). Para probarlo: `pnpm --filter @smartprop/api run mp:sandbox-check` (manual, lee `apps/api/.env.sandbox.local`, no corre en CI).
- **D43, avisos por email:** no hay plantilla de «configuración pagada» ni «link por vencer» (las plantillas de `BillingEmailPayload` viven en `packages/shared`). Pendiente de contrato.
- **D43, contrato:** `providerCancelledAt` no se expone al panel. «Upgrade + cambio de ciclo en un paso» sigue siendo `VALIDATION_ERROR` 422.
- **D43.8:** si el sandbox muestra que las notificaciones de preaprobaciones llegan sin firma, las cubre el cron; no se abrió ningún camino sin firma.
- La baja de una preaprobación vigente por MP solo se detecta por webhook (no hay consulta periódica de la vigente).

- **Anonimización a los 180 días: NO implementada.** La purga (`canceled -> purged`) solo cambia `Tenant.status`; los datos personales del tenant siguen en la base. Pedido: tarea propia (qué tablas se anonimizan y cómo; D24).
- **Cloudinary `raw/download` con `expires_at`:** la URL firmada del archivo de exportación se armó según la documentación, **sin verificarla contra una cuenta real** (¿acepta `expires_at` y la firma que usamos?). Pedido: verificarlo con una cuenta de prueba antes de salir a producción. Tampoco se verificaron contra un sandbox las formas reales de la API de Mercado Pago.
- El 2FA de la descarga usa su propio límite de intentos y **no** suma al contador de bloqueo acumulado de D21.1 (login).
- El correo `export_ready` al tenant no lleva enlace: la entrega del archivo al titular es manual (D25.3).

## Inmobiliarias bonificadas: `GET /billing/overview` (D45)

Una inmobiliaria está **bonificada** cuando `Tenant.status = 'active'` y no tiene suscripción confirmada con Mercado Pago (sin fila `Subscription`, o con `providerSubscriptionId` nulo). Se deriva de los datos (`isComplimentaryTenant`, en `packages/shared`): no hay columna, migración ni acción nueva. `provisioning` sin suscripción **no** es bonificada (sigue viendo «Contratar un plan»); tampoco `past_due`, `blocked`, `site_suspended` ni `canceled`.

`GET /billing/overview` (dueño y admin, exenta del bloqueo por falta de pago, mismo límite de lectura que el resto) responde **siempre 200** con `BillingOverviewDto`: `{ complimentary: boolean, plan: { slug, name } | null }`. `plan` solo viene si es bonificada **y** tiene `Subscription` (nulo si no, o si no es bonificada). Nunca trae precio, montos ni ids del proveedor. Es una lectura nueva (_expand/contract_): `GET /billing/subscription` conserva su forma y su 404 para todos, y las rutas de cobro (`/billing/checkout`, `/billing/pending-change`, configuración) no cambian sus reglas: el panel deja de ofrecerlas a una bonificada, la API no las abre ni las cierra por esto. Lee solo el tenant del contexto (RLS + guard del ORM).

## Fuera de este módulo

La interfaz del backoffice (M9) y el panel (P8).
