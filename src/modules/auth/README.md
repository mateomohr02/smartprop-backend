# Modulo `auth` (y `user`) — contrato para `apps/smartprop` (tarea M1-08)

La API **no** guarda sesion en el navegador: el que habla con ella es el **servidor de SmartProp**
(`apps/smartprop`, server actions / route handlers), nunca el JavaScript del navegador. Los tokens viajan en
cookies `httpOnly`; no hay tokens en el cuerpo de ninguna respuesta (nada que guardar en `localStorage`).

## Cookies

La API las fija con `Set-Cookie` en sus respuestas. Todas: `HttpOnly; Secure; SameSite=Lax`.

| Cookie       | Contenido                      | `Max-Age`                                  | `Path` (en la API)       | Quien la manda a la API             |
| ------------ | ------------------------------ | ------------------------------------------ | ------------------------ | ----------------------------------- |
| `sp_access`  | JWT de acceso (HS256)          | 900 s (15 min)                             | `/`                      | `Authorization: Bearer <valor>`     |
| `sp_refresh` | refresh token opaco (256 bits) | segun la sesion (≤ 30 dias)                | `/api/v1/auth`           | header `Cookie: sp_refresh=<valor>` |
| `sp_2fa`     | desafio de 2FA del superadmin  | 300 s (`TWO_FACTOR_CHALLENGE_TTL_SECONDS`) | `/api/v1/auth/login/2fa` | header `Cookie: sp_2fa=<valor>`     |

### Lo que tiene que hacer el servidor de SmartProp

1. Llamar a la API **de servidor a servidor** (sin cabecera `Origin`; si se manda `Origin`, tiene que estar en
   `CORS_ORIGINS` o el pedido a `/auth/login/2fa`, `/auth/refresh` y `/auth/logout` responde 403).
2. Tomar los `Set-Cookie` de la respuesta de la API, leer `name`, `value` y `Max-Age`, y **volver a fijarlos**
   en la respuesta al navegador con las mismas banderas (`HttpOnly; Secure; SameSite=Lax`) pero con el
   `Path` y el dominio de **SmartProp** (el `Path` de la API no aplica en el dominio del panel). Una cookie con
   `Max-Age=0` se borra.
3. En cada llamada autenticada (`/api/v1/**` salvo `/auth/**`): leer `sp_access` y mandar
   `Authorization: Bearer <sp_access>`. **No** reenviar ninguna cookie a esas rutas.
4. Si la API responde **401** a una llamada autenticada: llamar a `POST /auth/refresh` mandando
   `Cookie: sp_refresh=<valor>`, volver a fijar las cookies nuevas y repetir la llamada **una** vez. Si el
   refresh da 401 **con** `Set-Cookie` de borrado (`Max-Age=0` para `sp_access` y `sp_refresh`), la sesion
   termino (o se detecto reutilizacion): borrar las cookies y llevar al login.
   **Carrera de dos refresh simultaneos (M1):** si el refresh da 401 **sin ningun `Set-Cookie`**, otro pedido
   del mismo navegador acaba de rotar el token (ventana de gracia, 10 s por defecto,
   `REFRESH_REUSE_GRACE_SECONDS`). La sesion sigue viva: NO borrar las cookies ni llevar al login; releer las
   cookies que dejo el pedido ganador y repetir la llamada una vez. Conviene serializar los refresh por
   navegador en el servidor de SmartProp para que casi no ocurra.
5. **IP real del visitante.** Detras del servidor de SmartProp todas las visitas llegan con la IP de ese
   servidor, y los limites por IP (login, 2FA, recuperacion, invitacion, refresh) se agotarian para toda la
   plataforma. En **cada** llamada a `/api/v1/auth/**` (y a `/api/v1/**` del panel y del admin) el servidor de
   SmartProp agrega tres headers:

   | Header            | Valor                                                                |
   | ----------------- | -------------------------------------------------------------------- |
   | `X-SP-Client-Ip`  | IP del visitante (v4 o v6, sin puerto)                               |
   | `X-SP-Client-Ts`  | epoch en **segundos** (UTC)                                          |
   | `X-SP-Client-Sig` | `hex(HMAC-SHA256(SMARTPROP_SERVER_SECRET, `${ip}\n${ts}`))` (64 hex) |

   La API los acepta con ventana de +-60 s y comparacion en tiempo constante; si faltan, estan vencidos o no
   validan, los **ignora sin error** y usa la IP de la conexion. `SMARTPROP_SERVER_SECRET` (>= 32 caracteres) es
   una clave propia, distinta de las del JWT, del cifrado y de los sitios; rota con
   `SMARTPROP_SERVER_SECRET_PREVIOUS` (la API verifica con las dos, firmar siempre con la vigente). La IP solo
   alimenta la clave del rate limit (se guarda hasheada; nunca se loguea). Referencia de la firma:
   `signClientIp` en `apps/api/src/shared/http/client-ip.ts`.

6. Si la API responde **401** a `POST /auth/login/2fa` **con** `Set-Cookie: sp_2fa=...`, el codigo era
   incorrecto: el desafio usado ya no sirve y esa cookie es el de reintento (volver a fijarla). Sin esa cookie
   (con `Max-Age=0`) hay que volver a pedir la contraseña.
7. `403 SUBSCRIPTION_BLOCKED` lleva a la pantalla de pago (el login con el tenant bloqueado **si** entra: el
   estado viaja en `session.tenant.status`).

## Endpoints (`/api/v1/auth`, sin `Authorization`)

Todas las respuestas usan el sobre `{ status, data, message? }` / `{ status, message, code?, errors? }`.

| Ruta                       | Cuerpo (`@smartprop/shared`)           | Respuesta `data`                                                                                   | Cookies que fija                         |
| -------------------------- | -------------------------------------- | -------------------------------------------------------------------------------------------------- | ---------------------------------------- |
| `POST /login`              | `LoginSchema`                          | `LoginResponse`: `{ requiresTwoFactor:false, redirectTo, session }` o `{ requiresTwoFactor:true }` | `sp_access`+`sp_refresh` (o `sp_2fa`)    |
| `POST /login/2fa`          | `TotpVerifySchema` (+ cookie `sp_2fa`) | `LoginSuccess` (`redirectTo: "/admin"`)                                                            | `sp_access`+`sp_refresh`; borra `sp_2fa` |
| `POST /refresh`            | — (cookie `sp_refresh`)                | `RefreshResponse`: `{ session }`                                                                   | `sp_access`+`sp_refresh` nuevos          |
| `POST /logout`             | — (cookie `sp_refresh`)                | `null` (siempre 200)                                                                               | borra las tres                           |
| `POST /invitations/accept` | `AcceptInvitationSchema`               | `null` (201; no abre sesion: despues se hace login)                                                | —                                        |
| `POST /password/forgot`    | `ForgotPasswordSchema`                 | `{ accepted: true }` + `FORGOT_PASSWORD_MESSAGE` (siempre 200)                                     | —                                        |
| `POST /password/reset`     | `PasswordResetSchema`                  | `null` (200; cierra todas las sesiones)                                                            | —                                        |

Errores relevantes: `401 UNAUTHORIZED` (credenciales / codigo / sesion invalidos: mensaje unico), `422
VALIDATION_ERROR` (cuerpo, o token de invitacion / recuperacion no valido, vencido o ya usado), `429
RATE_LIMITED` + `Retry-After` (bloqueo temporal del login: 10 intentos por email en una ventana deslizante de 15 min; o bloqueo del 2FA),
`409 CONFLICT` (email que ya tiene cuenta al aceptar una invitacion; ver abajo).

Contraseñas (aceptar invitacion y restablecer): **hasta 72 bytes en UTF-8** (no caracteres: una `ñ` ocupa 2 bytes
y un emoji 4). Mas largas dan `422` sobre el campo `password`; bcrypt las truncaria en silencio. Un login con
una contraseña de mas de 72 bytes da el `401` generico.

**Rate limit de ventana deslizante (D21.2).** El limitador compartido (login, 2FA, invitaciones, IP...) usa un
contador **ponderado de dos ventanas** sobre `LoginRateLimit`: `peso = actual + anterior × (1 − transcurrido /
ventana)` y se acepta si `peso ≤ limite` (se cuenta tambien el intento que se evalua). Las ventanas estan alineadas
al reloj, asi que la anterior es la fila `windowStart − ventana` (sin migracion). El borde de ventana ya no da hasta
`2×limite − 1` intentos seguidos. `Retry-After` es **exacto**: segundos hasta el primer instante en que un pedido
nuevo (que tambien suma 1) entraria sin otro trafico de por medio, minimo 1 y **sin tope** (puede superar una ventana). Los
intentos rechazados tambien cuentan (acotado en `limite + 1`), asi que tras un bloqueo la espera exacta puede ser
mayor que una ventana (p. ej. 1064 s con 11 intentos al inicio de una ventana de 900 s); el header dice esa
espera real. Es exacto respecto del **estado guardado** (contadores acotados en `limite + 1`): a `r` segundos
entra y a `r − 1` no, si nadie mas consume. La limpieza (24 h) debe
mantenerse por encima de dos ventanas.

### Inicio de sesión con Google (D28)

Opcional: sin `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` y `GOOGLE_REDIRECT_URI` (más `APP_BASE_URL`) la función está apagada: `GET /auth/providers` dice `{ google: false }` y el inicio, el callback y el intercambio responden `404`. El panel muestra el botón solo si `providers` dice `true`.

| Ruta                         | Quién la llama                           | Qué hace                                                                                                                                                                                                                                                                             |
| ---------------------------- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `GET /auth/providers`        | el servidor del panel (render del login) | `{ google: boolean }`. Nada más: ni client id ni secretos.                                                                                                                                                                                                                           |
| `GET /auth/google/start`     | el **navegador** (enlace del botón)      | `302` a Google con `state`, `nonce` y PKCE S256 (authorization code, `scope=openid email`). Exige `bh` (SHA-256 base64url, 43 caracteres) o redirige al fallo. Cookie `sp_google` (`state.nonce.verifier.bh`, `HttpOnly; Secure; SameSite=Lax`, `Path=/api/v1/auth/google`, 10 min). |
| `GET /auth/google/callback`  | el **navegador** (redirección de Google) | Valida cookie y `state`, canjea el código, valida el `id_token` (firma con el JWKS de Google, `iss`, `aud`, `exp`, `nonce`, `email_verified`), busca la cuenta con `auth_lookup_user_by_email`, vincula o verifica el `sub` y redirige.                                              |
| `POST /auth/google/exchange` | el **servidor** del panel (sin `Origin`) | Canjea el ticket (`{ ticket, binding }`) por la sesión: misma respuesta que el 2FA (`LoginSuccess`) y las mismas cookies `sp_access` y `sp_refresh`. `401` genérico si el ticket no sirve.                                                                                           |

- **Por qué hay un ticket.** El callback lo visita el navegador en el dominio de la API, pero las cookies del panel las fija el servidor del panel en SU dominio. Entonces el callback no abre la sesión: redirige a `${APP_BASE_URL}/smartprop/sesion/google?ticket=<ticket>` y el servidor del panel lo canjea. El ticket es un valor firmado (`<userId>.<tenantId>.<exp>.<nonce>.<bh>.<firma>`, clave derivada con su propia etiqueta de dominio), vence en 60 s (`GOOGLE_TICKET_TTL_SECONDS`) y es de un solo uso (el nonce se consume en `LoginRateLimit`). No lleva email ni nada del perfil de Google. **Atado al navegador (anti login CSRF):** el botón apunta a `/smartprop/sesion/google/inicio` del panel, que guarda un `binding` aleatorio en la cookie httpOnly `sp_google_bind` y manda solo su hash (`bh`) a `start`; el callback copia `bh` al ticket y `exchange` compara `sha256(binding)` con el `bh` (en tiempo constante) **antes** de consumir el nonce, con el mismo 401 si no coincide.
- **Redirecciones.** El destino sale siempre de `APP_BASE_URL`: éxito `/smartprop/sesion/google?ticket=…`, cualquier fallo `/smartprop/ingresar?error=google`. Ningún parámetro del request decide a dónde se redirige.
- **Rechazos.** Cookie ausente o alterada, `state` distinto, código inválido, `id_token` inválido, email sin verificar, usuario inexistente, desactivado, superadmin, inmobiliaria `blocked` o `purged`, `sub` distinto o ya vinculado a otro usuario: el mismo resultado (el callback redirige al error genérico; el intercambio responde el mismo `401` que un login inválido). Sin alta propia y sin aceptar invitaciones.
- **Datos.** `User.googleSub` (migración 052, único por valor, `NULL` por defecto) es lo único de Google que se guarda. Ni el `id_token`, ni el email ni el `sub` van a logs, `ErrorLog`, `AuditLog` ni outbox. Auditoría: `auth.google_linked`, `auth.google_rejected` (`{ reason: "sub_mismatch" }`) y `auth.login` (`{ method: "google" }`), solo con IDs.

### Login de superadmin (L12)

1. `POST /login` con contraseña correcta → `{ requiresTwoFactor: true }` y la cookie `sp_2fa`. **Todavia no hay sesion.**
2. `POST /login/2fa` con `{ code }` y `Cookie: sp_2fa=...` → sesion (`mfa`), `redirectTo: "/admin"`.
   - **Un desafio sirve para UN intento** (lleva un nonce que se consume). Con un codigo incorrecto la respuesta
     es el `401` generico **mas** un `Set-Cookie: sp_2fa=<desafio nuevo>` para reintentar sin volver a escribir la
     contraseña; repetir un desafio ya usado da `401` (y borra la cookie).
   - Cada codigo sirve una sola vez, y el paso TOTP tiene que ser **mayor** que el ultimo aceptado
     (`User.totpLastStep`): un codigo anterior al ultimo usado tampoco sirve, aunque este en la ventana de ±1 paso.
   - Limites: 5 intentos por usuario y ventana deslizante de 5 min (`429`), y el **bloqueo progresivo y sin
     reinicio** de D21.1 sobre los fallos de codigo **acumulados** (ver abajo).
   - **Bloqueo progresivo (D21.1; reemplaza al reinicio de M1-04c).** Cada codigo incorrecto suma 1 a un contador
     por usuario **sin ventana** (no vence con los dias ni lo borra la limpieza del worker). Al llegar a **10**
     fallos acumulados: bloqueo de **1 h** (`TWO_FACTOR_LOCK_FIRST_MS`, 3.600.000). El contador **no se reinicia al
     bloquear**: sigue en o sobre 10, asi que **cualquier fallo posterior** (apenas vence la hora) bloquea **24 h**
     (`TWO_FACTOR_LOCK_REPEAT_MS`, 86.400.000), y los siguientes tambien 24 h. **Solo un 2FA exitoso vuelve el
     contador a cero** (la racha siguiente empieza otra vez en 10 fallos / 1 h). Durante un bloqueo no se mira el
     codigo (aunque sea correcto), no se cuentan fallos y la respuesta es `429` con `Retry-After` **exacto**
     (segundos hasta el fin del bloqueo, redondeado hacia arriba). El fallo que bloquea invalida el desafio sin
     entregar otro: hay que volver a escribir la contraseña. Los bloqueos se guardan como filas en
     `LoginRateLimit` (hash del usuario; `windowStart` = inicio, `attempts` = nivel: 1 primero, 2 repetido).
   - **Aviso al superadmin en cada bloqueo (D21.1).** En la misma transaccion del bloqueo se encola un `OutboxJob`
     **sin tenant** (`type: "admin_alert"`, solo INSERT bajo el contexto `superadmin`, D20) con
     `idempotencyKey = superadmin-2fa-locked:<userId>:<inicio del bloqueo en ms>` y payload
     `{ template: "superadmin_2fa_locked", userId, kind: "lock_first" | "lock_repeat" }`. Sin email, IP ni codigo.
     **El handler real existe desde M5-03** (`worker/handlers/admin-alert.handler.ts`, cierra D21.1): envia un email de
     texto plano desde el dominio de SmartProp a `ADMIN_ALERT_EMAIL` (variable del entorno del worker; nunca se lee
     un `User`) con el asunto "Bloqueo del 2FA del superadmin", el `userId` y el `kind` (`lock_first` = 1 h,
     `lock_repeat` = 24 h): solo ids y etiquetas, sin email, IP ni codigo. Si el envio falla, el runner reintenta con
     backoff y, agotados los intentos, el job queda `failed` (visible en `GET /admin/outbox?status=failed`). Sin
     handler registrado, el runner marcaria el job `failed` tras `WORKER_MAX_ATTEMPTS` intentos (`NoHandler`); no queda
     `pending` indefinidamente.
   - Queda `AuditLog` (sin tenant, solo IDs y una razon tecnica, nunca el codigo ni la contraseña):
     `auth.2fa_failed`, `auth.2fa_locked` (con `after: { level: "first" | "repeat", lockSeconds }`), `auth.2fa_succeeded`, `auth.superadmin_login` y, antes del 2FA,
     `auth.superadmin_login_failed` (contraseña incorrecta de la cuenta de superadmin).
3. Los tokens del superadmin son de la superficie `admin` (`aud: "admin"`): no sirven en el panel, y los del
   panel no sirven en `/api/v1/admin/**` (403). La sesion de superadmin lleva la marca `mfaVerifiedAt` (la
   escribe solo `login/2fa`, la heredan las rotaciones): `refresh` y `authenticate` la exigen.

## Usuarios (panel, `Authorization: Bearer`)

| Ruta                                 | Roles               | Cuerpo                                          | Respuesta `data`                                                                                                         |
| ------------------------------------ | ------------------- | ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `GET /session`                       | owner, admin, agent | —                                               | `PanelSessionDto`: `{ userId, role, tenantId, tenant: { timezone } }` (sin email ni nombre)                              |
| `GET /users/lookup`                  | owner, admin, agent | —                                               | `UserLookupDto[]`: `{ id, name }` de los usuarios **activos** del tenant                                                 |
| `GET /users`                         | owner, admin        | —                                               | `UserDto[]`                                                                                                              |
| `GET /users/invitations`             | owner, admin        | —                                               | `InvitationDto[]` (solo pendientes)                                                                                      |
| `POST /users`                        | owner, admin        | `InviteUserSchema` (429 / 409: ver abajo)       | 201 `InvitationDto`                                                                                                      |
| `POST /users/invitations/:id/resend` | owner, admin        | —                                               | `InvitationDto` (D29: invalida el enlace anterior; 404 / 409 `INVITATION_ALREADY_ACCEPTED` · `INVITATION_EXPIRED` / 429) |
| `PUT /users/:id`                     | owner, admin        | `UpdateUserSchema`                              | `UserDto`                                                                                                                |
| `POST /users/:id/deactivate`         | owner, admin        | —                                               | `UserDto` (revoca todas sus sesiones)                                                                                    |
| `POST /tenant/transfer-ownership`    | owner               | `TransferOwnershipSchema` (`@smartprop/shared`) | `{ owner: UserDto, previousOwner: UserDto }`                                                                             |

**Sesión y lookup (M5-05).** `GET /session` es lo mínimo para operar la UI (distinto del perfil completo de `/auth/me` de `SessionDto`): todo sale de la sesión verificada y del tenant del contexto; el superadmin no entra al panel. `GET /users/lookup` es la única lectura de usuarios del rol **agente** (reasignar un lead, elegir agente): lista blanca `{ id, name }` (ni email, rol ni estado), solo activos, orden por nombre e id, tope 200 y rate limit por tenant (300/min) y por usuario (60/min) → 429. `GET /users` (con email y rol) sigue siendo de gestión (owner/admin).

**Invitaciones pendientes y email ya existente (D21.4).** `POST /users` sigue respondiendo **201** aunque el email ya
tenga cuenta en _otra_ inmobiliaria (no se revela). `GET /users/invitations` lista las invitaciones **pendientes** del
tenant (sin aceptar ni vencer; las reemplazadas al reinvitar ya vencieron) como `InvitationDto`
`{ id, email, name, role, status: "pending", expiresAt }`: nunca el token ni su hash. Si al aceptar el email ya tiene
cuenta, `POST /auth/invitations/accept` responde **409 `CONFLICT`** con un mensaje unico para el invitado (« Ya existe
una cuenta con este email. Pida que lo inviten con otro email o inicie sesion si ya tiene acceso. ») que no dice en que
inmobiliaria esta la cuenta (igual si esta en la misma o en otra); la invitacion **no se consume** y quien invito la
sigue viendo como "pendiente". `InvitationDto` es local (`user.schemas.ts`): falta en `@smartprop/shared`.

Invitaciones (M7): cada `POST /users` consume cupo por inmobiliaria (30/h) y por usuario que invita (15/h)
(`429 RATE_LIMITED` + `Retry-After`; `INVITE_RATE_LIMIT_TENANT_PER_HOUR` / `INVITE_RATE_LIMIT_USER_PER_HOUR`), y hay un
tope de invitaciones pendientes por inmobiliaria (50; `MAX_PENDING_INVITATIONS`; `409 CONFLICT` al superarlo).
Reinvitar al mismo email reemplaza a la anterior y no cuenta doble.

Transferencia de titularidad (M3, B11): el titular actual se lee con `FOR UPDATE`, se degrada primero a `admin` y
despues se promueve al destino (un indice unico parcial impide dos titulares). Dos transferencias simultaneas: una
entra y la otra da `409`. El titular anterior **pierde todas sus sesiones** (debe volver a iniciar sesion, ya como
`admin`) y ambas partes reciben un aviso por outbox.

## Email por outbox (D29)

El outbox guarda solo IDs, asi que **el token en claro nunca esta en el outbox**. El handler del job `email`
(`worker/handlers/auth-email.handler.ts`) genera el token AL ENVIAR, con `token-issuer.ts` (que tambien usa
`credentials.issue*Token`), dentro de una transaccion con el `app.tenant_id` del job:

| `payload.template` | Payload            | Que hace el handler                                                                                                            |
| ------------------ | ------------------ | ------------------------------------------------------------------------------------------------------------------------------ |
| `user_invitation`  | `{ invitationId }` | reemplaza el hash de la invitacion (invalida el enlace anterior), el enlace vence a los 30 min, `/smartprop/invitacion?token=` |
| `password_reset`   | `{ userId }`       | crea el token (solo el hash), anula los anteriores sin usar, vence a los 30 min, enlace `/smartprop/restablecer?token=`        |

Salen de `EMAIL_FALLBACK_FROM_ADDRESS` (dominio de SmartProp, RT-09) y la base de los enlaces es `APP_BASE_URL` (origen de
`apps/smartprop`, obligatoria y https en produccion). Si el servicio devuelve `null` (invitacion usada o vencida, usuario
inactivo) el job termina `done` sin enviar. Reenviar una invitacion = invitar de nuevo al mismo email (`POST /users`).

El enlace de invitacion vence a los 30 min (`Invitation.tokenExpiresAt`, migracion 051); la invitacion conserva su
vigencia de dias (`expiresAt`). Cada envio o reintento emite un enlace nuevo mientras la invitacion siga vigente, y
`acceptInvitation` exige las dos condiciones. La emision de recuperacion bloquea la fila del usuario (`FOR UPDATE`): dos
emisiones simultaneas dejan un solo token vigente. Con el tenant `purged` no se envia; con `blocked`, `site_suspended` o
`canceled` si (D11, D21.3: la pantalla de pago se ve dentro de `/panel`).

Avisos sin enlace con token, en el mismo handler: `password_changed` (`{ userId }`) y `ownership_transferred`
(`{ kind, userId }`, al nuevo y al anterior titular). Solo IDs; el texto no nombra a la otra persona. El job global
`admin_alert` con `template: superadmin_2fa_locked` tiene su propio handler (`admin-alert.handler.ts`).

## Seguridad (resumen)

- Antes de conocer el tenant solo se usan `auth_lookup_user_by_email`, `auth_lookup_refresh_token`,
  `auth_lookup_invitation` y `auth_lookup_password_reset`; despues, todo corre con `SET LOCAL app.tenant_id` y RLS.
- Refresh rotativo: cada uso emite uno nuevo y revoca el anterior; reutilizar uno ya rotado revoca **toda la sesion**,
  salvo dentro de la ventana de gracia (10 s) tras la rotacion, donde se responde `401` sin revocar ni borrar cookies
  (carrera de dos pedidos simultaneos del mismo navegador).
- Los limites por IP usan la IP firmada por el servidor de SmartProp (`X-SP-Client-*`) cuando es valida; si no,
  la de la conexion. `TRUST_PROXY_HOPS` >= 1 es obligatorio en produccion.
- Hashing: como mucho `PASSWORD_HASH_CONCURRENCY` (4) operaciones bcrypt a la vez por proceso y, en espera, como
  mucho `PASSWORD_HASH_MAX_QUEUE` (64). Un pedido que llega con la cola llena **no espera**: recibe `429 RATE_LIMITED`
  - `Retry-After` (login, aceptar invitacion, restablecer y transferir titularidad); no es "credenciales invalidas"
    y no consume el enlace de invitacion ni de recuperacion. Los ya encolados completan. El hash ficticio del
    login se calcula al arrancar (antes de escuchar). `forgot` hace trabajo equivalente para cuentas inexistentes y
    rellena la respuesta hasta el p99 del **camino real** (solo las cuentas existentes alimentan la muestra; una
    inundacion de emails inexistentes no la mueve), con piso 500 ms (`forgotMinDurationMs`; mantenerlo >= 300 ms) y techo 2 s.
- Secretos: `JWT_ACCESS_SECRET`, `DATA_ENCRYPTION_KEY`, `RATE_LIMIT_HASH_SALT`, `SMARTPROP_SERVER_SECRET` y sus
  `_PREVIOUS` deben ser **todos distintos entre si** (en cualquier entorno donde esten definidos); si dos coinciden la
  API no arranca y el error nombra las variables, nunca los valores. El desafio de 2FA se firma con el secreto del
  JWT derivando una clave por dominio (`DOMAIN` en `shared/jwt/challenge.ts`), no con una variable propia.
- Observabilidad sin datos personales (`observability.ts`): conteos en memoria por proceso y una linea de log `info`
  (solo `event` y `total`; la primera vez y cada 100) para `refresh.race` (por usuario, hasta 1000 usuarios) y para
  pedidos con cabeceras `X-SP-Client-*` presentes pero invalidas (`observeClientIp` envuelve al resolvedor). Se leen
  con `AuthModule.observability.snapshot()`. Nunca IP, email, tokens ni cabeceras.
- **Riesgo aceptado (M6, bloqueo dirigido):** el bloqueo por email del login (10 intentos / 15 min) permite que un
  tercero mantenga bloqueada una cuenta ajena enviando intentos con su email. Se acepta en el MVP-A a cambio de
  frenar la fuerza bruta; la mitigacion (bloqueo por par IP+email o desafio CAPTCHA tras N fallos) queda fuera de esta tarea.
- El `sid` del access token es la familia del refresh: revocar la sesion, desactivar al usuario o cambiar la
  contraseña invalida los access tokens ya emitidos en el siguiente request.
- Contraseñas con bcrypt (costo 12). TOTP RFC 6238 (SHA-1, 6 digitos, 30 s, ±1 paso). El secreto TOTP se
  cifra con AES-GCM y el `userId` en minusculas como AAD.

## Despliegue (notas para quien instala)

- **Contraseñas de mas de 72 bytes creadas antes del endurecimiento (M1-04b):** bcrypt solo mira los primeros 72
  bytes; desde ese cambio las contraseñas mas largas se rechazan al fijarlas y un login con una de mas de 72 bytes
  da el `401` generico. Un usuario que ya tenia una contraseña mas larga **ya no puede entrar con ella**: debe usar
  "olvide mi contraseña" (`/auth/password/forgot` → `reset`) y elegir una de hasta 72 bytes.
- **IP firmada (`X-SP-Client-*`):** la API confia en la IP que firma el servidor de SmartProp; la firma prueba que
  la mando ese servidor, **no** que la IP sea la del visitante. Si el servidor de SmartProp toma la IP de una
  cabecera que el visitante puede escribir (p. ej. el primer valor de un `X-Forwarded-For` que llego del cliente), el
  visitante elige su propia IP y esquiva los limites por IP. En Vercel hay que usar la cabecera que **fija la
  plataforma** (`x-vercel-forwarded-for`; `x-real-ip` es equivalente) y nunca una cabecera reenviada por el cliente.
- **Variables nuevas:** `PASSWORD_HASH_MAX_QUEUE` (por defecto 64). Todos los secretos deben ser distintos entre si.
- **Migracion 011:** antes de crear el indice unico de titular verifica que ningun tenant tenga mas de un `owner`; si
  lo hay, falla listando **solo ids de tenant** (corregir el dato a mano y repetir).
