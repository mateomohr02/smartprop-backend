/**
 * Ajustes del modulo `leads` (variables `LEADS_*` de `config/env.ts`). Los valores por defecto son los de
 * produccion; las pruebas los reducen para llegar al limite sin generar miles de pedidos.
 */
export interface LeadsConfig {
  /** `POST /public/leads` por IP del SERVIDOR del sitio (capa generosa, previa a la firma). */
  publicIpPerMinute: number;
  /** `POST /public/leads` por inmobiliaria (capa posterior a la firma). */
  publicTenantPerMinute: number;
  /**
   * Envios por hora desde una misma IP de VISITANTE hacia un mismo tenant (L03: rate limit por IP). La IP la manda el
   * sitio dentro de la firma (`x-sp-client-ip`); solo se usa en memoria para derivar el hash del contador.
   */
  visitorIpPerHour: number;
  /** Envios por hora de un mismo email o telefono hacia un mismo tenant (corta el correo masivo a un tercero). */
  contactPerHour: number;
  /** Escrituras del CRM en el panel (alta manual, transiciones, notas, visitas) por minuto, por inmobiliaria. */
  writePerTenantPerMinute: number;
  /** Escrituras del CRM en el panel por minuto, por usuario de la sesion. */
  writePerUserPerMinute: number;
}

export const DEFAULT_LEADS_CONFIG: LeadsConfig = {
  publicIpPerMinute: 1_200,
  publicTenantPerMinute: 120,
  visitorIpPerHour: 10,
  contactPerHour: 5,
  writePerTenantPerMinute: 600,
  writePerUserPerMinute: 120,
};

export function resolveLeadsConfig(overrides: Partial<LeadsConfig> | undefined): LeadsConfig {
  return { ...DEFAULT_LEADS_CONFIG, ...overrides };
}

/** Scopes de los contadores de rate limit (se guardan hasheados junto con la clave). */
export const LEADS_SCOPES = {
  publicIp: "leads:public:ip",
  visitorIp: "leads:public:visitor",
  contactEmail: "leads:public:contact-email",
  contactPhone: "leads:public:contact-phone",
  writeTenant: "leads:write:tenant",
  writeUser: "leads:write:user",
} as const;

/** `Retry-After` (segundos) del 503 cuando Cloudflare Turnstile no responde: el sitio muestra WhatsApp. */
export const TURNSTILE_UNAVAILABLE_RETRY_AFTER_SECONDS = 30;

/** Pagina maxima de los listados del CRM (igual criterio que el inventario: un `page` enorme obliga a recorrer `OFFSET` filas). */
export const MAX_LEADS_LIST_PAGE = 1000;
