/** Ajustes de los modulos `property` y `listing` (variables `INVENTORY_*` de `config/env.ts`). */
export interface InventoryConfig {
  /** Escrituras (alta, edicion, baja, duplicar, transiciones) por minuto, por inmobiliaria. */
  writePerTenantPerMinute: number;
  /** Escrituras por minuto, por usuario de la sesion. */
  writePerUserPerMinute: number;
  /**
   * Nombre de la cuenta de Cloudinary con que se arman las URLs de los medios del DTO. La integracion real
   * (M3-04) lo inyecta; el valor por defecto es solo un marcador para desarrollo y pruebas.
   */
  mediaCloudName: string;
}

export const DEFAULT_INVENTORY_CONFIG: InventoryConfig = {
  writePerTenantPerMinute: 600,
  writePerUserPerMinute: 120,
  mediaCloudName: "smartprop-dev",
};

export function resolveInventoryConfig(
  overrides: Partial<InventoryConfig> | undefined,
): InventoryConfig {
  return { ...DEFAULT_INVENTORY_CONFIG, ...overrides };
}

/** Scopes de los contadores de rate limit de escritura (se guardan hasheados). */
export const INVENTORY_SCOPES = {
  writeTenant: "inventory:write:tenant",
  writeUser: "inventory:write:user",
} as const;

/**
 * Pagina maxima de los listados. El contrato (`@smartprop/shared`) no la acota y un `page` enorme obliga a la
 * base a recorrer y descartar `OFFSET` filas; con 1000 paginas de hasta 100 filas sobra para cualquier cartera.
 */
export const MAX_LIST_PAGE = 1000;
