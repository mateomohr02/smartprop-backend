/**
 * Ajustes del backoffice (`/api/v1/admin/**`; M9-02). El backoffice lo usa una sola persona (el superadmin con 2FA),
 * asi que los topes son holgados para el uso normal y existen para acotar una sesion comprometida o un script
 * desbocado. Se cuentan por IP del servidor de SmartProp (que firma la IP real del superadmin).
 */
export interface AdminConfig {
  /** Lecturas (listas, detalle, versiones) por minuto. */
  readPerMinute: number;
  /** Escrituras (alta, cambios de estado, borrador, publicar, rollback, checklist) por minuto. */
  writePerMinute: number;
  /** Publicaciones, rollbacks, altas y cambios de estado (las acciones con efecto externo) por minuto. */
  publishPerMinute: number;
}

export const DEFAULT_ADMIN_CONFIG: AdminConfig = {
  readPerMinute: 600,
  writePerMinute: 120,
  publishPerMinute: 30,
};

export function resolveAdminConfig(overrides: Partial<AdminConfig> | undefined): AdminConfig {
  return { ...DEFAULT_ADMIN_CONFIG, ...overrides };
}

export const ADMIN_READ_SCOPE = "admin:read";
export const ADMIN_WRITE_SCOPE = "admin:write";
export const ADMIN_PUBLISH_SCOPE = "admin:publish";
export const MINUTE_MS = 60_000;
