import type { RouteCase } from "../engine/cases.js";

/**
 * REGISTRO DE COBERTURA DE RUTAS (SEC-01, SEC-02, SEC-11, SEC-14, SEC-15).
 *
 * La suite recorre `listRoutes()` y exige, para cada ruta registrada, una entrada aca o en
 * `route-exemptions.ts`. Una ruta nueva sin entrada hace FALLAR `pnpm test:isolation` y el mensaje dice
 * que agregar. La clave es `METODO /ruta/:param` tal cual esta en `defineRoute`.
 *
 * Que caso usar segun la superficie de la ruta:
 *  - `panel` con `resource`: `{ kind: "panel", params: (w) => ({ id: { own, foreign } }), body? }` donde
 *    `own` es un recurso de A (`w.seed.a...`) y `foreign` uno de B. Hay que sembrar el recurso en la
 *    fixture (`test-utils/seed.ts` o un `beforeAll` del caso) y agregar su tabla a `MODEL_REGISTRY`.
 *  - `panel` con `lists`: `expectOwnMarkers` con un valor de A que el listado debe devolver.
 *  - `admin`: `{ kind: "admin", mayChange? }` (el backoffice nunca devuelve ni modifica datos de usuarios).
 *  - `public`: `{ kind: "public", params?, body? }` (SEC-02 se prueba solo).
 *  - `webhook`: `{ kind: "webhook" }`.
 *  - Rutas previas a la sesion del modulo `auth` (login, refresh, aceptar invitacion, recuperar
 *    contrasena; SEC-14/SEC-15): `{ kind: "custom", covers: ["SEC-14"], run }` con las verificaciones
 *    propias (token de A no toca B; email inexistente responde igual que contrasena incorrecta; el
 *    superadmin no lee ni escribe User/RefreshToken/Invitation/PasswordResetToken de un tenant), o una
 *    exencion con motivo si de verdad no tocan datos de tenant.
 *
 * Hoy la API solo tiene `GET /health` (exento). Las rutas canario de `canary-routes.ts` mantienen el
 * motor probado mientras tanto. M1-04 (auth) debe agregar aca sus rutas.
 */
export const ROUTE_CASES: Record<string, RouteCase> = {};
