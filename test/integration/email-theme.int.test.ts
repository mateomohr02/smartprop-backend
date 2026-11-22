import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeEmailSender } from "../../src/integrations/email/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { registerEmailHandlers } from "../../src/worker/handlers/index.js";
import { insertJob } from "../../test-utils/outbox.js";
import type { AuthHarness } from "../../test-utils/auth-harness.js";
import { startLeadsWorld, type LeadsWorld } from "../../test-utils/leads-world.js";

type Tenant = "a" | "b";
interface SiteConfig {
  brand: { name: string; logo?: unknown };
  theme: { colors: Record<string, unknown> };
}

const FALLBACK = "avisos@smartprop.example.com";
const BASE = "https://app.example.com";
const CLOUD = "democloud";
const RED = "#B5121B";
const GREEN = "#0B6E4F";
const SMARTPROP_BLUE = "#0046CE";

/**
 * Emails con el tema de la inmobiliaria (L03, D29, L11). Postgres real con RLS (rol `app`) y el envio FALSO. El tema sale de
 * `TenantSite.publishedConfig` leido DENTRO de la transaccion del tenant del job: un lead de A usa el color de A y NUNCA el de
 * B (aislamiento); sin sitio publicado o con un tema invalido, el azul SmartProp; el logo solo si es de la carpeta del propio
 * tenant. El outbox sigue llevando solo ids.
 */
describe("worker · emails con el tema de la inmobiliaria", () => {
  let world: LeadsWorld;
  let h: AuthHarness;
  const sender = new FakeEmailSender();
  const logs: unknown[] = [];
  const logger = {
    info: (o: unknown) => logs.push(o),
    warn: (o: unknown) => logs.push(o),
    error: (o: unknown) => logs.push(o),
  };

  beforeAll(async () => {
    world = await startLeadsWorld();
    h = world.h;
  }, 240_000);
  beforeEach(async () => {
    await world.reset();
    sender.reset();
    logs.length = 0;
  });
  afterAll(async () => {
    await world?.close();
  });

  const run = (tenants: Tenant[] = ["a"]) => {
    const registry = new HandlerRegistry();
    registerEmailHandlers(registry, {
      sequelize: h.sequelize,
      sender,
      logger,
      maxAttempts: 5,
      fallbackFromAddress: FALLBACK,
      confirmationPerTenantPerHour: 60,
      confirmationPerRecipientPerDay: 3,
      adminAlertRecipients: ["alertas@smartprop.example.com"],
      appBaseUrl: BASE,
      logoCloudName: CLOUD,
    });
    return createOutboxRunner({
      sequelize: h.sequelize,
      registry,
      logger,
      jitter: () => 0,
      config: { maxAttempts: 5, backoffBaseMs: 1_000, backoffMaxMs: 60_000 },
    }).runOnce(h.clock, { tenantIds: tenants.map((t) => world.tenantId[t]) });
  };

  /** Edita la config publicada del tenant (como `migrator`, solo siembra). */
  const editSite = async (tenant: Tenant, edit: (config: SiteConfig) => void) => {
    const { rows } = await h.migrator.query<{ publishedConfig: SiteConfig }>(
      `SELECT "publishedConfig" FROM "TenantSite" WHERE "tenantId" = $1`,
      [world.tenantId[tenant]],
    );
    const config = rows[0]!.publishedConfig;
    edit(config);
    await h.migrator.query(
      `UPDATE "TenantSite" SET "publishedConfig" = $2::jsonb WHERE "tenantId" = $1`,
      [world.tenantId[tenant], JSON.stringify(config)],
    );
  };
  const setColors = (tenant: Tenant, primary: string, onPrimary = "#FFFFFF") =>
    editSite(tenant, (config) => {
      config.theme.colors.primary = primary;
      config.theme.colors.onPrimary = onPrimary;
    });

  const submit = async (tenant: Tenant, fields: Record<string, unknown> = {}) => {
    const res = await world.submit(tenant, fields);
    expect(res.status).toBe(201);
  };

  const htmlOf = (mail: { html?: string | undefined }): string => {
    expect(mail.html, "el email lleva parte HTML").toBeTypeOf("string");
    return mail.html!;
  };

  describe("consultas (L03)", () => {
    it("el lead de A usa el color de A y nunca el de B; el de B, el de B", async () => {
      await setColors("a", RED);
      await setColors("b", GREEN);
      await submit("a", { email: "juana@example.com", listingId: world.listingId.a });
      await submit("b", { email: "pedro@example.com", listingId: world.listingId.b });
      await run(["a", "b"]);

      const noticeA = sender.to(h.seed.a.agentEmail)[0] ?? sender.to(h.seed.a.ownerEmail)[0]!;
      const confirmationA = sender.to("juana@example.com")[0]!;
      for (const mail of [noticeA, confirmationA]) {
        const html = htmlOf(mail);
        expect(html).toContain(`bgcolor="${RED}"`);
        expect(html).not.toContain(GREEN);
        expect(html).not.toContain(SMARTPROP_BLUE);
        // El nombre del encabezado es el del sitio de A, nunca el de B.
        expect(html).toContain("Inmobiliaria A de prueba");
        expect(html).not.toContain("Inmobiliaria B de prueba");
      }
      // El aviso lleva el boton con el primario de A hacia el panel.
      expect(htmlOf(noticeA)).toContain(`<td align="center" bgcolor="${RED}"`);
      expect(htmlOf(noticeA)).toContain(`href="${BASE}/smartprop/panel/leads"`);

      const noticeB = sender.sent.find(
        (mail) =>
          mail.subject.startsWith("Nueva consulta") &&
          mail.to.some((to) => [h.seed.b.agentEmail, h.seed.b.ownerEmail].includes(to)),
      )!;
      const confirmationB = sender.to("pedro@example.com")[0]!;
      for (const mail of [noticeB, confirmationB]) {
        expect(htmlOf(mail)).toContain(`bgcolor="${GREEN}"`);
        expect(htmlOf(mail)).not.toContain(RED);
        expect(htmlOf(mail)).not.toContain("Inmobiliaria A de prueba");
      }
    });

    it("un cambio de tema se ve en el email siguiente (se lee al enviar, no al encolar)", async () => {
      await setColors("a", RED);
      await submit("a", { email: "juana@example.com" });
      await setColors("a", GREEN); // el tema cambia con el job ya encolado
      await run();
      expect(htmlOf(sender.to("juana@example.com")[0]!)).toContain(`bgcolor="${GREEN}"`);
      expect(htmlOf(sender.to("juana@example.com")[0]!)).not.toContain(RED);
    });

    it("sin sitio publicado: azul SmartProp con texto blanco y el nombre del remitente", async () => {
      await h.migrator.query(
        `UPDATE "TenantSite" SET "publishedConfig" = NULL, "publishedVersion" = 0, "publishedAt" = NULL WHERE "tenantId" = $1`,
        [world.tenantId.a],
      );
      await submit("a", { email: "juana@example.com" });
      await run();
      const html = htmlOf(sender.to("juana@example.com")[0]!);
      expect(html).toContain(`bgcolor="${SMARTPROP_BLUE}"`);
      expect(html).not.toContain(RED);
      expect(html).toContain(h.seed.a.slug);
    });

    it("sin fila de TenantSite: azul SmartProp", async () => {
      await h.migrator.query(`DELETE FROM "TenantSiteVersion" WHERE "tenantId" = $1`, [
        world.tenantId.a,
      ]);
      await h.migrator.query(`DELETE FROM "TenantSite" WHERE "tenantId" = $1`, [world.tenantId.a]);
      await submit("a", { email: "juana@example.com" });
      await run();
      expect(htmlOf(sender.to("juana@example.com")[0]!)).toContain(`bgcolor="${SMARTPROP_BLUE}"`);
    });

    it.each([
      ["color con CSS inyectado", "#fff;background:url(//evil.example)"],
      ["color con comillas", '#000000" onload="x'],
      ["color que no es hex", "rojo"],
    ])("tema invalido (%s): azul SmartProp y nada del valor llega al HTML", async (_label, bad) => {
      await setColors("a", bad);
      await submit("a", { email: "juana@example.com" });
      await run();
      for (const mail of sender.sent) {
        const html = htmlOf(mail);
        expect(html).toContain(`bgcolor="${SMARTPROP_BLUE}"`);
        expect(html).not.toContain("evil.example");
        expect(html).not.toContain("onload");
      }
      expect(sender.sent.length).toBeGreaterThan(0);
    });

    it("onPrimary sin contraste AA: el boton cae a blanco o negro legible", async () => {
      await setColors("a", "#FFEB3B", "#FFFFFF");
      await submit("a", { email: "juana@example.com" });
      await run();
      const notice = sender.sent.find((mail) => mail.subject.startsWith("Nueva consulta"))!;
      expect(htmlOf(notice)).toMatch(/color:#000000;text-decoration:none/);
    });

    it("el logo del propio tenant se muestra como PNG de Cloudinary", async () => {
      const own = `smartprop/${world.tenantId.a}/site/logo`;
      await editSite("a", (config) => {
        config.brand.logo = { light: { cloudinaryId: own } };
      });
      await submit("a", { email: "juana@example.com" });
      await run();
      const withLogo = htmlOf(sender.to("juana@example.com")[0]!);
      expect(withLogo).toContain(
        `src="https://res.cloudinary.com/${CLOUD}/image/upload/f_png,h_96,c_fit/${own}.png"`,
      );
    });

    it("el logo de otra inmobiliaria se descarta: el encabezado lleva solo el nombre", async () => {
      await editSite("a", (config) => {
        config.brand.logo = { light: { cloudinaryId: `smartprop/${world.tenantId.b}/site/logo` } };
      });
      await submit("a", { email: "otra@example.com" });
      await run();
      const foreign = htmlOf(sender.to("otra@example.com")[0]!);
      expect(foreign).not.toContain("<img");
      expect(foreign).not.toContain(world.tenantId.b);
      expect(foreign).toContain("Inmobiliaria A de prueba");
    });

    it("el outbox sigue llevando solo ids: ni colores ni nombres", async () => {
      await setColors("a", RED);
      await submit("a", { email: "juana@example.com" });
      const { rows } = await h.migrator.query<{ payload: Record<string, unknown> }>(
        `SELECT "payload" FROM "OutboxJob" WHERE "type" = 'email'`,
      );
      for (const row of rows) {
        expect(Object.keys(row.payload).sort()).toEqual(["activityId", "leadId", "template"]);
        expect(JSON.stringify(row.payload)).not.toContain(RED);
      }
      await run();
      // Los logs no llevan el HTML, los colores ni direcciones.
      const serialized = JSON.stringify(logs);
      expect(serialized).not.toContain(RED);
      expect(serialized).not.toContain("juana@example.com");
      expect(serialized).not.toContain("<table");
    });
  });

  describe("emails de cuenta (D29) y avisos de suscripcion (L11)", () => {
    const enqueue = (tenant: Tenant, payload: Record<string, unknown>) =>
      insertJob(h.migrator, {
        tenantId: world.tenantId[tenant],
        key: `${world.tenantId[tenant]}:${randomUUID()}`,
        nextRunAt: h.clock.now(),
        payload,
      });

    it("password_changed: el usuario de A recibe el aviso con el color de A (y el de B, el de B)", async () => {
      await setColors("a", RED);
      await setColors("b", GREEN);
      await enqueue("a", { template: "password_changed", userId: h.seed.a.ownerId });
      await enqueue("b", { template: "password_changed", userId: h.seed.b.ownerId });
      await run(["a", "b"]);
      const toA = sender.to(h.seed.a.ownerEmail)[0]!;
      const toB = sender.to(h.seed.b.ownerEmail)[0]!;
      expect(htmlOf(toA)).toContain(`bgcolor="${RED}"`);
      expect(htmlOf(toA)).not.toContain(GREEN);
      expect(htmlOf(toB)).toContain(`bgcolor="${GREEN}"`);
      expect(htmlOf(toB)).not.toContain(RED);
      // Salen del dominio de SmartProp (RT-09), con el estilo de la inmobiliaria.
      expect(toA.from.address).toBe(FALLBACK);
      expect(toA.text).not.toMatch(/<[a-z!/]/i);
    });

    it("subscription_reactivated: el aviso al titular usa el color de su inmobiliaria", async () => {
      await setColors("a", RED);
      await enqueue("a", { template: "subscription_reactivated", subscriptionId: randomUUID() });
      await run();
      const mail = sender.to(h.seed.a.ownerEmail)[0]!;
      expect(htmlOf(mail)).toContain(`bgcolor="${RED}"`);
      expect(htmlOf(mail)).not.toContain(GREEN);
    });

    it("un tenant sin sitio publicado recibe el aviso de cuenta en azul SmartProp", async () => {
      await h.migrator.query(
        `UPDATE "TenantSite" SET "publishedConfig" = NULL, "publishedVersion" = 0, "publishedAt" = NULL WHERE "tenantId" = $1`,
        [world.tenantId.a],
      );
      await enqueue("a", { template: "password_changed", userId: h.seed.a.ownerId });
      await run();
      expect(htmlOf(sender.to(h.seed.a.ownerEmail)[0]!)).toContain(`bgcolor="${SMARTPROP_BLUE}"`);
    });
  });

  describe("alertas al equipo (admin_alert): azul SmartProp, con o sin tenant", () => {
    it("la alerta de un tenant con tema propio sale en azul SmartProp", async () => {
      await setColors("a", RED);
      await insertJob(h.migrator, {
        tenantId: world.tenantId.a,
        type: "admin_alert",
        key: `${world.tenantId.a}:alert`,
        nextRunAt: h.clock.now(),
        payload: { exportId: randomUUID(), event: "export.requested" },
      });
      await run();
      const mail = sender.to("alertas@smartprop.example.com")[0]!;
      expect(htmlOf(mail)).toContain(`bgcolor="${SMARTPROP_BLUE}"`);
      expect(htmlOf(mail)).not.toContain(RED);
    });
  });
});
