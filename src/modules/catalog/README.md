# Módulo `catalog`

Catálogos globales (D9, D10, D16, D18, D20): búsqueda de ubicaciones, alta de barrios por las inmobiliarias,
catálogos planos y, desde M2-05, el **backoffice de revisión** de barrios (aprobar, corregir, fusionar).

## Rutas

| Superficie | Ruta                                                              | Quién            | Qué hace                                                                                   |
| ---------- | ----------------------------------------------------------------- | ---------------- | ------------------------------------------------------------------------------------------ |
| panel      | `GET /api/v1/catalog/locations`                                   | todos los roles  | Búsqueda tolerante a acentos y tipeos (`unaccent` + `pg_trgm`) y por alias                 |
| panel      | `POST /api/v1/catalog/neighborhoods`                              | todos los roles  | Alta de un barrio `pending_review` (usable de inmediato) + aviso por outbox                |
| panel      | `GET /api/v1/catalog/property-types`, `/amenities`, `/room-types` | todos            | Catálogos planos de solo lectura                                                           |
| admin      | `GET /api/v1/admin/catalog/reviews`                               | superadmin (2FA) | Bandeja paginada de pendientes de **todos** los tenants                                    |
| admin      | `POST /api/v1/admin/catalog/:id/approve`                          | superadmin       | Aprueba un pendiente                                                                       |
| admin      | `POST /api/v1/admin/catalog/:id/correct`                          | superadmin       | Corrige el nombre (sigue pendiente). **Ruta nueva: falta reflejarla en `arquitectura.md`** |
| admin      | `POST /api/v1/admin/catalog/:id/merge`                            | superadmin       | Fusiona con un barrio aprobado: el origen queda como alias                                 |

## Backoffice (`catalog-admin.*`)

Las rutas `admin` corren en una transacción con `app.role = 'superadmin'` (JWT `aud=admin`, 2FA completo,
rol `superadmin`); la política `superadmin_all` de `Neighborhood` le permite ver y escribir todos los barrios.
El superadmin **nunca** lee contactos, leads ni usuarios (D20): de cada tenant solo se usa el `slug` del creador
(en la bandeja) y su id (únicamente dentro del `before` del `AuditLog`, que es solo del superadmin).

- **Bandeja.** `status` (por defecto `pending_review`), `page`, `pageSize`; más viejos primero. `total` es el
  **conteo global** con ese filtro: con el filtro por defecto es la métrica de pendientes de todos los tenants.
  `path` es el camino de la localidad hacia arriba (`[localidad, departamento, provincia, país]`). Los
  **parecidos** (misma localidad, por trigramas) incluyen aprobados, alias y pendientes de otros tenants
  —de estos, solo id, nombre, camino y estado, nunca el tenant creador—. `status=approved` devuelve la lista
  vacía: un barrio aprobado ya no guarda creador (ver "Aprobar"), y el ítem de la bandeja lo exige.
  La búsqueda de parecidos es propia del backoffice (`findSimilar` del repositorio); **no** usa
  `buildLocationSearchSql`, que es para el contexto de tenant.
- **Aprobar.** `reviewStatus = 'approved'` y **`createdByTenantId = NULL`**: una vez aprobado lo ve todo el
  mundo y el id del tenant que lo propuso no debe poder leerse. Si el slug choca con un aprobado de la
  localidad se reasigna con sufijo numérico (`barrio`, `barrio-2`...); la colisión se consulta por el slug
  **exacto** (no por prefijo: un slug truncado por largo no empieza con la base completa). Si ya existe un
  aprobado con el mismo nombre normalizado (o un alias que lo usa): `409 MERGE_CONFLICT` (hay que fusionar). El cuerpo es opcional; la `note` del contrato se
  valida pero **no se guarda** (el `AuditLog` no admite texto libre).
- **Corregir.** Cambia nombre, `nameNorm` (columna generada) y slug; el barrio **sigue** `pending_review`
  (corregir no aprueba). Nombre ya existente entre los aprobados: `409 MERGE_CONFLICT`; ya existente entre los
  pendientes del mismo creador: `409 CONFLICT`. Mismo nombre que el actual: no-op.
- **Fusionar.** El origen (pendiente) queda como **alias aprobado** del destino (`aliasOfId = destino`,
  `createdByTenantId = NULL`); la búsqueda por el nombre viejo devuelve el destino con `matchedAlias`. El destino
  debe estar `approved`, no ser alias y ser de la misma localidad (`409 MERGE_CONFLICT`); destino inexistente o
  igual al origen: `422`. **El alias recibe un slug libre** (el único de slugs aprobados incluye a los alias).
  **Nombres (migración 014, corrección de D9):** un alias puede llamarse igual que su destino (el caso típico: dos
  inmobiliarias proponen «Centro»; se aprueba una y la otra se fusiona en ella). Todos los aprobados de una
  localidad con un mismo nombre normalizado resuelven al mismo barrio final (trigger
  `neighborhood_validate_name_ambiguity`); si no, `409 MERGE_CONFLICT`. Varios alias con el mismo nombre hacia el mismo destino son válidos (tres inmobiliarias pueden proponer «Centro» y los tres pendientes se fusionan en el mismo aprobado). El buscador deduplica por destino. Las referencias se reasignan **en la misma transacción** (ver abajo): si una falla, no
  queda alias a medias.
- **Idempotencia y carreras.** Cada escritura toma `pg_advisory_xact_lock` de la localidad y relee el barrio con
  `FOR UPDATE`; un barrio que ya no es pendiente (aprobado, alias, resuelto por otro superadmin) responde
  `409 ALREADY_REVIEWED`.
- **Auditoría.** `catalog.neighborhood.approve|correct|merge`, `entity = Neighborhood`, sin tenant (el
  `AuditLog` del superadmin no lleva `tenantId`: el contexto de superadmin no fija `app.audit_tenant_id` a mitad
  de una transacción), `before`/`after` solo con ids, estado, nombre y slug del barrio.

### Registrar una referencia nueva a `Neighborhood` (para M3 y los demás)

La fusión reasigna las referencias con un registro extensible (`catalog-references.ts`). El registro de producción
trae `Property.neighborhoodId` como referencia **de tenant** (`scope: "tenant"`): la fusión no la toca (`reassigned` solo
lista tablas globales) y la reasigna el worker (cron `catalog-reassign`, `worker/jobs/reassign-neighborhoods.ts`).

Un módulo que agregue una tabla con una columna `... REFERENCES "Neighborhood"` (p. ej. `Property.neighborhoodId`
en M3, resúmenes de métricas, búsquedas guardadas) la registra al armar sus rutas, recibiendo el registro de
`registerModuleRoutes` (`SecurityDeps.catalogReferences`; por defecto se crea uno vacío):

```ts
references.register({ table: "Property", column: "neighborhoodId", description: "inmuebles" });
```

Reglas: una referencia por tabla (la clave de `reassigned` es el nombre de la tabla); los identificadores se
validan (`[A-Za-z][A-Za-z0-9_]*`); la reasignación es un `UPDATE "<tabla>" SET "<columna>" = destino WHERE
"<columna>" = origen` dentro de la transacción de la fusión.

> **El registro SOLO admite tablas globales hasta M3 (RLS).** La fusión corre como superadmin y la política
> `tenant_isolation` no le concede nada (D20): un `UPDATE` sobre una tabla de tenant (`Property`) afectaría 0
> filas **sin error**. Por eso `reassign` consulta `pg_class.relforcerowsecurity` (y que la columna exista y sea
> `uuid`) y **rechaza con error, haciendo rollback de la fusión,** cualquier tabla con RLS forzado; el registro
> tampoco admite tablas de sistema, auditoría o autenticación (`FORBIDDEN_TABLES`: `Neighborhood`, `AuditLog`,
> `OutboxJob`, `RefreshToken`, `User`...).
>
> **Cómo se reasignan las tablas de tenant (M3-05):** **por tenant desde el worker**: el cron `catalog-reassign`
> lista los tenants (`system`) y por cada uno abre SU transacción con `SET LOCAL app.tenant_id` y hace el `UPDATE`
> bajo RLS ("todo inmueble cuyo barrio sea un alias pasa al destino"). Es convergente e idempotente (también corrige
> una edición que, tras la fusión, dejó un inmueble apuntando al alias) y encola la revalidación del sitio de los
> inmuebles con publicaciones. Mientras no corre, el alias resuelve igual: toda lectura usa `COALESCE(aliasOfId, id)`.

## Handler provisional de avisos al superadmin (worker)

`worker/provisional-handlers.ts` registra un handler **provisional** para `admin_alert`: valida el payload
(solo IDs y etiquetas; una clave con pinta de dato personal, como `email`, lo rechaza y el job falla), deja un
log `warn` con los ids (`userId`, `kind`, `neighborhoodId`: no son datos personales) y termina (`done`). Cruza el
payload con el `tenantId` del job: el aviso de barrio exige `tenantId` no nulo y el de 2FA, nulo; si no, el job
falla. **No envía ningún email.** Cubre dos avisos:

- alta de un barrio (M2-04): `{ neighborhoodId, event: "neighborhood.pending_review" }`, job del tenant creador;
- bloqueo del 2FA del superadmin (D21.1): `{ template: "superadmin_2fa_locked", userId, kind }`, job global.

`TODO(M5)`: reemplazarlo por el envío real con la integración de email. Mientras tanto el aviso de barrio se ve en
la bandeja y **D21.1 sigue incompleta de punta a punta** (el aviso del bloqueo de 2FA no llega por email).

> **D21.1 sigue abierta hasta M5.** Mientras no exista el envío de email, el aviso del bloqueo de 2FA del
> superadmin queda solo en el log del worker (`warn`, con `userId` y `kind`) y no llega a ninguna persona.
