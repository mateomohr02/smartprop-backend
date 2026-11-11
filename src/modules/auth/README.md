# Modulo `auth` (y `user`) — contrato para `apps/smartprop` (tarea M1-08)

La API **no** guarda sesion en el navegador: el que habla con ella es el **servidor de SmartProp**
(`apps/smartprop`, server actions / route handlers), nunca el JavaScript del navegador. Los tokens viajan en
cookies `httpOnly`; no hay tokens en el cuerpo de ninguna respuesta (nada que guardar en `localStorage`).

## Cookies

La API las fija con `Set-Cookie` en sus respuestas. Todas: `HttpOnly; Secure; SameSite=Lax`.

| Cookie       | Contenido                      | `Max-Age`                   | `Path` (en la API)       | Quien la manda a la API             |
| ------------ | ------------------------------ | --------------------------- | ------------------------ | ----------------------------------- |
| `sp_access`  | JWT de acceso (HS256)          | 900 s (15 min)              | `/`                      | `Authorization: Bearer <valor>`     |
| `sp_refresh` | refresh token opaco (256 bits) | segun la sesion (≤ 30 dias) | `/api/v1/auth`           | header `Cookie: sp_refresh=<valor>` |
| `sp_2fa`     | desafio de 2FA del superadmin  | 300 s                       | `/api/v1/auth/login/2fa` | header `Cookie: sp_2fa=<valor>`     |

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
   refresh da 401, la sesion termino (o se detecto reutilizacion): borrar las cookies y llevar al login.
   La respuesta 401 del refresh ya incluye `Set-Cookie` con `Max-Age=0` para `sp_access` y `sp_refresh`.
5. `403 SUBSCRIPTION_BLOCKED` lleva a la pantalla de pago (el login con el tenant bloqueado **si** entra: el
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
RATE_LIMITED` + `Retry-After` (bloqueo temporal del login: 10 intentos por email en 15 min), `409 CONFLICT`
(email ya registrado al aceptar una invitacion).

### Login de superadmin (L12)

1. `POST /login` con contraseña correcta → `{ requiresTwoFactor: true }` y la cookie `sp_2fa`. **Todavia no hay sesion.**
2. `POST /login/2fa` con `{ code }` y `Cookie: sp_2fa=...` → sesion (`mfa`), `redirectTo: "/admin"`.
   Cada codigo sirve una sola vez; 5 intentos fallidos por usuario y ventana de 5 min.
3. Los tokens del superadmin son de la superficie `admin` (`aud: "admin"`): no sirven en el panel, y los del
   panel no sirven en `/api/v1/admin/**` (403).

## Usuarios (panel, `Authorization: Bearer`)

| Ruta                              | Roles        | Cuerpo                                             | Respuesta `data`                             |
| --------------------------------- | ------------ | -------------------------------------------------- | -------------------------------------------- |
| `GET /users`                      | owner, admin | —                                                  | `UserDto[]`                                  |
| `POST /users`                     | owner, admin | `InviteUserSchema`                                 | 201 `{ id, email, name, role, expiresAt }`   |
| `PUT /users/:id`                  | owner, admin | `UpdateUserSchema`                                 | `UserDto`                                    |
| `POST /users/:id/deactivate`      | owner, admin | —                                                  | `UserDto` (revoca todas sus sesiones)        |
| `POST /tenant/transfer-ownership` | owner        | `{ userId, password }` (schema local; ver reporte) | `{ owner: UserDto, previousOwner: UserDto }` |

## Email por outbox (punto de extension de otro hito)

El outbox guarda solo IDs, asi que **el token en claro nunca esta en el outbox**. Los handlers de email
(`type: "email"`) deben llamar a los servicios de este modulo para generarlo justo antes de enviar:

| `payload.template` | Payload            | Que debe hacer el handler                                                                             |
| ------------------ | ------------------ | ----------------------------------------------------------------------------------------------------- |
| `user_invitation`  | `{ invitationId }` | `credentials.issueInvitationToken({ tenantId, invitationId })` → arma el enlace con el `token`        |
| `password_reset`   | `{ userId }`       | `credentials.issuePasswordResetToken({ tenantId, userId })` → enlace con el `token` (vence en 30 min) |
| `password_changed` | `{ userId }`       | solo avisa que la contraseña cambio (sin enlace)                                                      |

`tenantId` sale de `job.tenantId`. Si el servicio devuelve `null` (invitacion usada / vencida, usuario inactivo)
el handler no envia nada.

## Seguridad (resumen)

- Antes de conocer el tenant solo se usan `auth_lookup_user_by_email`, `auth_lookup_refresh_token`,
  `auth_lookup_invitation` y `auth_lookup_password_reset`; despues, todo corre con `SET LOCAL app.tenant_id` y RLS.
- Refresh rotativo: cada uso emite uno nuevo y revoca el anterior; reutilizar uno ya rotado revoca **toda la sesion**.
- El `sid` del access token es la familia del refresh: revocar la sesion, desactivar al usuario o cambiar la
  contraseña invalida los access tokens ya emitidos en el siguiente request.
- Contraseñas con bcrypt (costo 12). TOTP RFC 6238 (SHA-1, 6 digitos, 30 s, ±1 paso). El secreto TOTP se
  cifra con AES-GCM y el `userId` en minusculas como AAD.
