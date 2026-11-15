import { COMMERCIAL_INQUIRY_RATE_LIMIT } from "@smartprop/shared";

/** Ajustes del modulo `commercial` (M10-02). Los valores por defecto son los del diseño; las pruebas los reducen. */
export interface CommercialConfig {
  /** Envios por hora desde una misma IP de VISITANTE verificada (firmada por el servidor de SmartProp). */
  ipPerHour: number;
  /** Envios por hora con un mismo email (clave canonica): corta el correo masivo y el spam a un tercero. */
  emailPerHour: number;
}

export const DEFAULT_COMMERCIAL_CONFIG: CommercialConfig = {
  ipPerHour: COMMERCIAL_INQUIRY_RATE_LIMIT.max,
  emailPerHour: 3,
};

export function resolveCommercialConfig(
  overrides: Partial<CommercialConfig> | undefined,
): CommercialConfig {
  return { ...DEFAULT_COMMERCIAL_CONFIG, ...overrides };
}

export const COMMERCIAL_SCOPES = {
  ip: "commercial:inquiry:ip",
  email: "commercial:inquiry:email",
} as const;

/** Pagina maxima de la lista del backoffice. */
export const MAX_COMMERCIAL_LIST_PAGE = 1000;
