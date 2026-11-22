import {
  AA_NORMAL_TEXT,
  CLOUDINARY_ID_REGEX,
  HEX_COLOR_REGEX,
  contrastRatio,
  suggestTextColor,
} from "@smartprop/shared";
import { neutralizeVisitorText } from "./sanitize.js";

/**
 * Tema visual de un email: lo unico que el layout toma del `TenantSite` publicado de la inmobiliaria. Se arma SIEMPRE con
 * esta funcion pura, que filtra cada valor antes de que llegue a un atributo `style` o `src`:
 *  - colores: solo `#RRGGBB` (el regex del schema compartido); cualquier otra cosa cae al azul SmartProp. Jamas se
 *    interpola texto libre en un estilo.
 *  - texto sobre el primario: el `onPrimary` del tema si cumple AA (4,5:1); si no, blanco o negro segun el contraste.
 *  - logo: solo una URL de entrega de Cloudinary DEL MISMO tenant (`smartprop/<tenantId>/...`); un id de otro tenant o de
 *    otra carpeta se descarta (queda solo el nombre).
 *  - nombre: pasa por `neutralizeVisitorText` (sin controles, angulos ni enlaces); el layout lo escapa de nuevo.
 */
export interface EmailTheme {
  /** `#RRGGBB` en mayusculas. */
  primary: string;
  /** `#RRGGBB` con contraste AA sobre `primary`. */
  onPrimary: string;
  brandName: string;
  /** URL `https` de Cloudinary (PNG) o `null`: solo el nombre. */
  logoUrl: string | null;
}

export const SMARTPROP_BLUE = "#0046CE";
export const SMARTPROP_EMAIL_THEME: EmailTheme = Object.freeze({
  primary: SMARTPROP_BLUE,
  onPrimary: "#FFFFFF",
  brandName: "SmartProp",
  logoUrl: null,
});

const MAX_BRAND = 80;
const CLOUD_NAME = /^[A-Za-z0-9_-]{1,64}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** Alto del logo en el email (px de la transformacion; el layout lo muestra a la mitad para pantallas de alta densidad). */
const LOGO_HEIGHT = 96;
const LOGO_URL_PATTERN =
  /^https:\/\/res\.cloudinary\.com\/[A-Za-z0-9_-]{1,64}\/image\/upload\/f_png,h_96,c_fit\/[A-Za-z0-9_%./-]+\.png$/;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const asHex = (value: unknown): string | null =>
  typeof value === "string" && HEX_COLOR_REGEX.test(value) ? value.toUpperCase() : null;

/**
 * URL de entrega del logo para email. Gmail y Outlook no muestran SVG (el logo del tenant es SVG, D1.5), asi que se
 * pide a Cloudinary una version PNG de alto fijo. Devuelve `null` si cualquier pieza no es valida o no pertenece al tenant.
 */
export function buildEmailLogoUrl(input: {
  cloudName: string | undefined;
  tenantId: string;
  cloudinaryId: unknown;
}): string | null {
  const { cloudName, tenantId, cloudinaryId } = input;
  if (!cloudName || !CLOUD_NAME.test(cloudName)) return null;
  if (!UUID.test(tenantId)) return null;
  if (typeof cloudinaryId !== "string" || !CLOUDINARY_ID_REGEX.test(cloudinaryId)) return null;
  const prefix = `smartprop/${tenantId.toLowerCase()}/`;
  if (!cloudinaryId.startsWith(prefix) || cloudinaryId.length === prefix.length) return null;
  // El id publico no lleva extension; si la trae (`logo.svg`), se reemplaza por `.png`.
  const withoutExtension = cloudinaryId.replace(/\.[A-Za-z0-9]+$/, "");
  const path = withoutExtension.split("/").map(encodeURIComponent).join("/");
  const url = `https://res.cloudinary.com/${cloudName}/image/upload/f_png,h_${String(LOGO_HEIGHT)},c_fit/${path}.png`;
  return LOGO_URL_PATTERN.test(url) ? url : null;
}

export interface ResolveEmailThemeInput {
  /** `TenantSite.publishedConfig` tal como esta guardado (JSON sin validar), o `null` si nunca se publico. */
  publishedConfig: unknown;
  /** Tenant del job (contexto): el logo solo vale dentro de su carpeta. */
  tenantId: string;
  /** Nombre a mostrar si el sitio no trae uno valido (nombre del remitente o razon social). */
  fallbackName: string;
  /** `CLOUDINARY_CLOUD_NAME`; sin el no hay logo. */
  cloudName?: string | undefined;
}

/** Tema de un email de una inmobiliaria. Sin sitio publicado, o con un tema ausente o invalido: azul SmartProp. */
export function resolveEmailTheme(input: ResolveEmailThemeInput): EmailTheme {
  const fallbackName =
    neutralizeVisitorText(input.fallbackName, { max: MAX_BRAND }) ||
    SMARTPROP_EMAIL_THEME.brandName;
  const config = input.publishedConfig;
  if (!isRecord(config)) return { ...SMARTPROP_EMAIL_THEME, brandName: fallbackName };

  const brand = isRecord(config["brand"]) ? config["brand"] : null;
  const theme = isRecord(config["theme"]) ? config["theme"] : null;
  const colors = theme && isRecord(theme["colors"]) ? theme["colors"] : null;
  const primary = asHex(colors?.["primary"]);
  const siteName =
    typeof brand?.["name"] === "string"
      ? neutralizeVisitorText(brand["name"], { max: MAX_BRAND })
      : "";
  const brandName = siteName || fallbackName;
  if (!primary) return { ...SMARTPROP_EMAIL_THEME, brandName };

  let onPrimary = asHex(colors?.["onPrimary"]);
  if (!onPrimary || contrastRatio(onPrimary, primary) < AA_NORMAL_TEXT) {
    onPrimary = suggestTextColor(primary);
  }
  const logo = isRecord(brand?.["logo"]) ? brand["logo"] : null;
  const light = logo && isRecord(logo["light"]) ? logo["light"] : null;
  const logoUrl = buildEmailLogoUrl({
    cloudName: input.cloudName,
    tenantId: input.tenantId,
    cloudinaryId: light?.["cloudinaryId"],
  });
  return { primary, onPrimary, brandName, logoUrl };
}
