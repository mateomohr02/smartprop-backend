import { contrastRatio } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import {
  buildEmailLogoUrl,
  resolveEmailTheme,
  SMARTPROP_BLUE,
  SMARTPROP_EMAIL_THEME,
} from "./email-theme.js";

const TENANT = "3f2b8c1e-5d4a-4b6e-9a7c-1d2e3f4a5b6c";
const OTHER = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";

const site = (over: Record<string, unknown> = {}, logoId?: string) => ({
  brand: {
    name: "Inmobiliaria Mohr",
    ...(logoId ? { logo: { light: { cloudinaryId: logoId } } } : {}),
  },
  theme: { colors: { primary: "#0b3d5c", onPrimary: "#ffffff", ...over } },
});

describe("resolveEmailTheme", () => {
  it("usa el primario, el onPrimary y el nombre del sitio publicado (hex normalizado a mayusculas)", () => {
    expect(
      resolveEmailTheme({ publishedConfig: site(), tenantId: TENANT, fallbackName: "x" }),
    ).toEqual({
      primary: "#0B3D5C",
      onPrimary: "#FFFFFF",
      brandName: "Inmobiliaria Mohr",
      logoUrl: null,
    });
  });

  it("sin sitio publicado: azul SmartProp con texto blanco y el nombre de respaldo", () => {
    for (const publishedConfig of [null, undefined, "x", 3, []]) {
      expect(
        resolveEmailTheme({ publishedConfig, tenantId: TENANT, fallbackName: "Alfa" }),
      ).toEqual({ ...SMARTPROP_EMAIL_THEME, brandName: "Alfa" });
    }
    expect(SMARTPROP_EMAIL_THEME.primary).toBe(SMARTPROP_BLUE);
    expect(SMARTPROP_BLUE).toBe("#0046CE");
    expect(SMARTPROP_EMAIL_THEME.onPrimary).toBe("#FFFFFF");
  });

  it.each([
    ["no hex", "red"],
    ["css inyectado", "#fff;background:url(//evil.example)"],
    ["3 digitos", "#fff"],
    ["rgb()", "rgb(0,0,0)"],
    ["con comillas", '#000000" onload="x'],
    ["numero", 123],
    ["vacio", ""],
  ])("primario invalido (%s): cae al azul SmartProp, nunca se interpola", (_label, primary) => {
    const theme = resolveEmailTheme({
      publishedConfig: site({ primary }),
      tenantId: TENANT,
      fallbackName: "Alfa",
    });
    expect(theme.primary).toBe(SMARTPROP_BLUE);
    expect(theme.onPrimary).toBe("#FFFFFF");
    expect(theme.brandName).toBe("Inmobiliaria Mohr");
  });

  it("tema ausente o sin colores: azul SmartProp", () => {
    for (const config of [{ brand: { name: "X" } }, { theme: {} }, { theme: { colors: [] } }]) {
      expect(
        resolveEmailTheme({ publishedConfig: config, tenantId: TENANT, fallbackName: "Alfa" })
          .primary,
      ).toBe(SMARTPROP_BLUE);
    }
  });

  it("onPrimary que no cumple AA (o invalido): blanco o negro segun el contraste", () => {
    // Amarillo con texto blanco: 1,07:1 -> negro.
    const yellow = resolveEmailTheme({
      publishedConfig: site({ primary: "#FFEB3B", onPrimary: "#FFFFFF" }),
      tenantId: TENANT,
      fallbackName: "x",
    });
    expect(yellow.onPrimary).toBe("#000000");
    // Azul oscuro con texto gris oscuro: -> blanco.
    const navy = resolveEmailTheme({
      publishedConfig: site({ primary: "#001F5B", onPrimary: "#333333" }),
      tenantId: TENANT,
      fallbackName: "x",
    });
    expect(navy.onPrimary).toBe("#FFFFFF");
    const invalid = resolveEmailTheme({
      publishedConfig: site({ primary: "#001F5B", onPrimary: "azul" }),
      tenantId: TENANT,
      fallbackName: "x",
    });
    expect(invalid.onPrimary).toBe("#FFFFFF");
    for (const theme of [yellow, navy, invalid]) {
      expect(contrastRatio(theme.onPrimary, theme.primary)).toBeGreaterThanOrEqual(4.5);
    }
  });

  it("un onPrimary del tema que ya cumple AA se respeta", () => {
    const theme = resolveEmailTheme({
      publishedConfig: site({ primary: "#FFEB3B", onPrimary: "#1A1A1A" }),
      tenantId: TENANT,
      fallbackName: "x",
    });
    expect(theme.onPrimary).toBe("#1A1A1A");
  });

  it("el nombre sale saneado: sin angulos, sin enlaces, truncado", () => {
    const theme = resolveEmailTheme({
      publishedConfig: {
        ...site(),
        brand: { name: "<b>Alfa</b> https://evil.example.com " + "x".repeat(200) },
      },
      tenantId: TENANT,
      fallbackName: "y",
    });
    expect(theme.brandName).not.toMatch(/[<>]/);
    expect(theme.brandName).not.toContain("evil.example.com");
    expect(theme.brandName.length).toBeLessThanOrEqual(80);
  });

  it("nombre del sitio vacio o ausente: usa el de respaldo", () => {
    const theme = resolveEmailTheme({
      publishedConfig: { ...site(), brand: { name: "   " } },
      tenantId: TENANT,
      fallbackName: "Respaldo",
    });
    expect(theme.brandName).toBe("Respaldo");
  });
});

describe("buildEmailLogoUrl · solo la carpeta del propio tenant", () => {
  const ok = (cloudinaryId: unknown, cloudName: string | undefined = "demo") =>
    buildEmailLogoUrl({ cloudName, tenantId: TENANT, cloudinaryId });

  it("arma una URL https de Cloudinary en PNG para el logo del tenant", () => {
    expect(ok(`smartprop/${TENANT}/site/logo`)).toBe(
      `https://res.cloudinary.com/demo/image/upload/f_png,h_96,c_fit/smartprop/${TENANT}/site/logo.png`,
    );
    // Si el id trae extension (`.svg`), se reemplaza.
    expect(ok(`smartprop/${TENANT}/site/logo.svg`)).toBe(
      `https://res.cloudinary.com/demo/image/upload/f_png,h_96,c_fit/smartprop/${TENANT}/site/logo.png`,
    );
  });

  it.each([
    ["de otro tenant", `smartprop/${OTHER}/site/logo`],
    ["otra carpeta", "tenants/mohr/logo-claro"],
    ["sin carpeta de tenant", "smartprop/logo"],
    ["solo el prefijo", `smartprop/${TENANT}/`],
    ["traversal", `smartprop/${TENANT}/../${OTHER}/logo`],
    ["no es texto", 42],
    ["con espacios", `smartprop/${TENANT}/mi logo`],
    ["con query", `smartprop/${TENANT}/logo?x=1`],
    ["url completa", "https://evil.example.com/smartprop/x/logo"],
  ])("rechaza un logo %s", (_label, id) => {
    expect(ok(id)).toBeNull();
  });

  it("sin cloud name, o con uno que no es un nombre (inyeccion de host), no hay logo", () => {
    expect(
      buildEmailLogoUrl({
        cloudName: undefined,
        tenantId: TENANT,
        cloudinaryId: `smartprop/${TENANT}/site/logo`,
      }),
    ).toBeNull();
    expect(ok(`smartprop/${TENANT}/site/logo`, "")).toBeNull();
    expect(ok(`smartprop/${TENANT}/site/logo`, "evil.com/x")).toBeNull();
    expect(ok(`smartprop/${TENANT}/site/logo`, "a@b")).toBeNull();
  });

  it("un tenant id que no es UUID no arma nada", () => {
    expect(
      buildEmailLogoUrl({ cloudName: "demo", tenantId: "../x", cloudinaryId: "smartprop/../x/l" }),
    ).toBeNull();
  });

  it("el logo del tema se usa solo si pertenece al tenant del job", () => {
    const own = resolveEmailTheme({
      publishedConfig: site({}, `smartprop/${TENANT}/site/logo`),
      tenantId: TENANT,
      fallbackName: "x",
      cloudName: "demo",
    });
    expect(own.logoUrl).toContain(`/smartprop/${TENANT}/site/logo.png`);
    const foreign = resolveEmailTheme({
      publishedConfig: site({}, `smartprop/${OTHER}/site/logo`),
      tenantId: TENANT,
      fallbackName: "x",
      cloudName: "demo",
    });
    expect(foreign.logoUrl).toBeNull();
    expect(foreign.primary).toBe("#0B3D5C");
  });
});
