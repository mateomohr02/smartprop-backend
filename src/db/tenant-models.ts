/**
 * Registro explicito de modelos segun su relacion con el tenant. Un modelo nuevo DEBE agregarse aca
 * (`installTenantGuard` falla si encuentra uno sin registrar). Se indexa por nombre de tabla, igual que
 * el catalogo de Postgres, para que la suite de aislamiento (M1-09) pueda enumerarlos.
 *
 * - `tenant-column`: tabla con columna `tenantId`. El guard exige `tenantId` en el `where` y que
 *   coincida con el del contexto. Lleva RLS con politica `tenant_isolation`.
 * - `tenant-identity`: `Tenant` (sin `tenantId`; su identidad es `id`). Politica por `id = app.tenant_id`.
 * - `global`: tabla sin `tenantId` (el guard no aplica). Sin `globalRls` no lleva RLS (`LoginRateLimit`,
 *   solo hashes). Con `globalRls` es un catalogo global de D9 (migracion 013): SI lleva RLS con FORCE:
 *   - `read-all`: SELECT para todos los roles; escritura solo del superadmin.
 *   - `commercial`: `CommercialInquiry` (M10-02, migracion 050): SELECT/UPDATE solo `system` y `superadmin`, INSERT solo `system`; un
 *     contexto de tenant lee 0 filas.
 *   - `neighborhood`: `Neighborhood`; aprobados para todos, pendientes solo para su creador y el
 *     superadmin (D9, ampliacion del 2026-11-12); el tenant solo inserta como `pending_review`.
 *   Son las UNICAS tablas globales con datos de negocio.
 *
 * Permisos fuera de un tenant (D20 y su ampliacion; deben coincidir con las politicas de la migracion 007):
 * - `superadminRead`: el superadmin LEE toda la tabla (politica `superadmin_read`).
 * - `nullInsert`: `system` y `superadmin` pueden INSERTAR filas con `tenantId` nulo (eventos globales).
 * - `superadminAuditInsert`: el superadmin inserta con `tenantId = app.audit_tenant_id` (AuditLog y, desde M8-04, el pedido de
 *   exportacion y sus jobs).
 * - `superadminAuditUpdate`: el superadmin actualiza con `tenantId = app.audit_tenant_id` (solo `DataExport`, D25: contar una
 *   descarga; un disparador de la base limita la columna).
 * - `superadminWrite`: el superadmin INSERTA y/o ACTUALIZA filas de UN tenant (backoffice, M9-02: configuracion del
 *   sitio, versiones, checklist de onboarding). La fila o el `where` deben llevar el `tenantId` del tenant objetivo
 *   (el superadmin no fija `app.tenant_id`); la politica RLS correspondiente lo permite solo con `app.role`.
 * - `superadminRowUpdate`: el superadmin ACTUALIZA UNA fila por `id` (con o sin tenant) en las tablas de operacion del
 *   backoffice (B3: resolver un error, reintentar un envio fallido). Las columnas modificables y la transicion las
 *   acotan un trigger y la politica RLS (migracion 046); aca solo se exige el `id` en el `where`.
 * - `superadminInsertTypes`: el superadmin INSERTA filas de un tenant solo de esos `type` (OutboxJob: `revalidate`).
 * - `superadminSelf`: el superadmin accede solo a SUS filas sin tenant (`column` = su `app.user_id`);
 *   `create` indica si puede insertarlas (RefreshToken si; User no).
 * Ninguna tabla de datos personales (Contact, Lead, LeadActivity, Visit, Consent) lleva ninguno, nunca.
 */
export type ModelScope = "tenant-column" | "tenant-identity" | "global";

export interface ModelRegistration {
  readonly scope: ModelScope;
  readonly superadminRead?: true;
  readonly nullInsert?: true;
  readonly superadminAuditInsert?: true;
  readonly superadminWrite?: { readonly insert?: true; readonly update?: true };
  readonly superadminInsertTypes?: readonly string[];
  readonly superadminRowUpdate?: true;
  readonly superadminAuditUpdate?: true;
  readonly superadminSelf?: { readonly column: "id" | "userId"; readonly create: boolean };
  readonly globalRls?: "read-all" | "neighborhood" | "commercial";
  /**
   * Privilegios del rol `app` si no son los cuatro (SELECT, INSERT, UPDATE, DELETE): tablas append-only
   * (`AuditLog`, `ListingStatusHistory`) o que no se actualizan (`PropertyAmenity`). La suite de
   * aislamiento los compara con los privilegios reales de la base.
   */
  readonly appPrivileges?: readonly ("SELECT" | "INSERT" | "UPDATE" | "DELETE")[];
}

export const MODEL_REGISTRY = {
  Tenant: { scope: "tenant-identity" },
  User: { scope: "tenant-column", superadminSelf: { column: "id", create: false } },
  RefreshToken: { scope: "tenant-column", superadminSelf: { column: "userId", create: true } },
  Invitation: { scope: "tenant-column" },
  PasswordResetToken: { scope: "tenant-column" },
  AuditLog: {
    scope: "tenant-column",
    superadminRead: true,
    nullInsert: true,
    superadminAuditInsert: true,
    appPrivileges: ["SELECT", "INSERT"],
  },
  ErrorLog: {
    scope: "tenant-column",
    superadminRead: true,
    nullInsert: true,
    superadminRowUpdate: true,
  },
  // M8-04: el superadmin tambien inserta el job `export` de un tenant con `app.audit_tenant_id` (politica de la 029).
  OutboxJob: {
    scope: "tenant-column",
    superadminRead: true,
    nullInsert: true,
    superadminInsertTypes: ["revalidate"],
    superadminRowUpdate: true,
    superadminAuditInsert: true,
  },
  // Inventario (M3-02, migracion 015). Sin acceso de superadmin ni de system: D20 no les da inventario.
  Property: { scope: "tenant-column" },
  PropertyMedia: { scope: "tenant-column" },
  PropertyRoom: { scope: "tenant-column" },
  PropertyAmenity: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT", "DELETE"] },
  Listing: { scope: "tenant-column" },
  ListingTranslation: { scope: "tenant-column" },
  ListingStatusHistory: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT"] },
  // Sitio publico (M4-02, migracion 017). Lectura del superadmin (D20). M9-02 (migracion 043): el superadmin tambien
  // la escribe (editor, D1.7); el contexto de tenant solo la lee (politica `tenant_isolation_select`).
  TenantSite: {
    scope: "tenant-column",
    superadminRead: true,
    superadminWrite: { insert: true, update: true },
    appPrivileges: ["SELECT", "INSERT", "UPDATE"],
  },
  // Backoffice (M9-02, migraciones 043 y 044). Sin datos personales. El superadmin lee y escribe solo lo indicado.
  TenantSiteVersion: {
    scope: "tenant-column",
    superadminRead: true,
    superadminWrite: { insert: true },
    appPrivileges: ["SELECT", "INSERT"],
  },
  SitePreviewUse: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT", "DELETE"] },
  // Sesion de la vista previa (M9-02, migracion 048): solo el contexto de tenant de la firma del sitio; nadie fuera del tenant.
  SitePreviewSession: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT", "DELETE"] },
  OnboardingRun: {
    scope: "tenant-column",
    superadminRead: true,
    superadminWrite: { update: true },
    appPrivileges: ["SELECT", "UPDATE"],
  },
  OnboardingChecklistItem: {
    scope: "tenant-column",
    superadminRead: true,
    superadminWrite: { insert: true, update: true },
    appPrivileges: ["SELECT", "INSERT", "UPDATE"],
  },
  Deployment: { scope: "tenant-column", superadminRead: true, appPrivileges: ["SELECT"] },
  // CRM (M5-02, migraciones 018 y 019). Datos personales: SIN acceso de superadmin ni de system, nunca (D20, SEC-11).
  Contact: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT"] },
  Consent: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT"] },
  Lead: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT", "UPDATE"] },
  LeadActivity: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT"] },
  Visit: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT", "UPDATE"] },
  // Metricas (M6-02, migraciones 020 y 021). Sin acceso de superadmin ni de system (D20 no les da metricas
  // crudas). `MetricEvent` es append-only y particionada por dia UTC: sus particiones heredan los privilegios.
  // (M6-03: sin UPDATE; DELETE solo para la retencion del crudo con resumen, bajo RLS, migracion 023).
  MetricEvent: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT", "DELETE"] },
  MetricRejection: { scope: "tenant-column" },
  SearchEvent: { scope: "tenant-column" },
  // Resumen de metricas (M6-03, migracion 023): agregados permanentes (nunca se borran) y marcador de dia resumido.
  MetricSummary: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT", "UPDATE"] },
  SearchSummary: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT", "UPDATE"] },
  MetricSummaryDay: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT", "UPDATE"] },
  // D34 (migracion 053): contador diario de apariciones por publicacion; sin datos del visitante; nunca se borra.
  ListingImpressionDay: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT", "UPDATE"] },
  // Planes y suscripciones (M8-02, migraciones 026 y 027). `Subscription`, `TenantFeature` y `Payment` son de tenant; el
  // superadmin las LEE (D20: el backoffice). `system` lee `Subscription` solo por id del proveedor (politica de la 027, D24).
  // La escritura de `TenantFeature` es del superadmin (M9); `Payment` y `Subscription` no se borran.
  Subscription: {
    scope: "tenant-column",
    superadminRead: true,
    appPrivileges: ["SELECT", "INSERT", "UPDATE"],
  },
  // Escritura del superadmin (M9-02, migracion 045): los 4 privilegios para `app`; solo `superadmin` pasa la politica (raw SQL del adaptador).
  TenantFeature: { scope: "tenant-column", superadminRead: true },
  Payment: {
    scope: "tenant-column",
    superadminRead: true,
    appPrivileges: ["SELECT", "INSERT", "UPDATE"],
  },
  // D43 (migracion 055): pagos unicos con Checkout Pro. El superadmin la LEE y escribe solo la configuracion; `system` la lee solo por id
  // (politica `system_charge_lookup`, ver `createChargeLookupRepository`). Sin DELETE.
  Charge: {
    scope: "tenant-column",
    superadminRead: true,
    superadminWrite: { insert: true, update: true },
    appPrivileges: ["SELECT", "INSERT", "UPDATE"],
  },
  // D43.4 (migracion 054): precio de cada plan por ciclo; global SIN RLS y solo lectura para `app` (como `Plan`).
  PlanPrice: { scope: "global", appPrivileges: ["SELECT"] },
  // Exportacion a pedido (M8-04, migraciones 028 y 029): el superadmin la LEE y la CREA con `app.audit_tenant_id`.
  DataExport: {
    scope: "tenant-column",
    superadminRead: true,
    superadminAuditInsert: true,
    superadminAuditUpdate: true,
    appPrivileges: ["SELECT", "INSERT", "UPDATE"],
  },
  // Catalogo de planes (M8-02, migracion 026): global SIN RLS, solo lectura para `app`. Excepcion justificada del catalogo
  // de aislamiento (ver catalog.iso.test): sin tenantId ni datos personales; precios y features del catalogo comercial.
  Plan: { scope: "global", appPrivileges: ["SELECT"] },
  // Blog (M7-02, migracion 024). Sin acceso de superadmin ni de system: D20 no les da contenido del blog. Sin DELETE de
  // notas ni traducciones (se archivan); la lista de menciones se reemplaza borrando e insertando (sin UPDATE).
  Post: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT", "UPDATE"] },
  PostTranslation: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT", "UPDATE"] },
  PostListing: { scope: "tenant-column", appPrivileges: ["SELECT", "INSERT", "DELETE"] },
  // Sal diaria del hash del visitante (M6-02, migracion 021): global SIN RLS ni tenantId, solo la sal aleatoria
  // de cada dia (sin datos personales). Excepcion justificada del catalogo de aislamiento (ver catalog.iso.test).
  DailySalt: { scope: "global", appPrivileges: ["SELECT", "INSERT", "DELETE"] },
  // Consultas comerciales a SmartProp (M10-02, migracion 040): GLOBAL sin tenant, con RLS por ROL (migracion 050): un contexto de tenant lee 0 filas; solo `system` y `superadmin`.
  // El rol `app` tiene SELECT e INSERT y UPDATE solo de columnas; el trigger `commercial_inquiry_guard` acota quien escribe segun `app.role`.
  CommercialInquiry: {
    scope: "global",
    globalRls: "commercial",
    appPrivileges: ["SELECT", "INSERT"],
  },
  LoginRateLimit: { scope: "global" },
  Country: { scope: "global", globalRls: "read-all" },
  Province: { scope: "global", globalRls: "read-all" },
  Department: { scope: "global", globalRls: "read-all" },
  Locality: { scope: "global", globalRls: "read-all" },
  Neighborhood: { scope: "global", globalRls: "neighborhood" },
  PropertyType: { scope: "global", globalRls: "read-all" },
  Amenity: { scope: "global", globalRls: "read-all" },
  RoomType: { scope: "global", globalRls: "read-all" },
} as const satisfies Record<string, ModelRegistration>;

export function getModelRegistration(tableName: string): ModelRegistration | undefined {
  return (MODEL_REGISTRY as Record<string, ModelRegistration>)[tableName];
}

/** Tablas con columna `tenantId` (las que enumera M1-09 para generar la suite). */
export function tenantColumnTables(): string[] {
  return Object.entries(MODEL_REGISTRY as Record<string, ModelRegistration>)
    .filter(([, entry]) => entry.scope === "tenant-column")
    .map(([table]) => table)
    .sort();
}
