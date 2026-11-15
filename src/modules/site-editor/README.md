# Módulo `site-editor`

Editor del `TenantSite` del backoffice (B2, L07; M9-02): borrador, publicación con versiones, rollback y **vista previa protegida**. Solo el superadmin (JWT `aud=admin`, 2FA) escribe; el sitio solo lee lo publicado (`public-site`) o, con un token, el borrador.

## Rutas

| Ruta                                              | Superficie | Uso                                                                                                                                           |
| ------------------------------------------------- | ---------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET/PATCH /admin/tenants/:id/site/draft`         | admin      | Borrador; `PATCH` exige `expectedUpdatedAt` si ya hay uno (422), 409 si cambió                                                                |
| `POST /admin/tenants/:id/site/publish`            | admin      | `publishedConfig = draftConfig`, versión N+1, `AuditLog` y `OutboxJob(revalidate)` en una transacción                                         |
| `POST /admin/tenants/:id/site/rollback/:version`  | admin      | Versión anterior como N+1 (`rolled_back`); `discardDraft` si hay cambios sin publicar                                                         |
| `GET /admin/tenants/:id/site/versions[/:version]` | admin      | Historial inmutable                                                                                                                           |
| `POST /admin/tenants/:id/site/preview`            | admin      | Token firmado (300 s, `jti` de un solo uso) y URL `https://<siteUrl>/api/preview?token=…`                                                     |
| `POST /public/site/preview`                       | public     | El sitio (firma HMAC) canjea el token: valida, consume el `jti`, **crea la sesión** y devuelve el borrador + `sessionId` + `sessionExpiresAt` |
| `GET /public/site/preview/:sessionId`             | public     | El sitio (firma HMAC) lee el borrador de la sesión mientras viva                                                                              |

## Sesión de vista previa

El borrador no vive en la memoria de una instancia del sitio (en Vercel hay varias): lo guarda la API (`SitePreviewSession`, migración 048).

- **Id** de 256 bits de CSPRNG (43 caracteres base64url). En la base solo está su **SHA-256** (`sessionHash`); el id nunca se guarda ni se loguea ni va al `AuditLog`.
- **Vida** 900 s desde el canje, sin renovación. Consultar no consume el `jti` ni extiende la sesión. En el instante exacto del vencimiento ya no existe.
- **404 idéntico**: inexistente, vencida, de otro tenant o con formato inválido (incluido un intento de path traversal) responden el mismo cuerpo. El tenant sale **solo** de la firma HMAC del sitio.
- **Tope** de 20 sesiones vivas por tenant (`PREVIEW_SESSIONS_MAX_PER_TENANT`). Al crear una sesión se borran las vencidas del tenant y, si hace falta, las más viejas (`previewSessionsToEvict`). Además, el cron diario `preview-sessions` del worker (`sweep-preview-sessions.ts`) borra las vencidas y los `jti` vencidos de todos los tenants, una transacción por tenant.
- **Cabeceras** `Cache-Control: private, no-store` y `X-Robots-Tag: noindex, nofollow`; la lectura tiene rate limit por IP (antes de la firma) y por tenant (después).
- **Aislamiento**: tabla de tenant con RLS `ENABLE` + `FORCE`; ni superadmin ni `system` tienen política. Cubierto por la suite de aislamiento (`cases/admin-cases.ts`: sesión de B con la firma de A → mismo 404, nada de B en la respuesta).

## Token de vista previa

`<claims en base64url>.<HMAC-SHA256>`; clave derivada (HKDF) de `SITE_PREVIEW_SECRET` (variable propia, obligatoria fuera de `NODE_ENV=test`). La firma cubre el tipo y la audiencia. Solo lleva tenant, `jti` y vigencia (sin datos personales). Todo fallo del canje es 401 sin distinguir el motivo.

## Invalidación de cache

Publicar o revertir encola `revalidate` con la etiqueta `site.published` / `site.rolled_back` (también `site.features_changed`); el worker invalida `tenant:<id>:site|sitemap|locations|listings`.
