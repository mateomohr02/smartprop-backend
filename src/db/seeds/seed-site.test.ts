import { TenantSiteSchema } from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { describe, expect, it } from "vitest";
import { defaultSiteConfig } from "./data/default-site-config.js";
import { SeedSiteError, seedTenantSite } from "./seed-site.js";

/** Estas pruebas no tocan la base: la config y el dominio se validan ANTES de abrir la transaccion. */
const NO_DB = {
  transaction: () => {
    throw new Error("no deberia abrir una transaccion");
  },
} as unknown as Sequelize;

describe("config de sitio de desarrollo y pruebas", () => {
  it("defaultSiteConfig cumple TenantSiteSchema (contraste AA, idioma principal en cada texto)", () => {
    expect(TenantSiteSchema.safeParse(defaultSiteConfig()).success).toBe(true);
    const bilingual = defaultSiteConfig({ brandName: "Mohr", locales: ["es", "pt"] });
    expect(TenantSiteSchema.safeParse(bilingual).success).toBe(true);
    expect(bilingual.locales).toEqual({ default: "es", enabled: ["es", "pt"] });
    expect(bilingual.brand.name).toBe("Mohr");
  });

  it("el idioma principal puede ser otro", () => {
    expect(defaultSiteConfig({ locales: ["pt", "es"] }).locales.default).toBe("pt");
  });
});

describe("seedTenantSite: validacion previa", () => {
  it("rechaza una config invalida sin tocar la base", async () => {
    await expect(
      seedTenantSite(NO_DB, { tenantSlug: "inmo-a", config: { schemaVersion: 1 } }),
    ).rejects.toBeInstanceOf(SeedSiteError);
  });

  it("rechaza un dominio que no es un nombre DNS (IP, esquema, puerto, ruta)", async () => {
    for (const domain of [
      "http://a.example.com",
      "10.0.0.1",
      "a.example.com:8080",
      "a.com/x",
      "LOCALHOST",
    ]) {
      await expect(seedTenantSite(NO_DB, { tenantSlug: "inmo-a", domain })).rejects.toBeInstanceOf(
        SeedSiteError,
      );
    }
  });
});
