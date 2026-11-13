import { TenantSiteSchema, type TenantSite } from "@smartprop/shared";

/**
 * Configuracion de sitio de DESARROLLO Y PRUEBAS (no es un dato de negocio): un `TenantSite` valido y minimo
 * para cargar con `db:seed:site` o desde las pruebas. Las inmobiliarias reales la reciben del editor del
 * superadmin (M9). Sin datos personales: telefono y redes ficticios, textos genericos.
 */
export interface DefaultSiteConfigOptions {
  brandName?: string;
  /** Idiomas habilitados (el primero es el principal). Por defecto solo espanol. */
  locales?: ReadonlyArray<"es" | "pt" | "en">;
}

export function defaultSiteConfig(options: DefaultSiteConfigOptions = {}): TenantSite {
  const [main = "es", ...others] = options.locales ?? ["es"];
  const brandName = options.brandName ?? "Inmobiliaria de prueba";
  const text = (es: string): Record<string, string> => ({ [main]: es });
  return TenantSiteSchema.parse({
    schemaVersion: 1,
    brand: { name: brandName },
    theme: {
      colors: {
        primary: "#0B3D5C",
        onPrimary: "#FFFFFF",
        secondary: "#E8A33D",
        onSecondary: "#1A1A1A",
        background: "#FFFFFF",
        foreground: "#1A1A1A",
        surface: "#F3F5F7",
      },
      fontHeading: "montserrat",
    },
    locales: { default: main, enabled: [main, ...others] },
    contact: {
      phone: "+5493430000000",
      address: "Calle de prueba 123",
      hours: text("Lunes a viernes de 9 a 18"),
      social: {},
    },
    tracking: {},
    sections: [
      {
        type: "hero",
        enabled: true,
        props: { headline: text(`Bienvenidos a ${brandName}`) },
      },
      {
        type: "featured_listings",
        enabled: true,
        props: { title: text("Destacadas"), maxItems: 6 },
      },
    ],
    legal: {
      terms: {
        version: 1,
        title: text("Terminos y condiciones"),
        body: text("Texto de prueba de los terminos."),
      },
      privacy: {
        version: 1,
        title: text("Politica de privacidad"),
        body: text("Texto de prueba de la politica de privacidad."),
      },
    },
  });
}
