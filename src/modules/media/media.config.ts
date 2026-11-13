import { MAX_MEDIA_PER_PROPERTY } from "@smartprop/shared";

/** Ajustes del modulo `media` (vienen de `config/env.ts`; los defaults son los del diseño). */
export interface MediaConfig {
  /** Tope de medios por inmueble. Nunca supera `MAX_MEDIA_PER_PROPERTY` (es el maximo del contrato de orden). */
  maxPerProperty: number;
  /** Firmas de subida y registros por hora (cada uno con su contador): por inmobiliaria y por usuario. */
  ratePerTenantPerHour: number;
  ratePerUserPerHour: number;
}

export const DEFAULT_MEDIA_CONFIG: MediaConfig = {
  maxPerProperty: MAX_MEDIA_PER_PROPERTY,
  ratePerTenantPerHour: 600,
  ratePerUserPerHour: 200,
};

export function resolveMediaConfig(overrides: Partial<MediaConfig> = {}): MediaConfig {
  const merged = { ...DEFAULT_MEDIA_CONFIG, ...overrides };
  return { ...merged, maxPerProperty: Math.min(merged.maxPerProperty, MAX_MEDIA_PER_PROPERTY) };
}

export const MEDIA_SCOPES = {
  signTenant: "media:sign:tenant",
  signUser: "media:sign:user",
  registerTenant: "media:register:tenant",
  registerUser: "media:register:user",
} as const;
