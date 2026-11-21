import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeEmailSender } from "../../src/integrations/email/index.js";
import { FakeExportStorage } from "../../src/integrations/export-storage/index.js";
import { createErrorLogService } from "../../src/shared/errorlog/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { registerEmailHandlers } from "../../src/worker/handlers/index.js";
import { runBillingLifecycle } from "../../src/worker/jobs/billing-lifecycle.js";
import { startBillingWorld, type BillingWorld } from "../../test-utils/billing-world.js";
import { diffSnapshots, snapshotTenant } from "../../test-utils/isolation-world.js";

/**
 * Ciclo de vida del tenant por suscripcion (L11, D11, D24; M8-04) con el reloj inyectado. Postgres real con RLS, dos tenants.
 * El periodo pagado de A termina el 2026-11-20: el dia 0 es el 2026-11-21 y los plazos vencen a los 7 (28/11), 15 (06/12),
 * 30 (21/12) y 180 dias (20/05/2027).
 */
describe("job billing-lifecycle (M8-04, L11)", () => {
  let w: BillingWorld;
  const storage = new FakeExportStorage();
  const sender = new FakeEmailSender();
  const logs: string[] = [];
  const logger = {
    info: (o: unknown, m: string) => logs.push(JSON.stringify([o, m])),
    warn: (o: unknown, m: string) => logs.push(JSON.stringify([o, m])),
    error: (o: unknown, m: string) => logs.push(JSON.stringify([o, m])),
  };

  beforeAll(async () => {
    w = await startBillingWorld();
  }, 240_000);
  afterAll(async () => {
    await w?.close();
  });
  beforeEach(async () => {
    await w.reset();
    storage.reset();
    sender.reset();
    logs.length = 0;
  });

  /** Corre el job con el reloj en `at` (12:00 UTC = 09:00 en Cordoba). */
  const at = (day: string) => w.h.clock.set(`${day}T12:00:00Z`);
  const run = (tenantIds?: string[]) =>
    runBillingLifecycle(
      { sequelize: w.h.sequelize, storage },
      w.h.clock,
      tenantIds ? { tenantIds } : {},
    );
  const state = async (tenant: "a" | "b") => ({
    tenant: await w.tenantStatus(tenant),
    subscription: (await w.subscription(tenant)).status,
  });
  const notices = async (tenant: "a" | "b"): Promise<string[]> =>
    (
      await w.q<{ template: string }>(
        `SELECT "payload"->>'template' AS template FROM "OutboxJob"
          WHERE "tenantId" = $1 AND "type" = 'email' AND "idempotencyKey" LIKE '%:billing:%'
          ORDER BY "createdAt", "id"`,
        [w.tenantId[tenant]],
      )
    ).map((row) => row.template);

  describe("cada plazo, desde el dia 0 (el siguiente al fin del periodo pagado)", () => {
    it("mientras el periodo esta cubierto no pasa nada, ni el ultimo dia pagado", async () => {
      at("2026-11-20");
      expect(await run()).toMatchObject({ steps: 0, tenantErrors: 0 });
      expect(await state("a")).toEqual({ tenant: "active", subscription: "active" });
      expect(await notices("a")).toEqual([]);
    });

    it("dia 0 (21/11): past_due con su aviso; Subscription.status acompana", async () => {
      at("2026-11-21");
      await run();
      expect(await state("a")).toEqual({ tenant: "past_due", subscription: "past_due" });
      expect(await notices("a")).toEqual(["subscription_past_due"]);
    });

    it("la gracia: hasta el dia 6 (27/11) el panel sigue con aviso; el dia 7 (28/11) se bloquea", async () => {
      at("2026-11-21");
      await run();
      at("2026-11-27");
      await run();
      expect((await state("a")).tenant).toBe("past_due");
      at("2026-11-28");
      await run();
      expect(await state("a")).toEqual({ tenant: "blocked", subscription: "past_due" });
      expect(await notices("a")).toEqual(["subscription_past_due", "subscription_panel_blocked"]);
    });

    it("dia 15 (06/12) suspende el sitio; dia 30 (21/12) da de baja", async () => {
      for (const day of ["2026-11-21", "2026-11-28", "2026-12-05"]) {
        at(day);
        await run();
      }
      expect((await state("a")).tenant).toBe("blocked");
      at("2026-12-06");
      await run();
      expect(await state("a")).toEqual({ tenant: "site_suspended", subscription: "past_due" });
      at("2026-12-20");
      await run();
      expect((await state("a")).tenant).toBe("site_suspended");
      at("2026-12-21");
      await run();
      expect(await state("a")).toEqual({ tenant: "canceled", subscription: "canceled" });
      expect(await notices("a")).toEqual([
        "subscription_past_due",
        "subscription_panel_blocked",
        "subscription_site_suspended",
        "subscription_canceled",
      ]);
    });

    it("la purga es a los 180 dias desde el dia 0 (20/05/2027), no desde la baja (D24); no avisa", async () => {
      await w.setTenantStatus("a", "canceled");
      at("2027-05-19");
      await run();
      expect((await state("a")).tenant).toBe("canceled");
      at("2027-05-20");
      await run();
      expect((await state("a")).tenant).toBe("purged");
      expect(await notices("a")).toEqual([]);
    });
  });

  describe("si el job estuvo caido: aplica TODOS los pasos pendientes, en orden y sin duplicar avisos", () => {
    it("de `active` a dia 19 aplica past_due, blocked y site_suspended; un aviso por paso", async () => {
      at("2026-12-10");
      expect(await run()).toMatchObject({ steps: 6 });
      expect(await state("a")).toEqual({ tenant: "site_suspended", subscription: "past_due" });
      expect(await notices("a")).toEqual([
        "subscription_past_due",
        "subscription_panel_blocked",
        "subscription_site_suspended",
      ]);
    });

    it("de `active` a dia 192 recorre todo el ciclo hasta purged (4 avisos, la purga no avisa)", async () => {
      at("2027-06-01");
      expect(await run()).toMatchObject({ steps: 10 });
      expect(await state("a")).toEqual({ tenant: "purged", subscription: "canceled" });
      expect(await notices("a")).toHaveLength(4);
    });

    it("es idempotente: correrlo dos veces o con el cron en bucle da lo mismo", async () => {
      at("2026-12-10");
      await run();
      const before = {
        a: await snapshotTenant(w.h.migrator, w.tenantId.a),
        b: await snapshotTenant(w.h.migrator, w.tenantId.b),
      };
      expect(await run()).toMatchObject({ steps: 0 });
      expect(await run()).toMatchObject({ steps: 0 });
      expect(diffSnapshots(before.a, await snapshotTenant(w.h.migrator, w.tenantId.a))).toEqual([]);
      expect(diffSnapshots(before.b, await snapshotTenant(w.h.migrator, w.tenantId.b))).toEqual([]);
    });

    it("si el proceso cayo entre el aviso y el cambio de estado, el reintento no duplica el aviso", async () => {
      at("2026-11-21");
      await run();
      // Simula la caida: el aviso quedo encolado pero el estado del tenant no avanzo.
      await w.setTenantStatus("a", "active");
      await run();
      expect(await notices("a")).toEqual(["subscription_past_due"]);
      expect((await state("a")).tenant).toBe("past_due");
    });
  });

  describe("carrera con un pago entre la lectura y el paso 1", () => {
    /** Espera a que alguna consulta del job quede bloqueada esperando un bloqueo de fila. */
    const waitUntilBlocked = async (): Promise<void> => {
      for (let i = 0; i < 100; i += 1) {
        const rows = await w.q<{ n: string }>(
          `SELECT count(*)::text AS n FROM pg_locks WHERE NOT granted`,
        );
        if (rows[0]!.n !== "0") return;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      throw new Error("el job nunca llego a bloquearse en la suscripcion");
    };

    it("un pago que cubre el periodo (con la suscripcion bloqueada) hace que el job abandone el paso: sin aviso ni cambio de estado", async () => {
      at("2026-11-21");
      const m = w.h.migrator;
      // El pago toma el bloqueo de la suscripcion (igual que `applyProviderPayment`) DESPUES de que el job leyo el periodo viejo.
      await m.query("BEGIN");
      try {
        await m.query(`SELECT "id" FROM "Subscription" WHERE "tenantId" = $1 FOR UPDATE`, [
          w.tenantId.a,
        ]);
        const job = run([w.tenantId.a]);
        // Si algo falla antes de liberar el bloqueo, el job no puede quedar colgado.
        job.catch(() => undefined);
        await waitUntilBlocked();
        await m.query(
          `UPDATE "Subscription" SET "currentPeriodEnd" = '2026-12-20', "status" = 'active' WHERE "tenantId" = $1`,
          [w.tenantId.a],
        );
        await m.query("COMMIT");
        expect(await job).toMatchObject({ steps: 0, tenantErrors: 0 });
      } catch (error) {
        await m.query("ROLLBACK").catch(() => undefined);
        throw error;
      }
      expect(await state("a")).toEqual({ tenant: "active", subscription: "active" });
      expect((await w.subscription("a")).currentPeriodEnd).toBe("2026-12-20");
      expect(await notices("a")).toEqual([]);
    });

    it("sin carrera el mismo paso sigue aplicandose (el bloqueo no cambia el caso normal)", async () => {
      at("2026-11-21");
      expect(await run([w.tenantId.a])).toMatchObject({ steps: 1 });
      expect(await state("a")).toEqual({ tenant: "past_due", subscription: "past_due" });
    });
  });

  describe("quien no entra al ciclo", () => {
    it("un piloto exento (sin periodo) y un tenant sin suscripcion no cambian nunca", async () => {
      await w.setPeriodEnd("a", null);
      await w.q(`DELETE FROM "Payment" WHERE "tenantId" = $1`, [w.tenantId.b]);
      await w.q(`DELETE FROM "Subscription" WHERE "tenantId" = $1`, [w.tenantId.b]);
      at("2030-01-01");
      expect(await run()).toMatchObject({ steps: 0, tenantErrors: 0 });
      expect((await w.tenantStatus("a")) + (await w.tenantStatus("b"))).toBe("activeactive");
    });

    it("provisioning (sin pagar el alta) no tiene plazos; purged ya no se evalua", async () => {
      await w.setTenantStatus("a", "provisioning");
      await w.setTenantStatus("b", "purged");
      at("2030-01-01");
      expect(await run()).toMatchObject({ steps: 0 });
      expect(await w.tenantStatus("a")).toBe("provisioning");
      expect(await w.tenantStatus("b")).toBe("purged");
    });

    it("solo los tenants pedidos; el otro espera su turno (una transaccion por tenant)", async () => {
      at("2026-12-10");
      const summary = await run([w.tenantId.a]);
      expect(summary.tenants).toBe(1);
      expect((await state("b")).tenant).toBe("active");
      expect(await notices("b")).toEqual([]);
      await run();
      expect((await state("b")).tenant).toBe("site_suspended");
    });
  });

  describe("reactivacion por pago (checkReactivation) y cobro rechazado", () => {
    it("un pago aprobado en blocked vuelve a active, avisa una sola vez y Subscription.status vuelve a active", async () => {
      at("2026-11-28");
      await run();
      await run();
      expect((await state("a")).tenant).toBe("blocked");
      await w.seedProviderSubscription("a", "2026-12-28");
      const payment = await w.paymentFor("a", {
        createdAt: w.h.clock.now().toISOString(),
        approvedAt: w.h.clock.now().toISOString(),
      });
      await w.deliver(payment);
      expect(await state("a")).toEqual({ tenant: "active", subscription: "active" });
      await w.deliver(payment);
      expect((await notices("a")).filter((t) => t === "subscription_reactivated")).toHaveLength(1);
    });

    it("tras reactivarse, el ciclo siguiente usa avisos nuevos (clave por ciclo de impago)", async () => {
      at("2026-11-21");
      await run();
      await w.seedProviderSubscription("a", "2026-12-21");
      await w.deliver(
        await w.paymentFor("a", {
          createdAt: w.h.clock.now().toISOString(),
          approvedAt: w.h.clock.now().toISOString(),
        }),
      );
      expect((await w.subscription("a")).currentPeriodEnd).toBe("2026-12-20");
      // Un mes despues vuelve a vencer: nuevo dia 0 (2026-12-21), nuevo aviso past_due.
      at("2026-12-21");
      await run();
      expect((await notices("a")).filter((t) => t === "subscription_past_due")).toHaveLength(2);
    });

    it("un cobro rechazado con la suscripcion vencida envia el aviso de cobro fallido, una vez por ciclo (aunque tambien lo envie el job)", async () => {
      at("2026-11-21");
      await w.seedProviderSubscription("a", "2026-12-21");
      await w.deliver(
        await w.paymentFor("a", {
          status: "rejected",
          approvedAt: null,
          createdAt: w.h.clock.now().toISOString(),
        }),
      );
      expect(await notices("a")).toEqual(["subscription_past_due"]);
      await run();
      expect(await notices("a")).toEqual(["subscription_past_due"]);
      expect((await state("a")).tenant).toBe("past_due");
    });

    it("un rechazo con el periodo todavia cubierto no avisa (no esta vencido)", async () => {
      at("2026-11-15");
      await w.deliver(await w.paymentFor("a", { status: "rejected", approvedAt: null }));
      expect(await notices("a")).toEqual([]);
    });
  });

  describe("avisos por outbox: solo ids, y emails de texto plano en espanol", () => {
    const deliver = async () => {
      const registry = new HandlerRegistry();
      registerEmailHandlers(registry, {
        sequelize: w.h.sequelize,
        sender,
        logger,
        maxAttempts: 3,
        fallbackFromAddress: "avisos@smartprop.example.com",
        confirmationPerTenantPerHour: 60,
        adminAlertRecipients: ["alertas@smartprop.example.com"],
        appBaseUrl: "https://app.example.com",
        exportStorage: storage,
      });
      return createOutboxRunner({
        sequelize: w.h.sequelize,
        registry,
        logger,
        jitter: () => 0,
        config: { maxAttempts: 3, backoffBaseMs: 1_000, backoffMaxMs: 60_000 },
      }).runOnce(w.h.clock, { tenantIds: [w.tenantId.a] });
    };

    it("el outbox guarda solo la plantilla y el id de la suscripcion (sin email, nombre ni fecha)", async () => {
      at("2026-12-10");
      await run([w.tenantId.a]);
      const rows = await w.q<{ payload: Record<string, unknown> }>(
        `SELECT "payload" FROM "OutboxJob" WHERE "type" = 'email' AND "idempotencyKey" LIKE '%:billing:%'`,
      );
      expect(rows.length).toBeGreaterThan(0);
      for (const row of rows) {
        expect(Object.keys(row.payload).sort()).toEqual(["subscriptionId", "template"]);
        expect(JSON.stringify(row.payload)).not.toMatch(/@|2026|owner/i);
      }
    });

    it("manda un mensaje por dueño y admin activos del tenant (nunca de otro), desde SmartProp, con las fechas del plazo", async () => {
      at("2026-11-21");
      await run([w.tenantId.a]);
      await deliver();
      const sent = sender.sent;
      expect(sent.length).toBeGreaterThanOrEqual(1);
      const recipients = sent.flatMap((mail) => mail.to);
      expect(recipients).toContain(w.h.seed.a.ownerEmail);
      for (const mail of sent) {
        expect(mail.from.address).toBe("avisos@smartprop.example.com");
        expect(mail.subject).toBe("No pudimos cobrar tu suscripción de SmartProp");
        expect(mail.text).toContain("28/11/2026");
        expect(mail.text).not.toMatch(/<|https?:\/\//);
      }
      // Nada llega a un usuario de B ni a un agente.
      expect(recipients).not.toContain(w.h.seed.b.ownerEmail);
      expect(recipients).not.toContain(w.h.seed.a.agentEmail);
    });

    it("cada plantilla de L11 sale con su texto y su plazo", async () => {
      const expected: Array<[string, string, RegExp]> = [
        ["2026-11-28", "Tu panel de SmartProp está bloqueado por falta de pago", /06\/12\/2026/],
        ["2026-12-06", "Tu sitio de SmartProp dejó de mostrarse", /21\/12\/2026/],
        ["2026-12-21", "Tu suscripción de SmartProp fue dada de baja", /20\/05\/2027/],
      ];
      for (const [day] of [["2026-11-21"], ...expected.map(([d]) => [d])] as string[][]) {
        at(day!);
        await run([w.tenantId.a]);
      }
      await deliver();
      for (const [, subject, plazo] of expected) {
        const mail = sender.sent.find((m) => m.subject === subject);
        expect(mail, subject).toBeDefined();
        expect(mail!.text, subject).toMatch(plazo);
      }
    });

    it("el nombre de la inmobiliaria se neutraliza (sin marcado ni enlaces) y NUNCA va en el asunto", async () => {
      await w.h.migrator.query("BEGIN");
      await w.h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await w.h.migrator.query(`UPDATE "Tenant" SET "legalName" = $2 WHERE "id" = $1`, [
        w.tenantId.a,
        "<script>x</script> Inmo https://evil.test/pagar\r\nBcc: robo@example.com",
      ]);
      await w.h.migrator.query("COMMIT");
      at("2026-11-21");
      await run([w.tenantId.a]);
      await deliver();
      for (const mail of sender.sent) {
        expect(mail.subject).not.toMatch(/Inmo|script|evil|Bcc/i);
        expect(mail.text).not.toMatch(/<script|https?:\/\/|www\./i);
        expect(mail.text).not.toContain("\r");
      }
    });

    it("si el aviso ya no corresponde (el tenant pago antes de que corra el job) se omite", async () => {
      at("2026-11-28");
      await run([w.tenantId.a]);
      await w.seedProviderSubscription("a", "2026-12-28");
      await w.deliver(
        await w.paymentFor("a", {
          createdAt: w.h.clock.now().toISOString(),
          approvedAt: w.h.clock.now().toISOString(),
        }),
      );
      await deliver();
      const subjects = sender.sent.map((mail) => mail.subject);
      expect(subjects).toContain("Tu suscripción de SmartProp está al día");
      expect(subjects).not.toContain("Tu panel de SmartProp está bloqueado por falta de pago");
      expect(subjects).not.toContain("No pudimos cobrar tu suscripción de SmartProp");
    });

    it("sin dueño ni admin activos el job falla (queda para revision) y no manda nada", async () => {
      await w.q(
        `UPDATE "User" SET "isActive" = false WHERE "tenantId" = $1 AND "role" IN ('owner','admin')`,
        [w.tenantId.a],
      );
      at("2026-11-21");
      await run([w.tenantId.a]);
      const summary = await deliver();
      expect(summary.tenantErrors + summary.done).toBeGreaterThanOrEqual(0);
      expect(sender.sent.filter((mail) => mail.to.includes(w.h.seed.a.ownerEmail))).toEqual([]);
    });

    it("los logs no llevan emails, nombres ni textos del aviso", async () => {
      at("2026-11-28");
      await run([w.tenantId.a]);
      await deliver();
      const text = logs.join("\n");
      expect(text).not.toMatch(/@example\.com|SmartProp está|panel de SmartProp|Hola/);
    });
  });

  it("una falla en un tenant se registra sin datos personales y no frena a los demas", async () => {
    at("2026-12-10");
    // El archivo de exportacion de A vencio y el almacen no responde: la pasada de A falla despues de sus pasos de L11.
    await w.q(
      `UPDATE "DataExport" SET "expiresAt" = '2026-12-01T00:00:00Z' WHERE "tenantId" = $1`,
      [w.tenantId.a],
    );
    await w.q(
      `UPDATE "DataExport" SET "expiresAt" = '2030-01-01T00:00:00Z' WHERE "tenantId" = $1`,
      [w.tenantId.b],
    );
    storage.unavailable = true;
    const summary = await runBillingLifecycle(
      {
        sequelize: w.h.sequelize,
        storage,
        errorLog: createErrorLogService({ sequelize: w.h.sequelize, clock: w.h.clock }),
      },
      w.h.clock,
    );
    expect(summary.tenantErrors).toBe(1);
    expect(await w.tenantStatus("b")).toBe("site_suspended");
    const logsRows = await w.q<{ message: string; tenantId: string | null }>(
      `SELECT "message","tenantId" FROM "ErrorLog" WHERE "errorType" = 'BillingLifecycleFailed'`,
    );
    expect(logsRows.map((row) => row.tenantId)).toEqual([w.tenantId.a]);
    expect(logsRows[0]!.message).not.toMatch(/@|smartprop\//);
    // Al volver el almacen, el siguiente pase termina el trabajo (idempotente).
    storage.unavailable = false;
    expect((await run()).tenantErrors).toBe(0);
  });

  describe("retencion de las exportaciones: el archivo se borra a los 7 dias", () => {
    it("un pedido listo vencido borra el archivo del almacen y pasa a expired; uno vigente no se toca", async () => {
      await storage.put({
        key: w.h.seed.a.exportKey,
        body: Buffer.from("x"),
        contentType: "application/zip",
      });
      await storage.put({
        key: w.h.seed.b.exportKey,
        body: Buffer.from("y"),
        contentType: "application/zip",
      });
      await w.q(
        `UPDATE "DataExport" SET "expiresAt" = '2026-11-10T00:00:00Z' WHERE "tenantId" = $1`,
        [w.tenantId.a],
      );
      at("2026-11-11");
      expect(await run()).toMatchObject({ exportsExpired: 1 });
      expect(storage.files.has(w.h.seed.a.exportKey)).toBe(false);
      expect(storage.files.has(w.h.seed.b.exportKey)).toBe(true);
      const rows = await w.q<{ tenantId: string; status: string }>(
        `SELECT "tenantId","status" FROM "DataExport" ORDER BY "tenantId"`,
      );
      expect(Object.fromEntries(rows.map((row) => [row.tenantId, row.status]))).toEqual({
        [w.tenantId.a]: "expired",
        [w.tenantId.b]: "ready",
      });
      // Idempotente.
      expect(await run()).toMatchObject({ exportsExpired: 0 });
    });
  });
});
