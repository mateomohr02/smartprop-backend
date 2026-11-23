import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeEmailSender } from "../../src/integrations/email/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { registerEmailHandlers } from "../../src/worker/handlers/index.js";
import { insertJob, outboxRows } from "../../test-utils/outbox.js";
import type { AuthHarness } from "../../test-utils/auth-harness.js";
import { startLeadsWorld, type LeadsWorld } from "../../test-utils/leads-world.js";

type Tenant = "a" | "b";

const FALLBACK = "avisos@smartprop.example.com";
const ALERT_TO = "alertas@smartprop.example.com";

/**
 * Emails de leads por outbox (M5-03, L03 ramas de email, SEC-06). Postgres real con RLS (rol `app`), el runner de
 * verdad y el envio FALSO (nunca Resend real). Cada consulta entra por la API (`POST /public/leads`) y el worker
 * (`runOnce`) procesa los jobs con solo ids: el handler lee nombre, mensaje y contacto dentro de la transaccion del
 * tenant.
 */
describe("worker · emails de leads (L03)", () => {
  let world: LeadsWorld;
  let h: AuthHarness;
  const sender = new FakeEmailSender();
  const logs: unknown[] = [];
  const logger = {
    info: (o: unknown) => logs.push(o),
    warn: (o: unknown) => logs.push(o),
    error: (o: unknown) => logs.push(o),
  };
  let cap = 60;
  let perRecipient = 3;

  beforeAll(async () => {
    world = await startLeadsWorld();
    h = world.h;
  }, 240_000);
  beforeEach(async () => {
    await world.reset();
    sender.reset();
    logs.length = 0;
    cap = 60;
    perRecipient = 3;
  });
  afterAll(async () => {
    await world?.close();
  });

  const q = <T = Record<string, unknown>>(sql: string, params?: unknown[]) =>
    world.q<T>(sql, params);

  const runner = (maxAttempts = 5) => {
    const registry = new HandlerRegistry();
    registerEmailHandlers(registry, {
      sequelize: h.sequelize,
      sender,
      logger,
      maxAttempts,
      fallbackFromAddress: FALLBACK,
      confirmationPerTenantPerHour: cap,
      confirmationPerRecipientPerDay: perRecipient,
      adminAlertRecipients: [ALERT_TO],
      appBaseUrl: "https://app.example.com",
    });
    return createOutboxRunner({
      sequelize: h.sequelize,
      registry,
      logger,
      jitter: () => 0,
      config: { maxAttempts, backoffBaseMs: 1_000, backoffMaxMs: 60_000 },
    });
  };
  const run = (tenants: Tenant[] = ["a"], maxAttempts = 5) =>
    runner(maxAttempts).runOnce(h.clock, { tenantIds: tenants.map((t) => world.tenantId[t]) });

  /** Dominio de email verificado del tenant, como lo deja el superadmin en el onboarding. */
  const verifyDomain = async (tenant: Tenant, status: "verified" | "unverified" = "verified") => {
    await h.migrator.query("BEGIN");
    try {
      await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await h.migrator.query(
        `UPDATE "Tenant" SET "emailFromAddress" = $2, "emailFromName" = $3, "emailReplyTo" = $4,
                "emailDomainStatus" = $5 WHERE "id" = $1`,
        [
          world.tenantId[tenant],
          `consultas@${h.seed[tenant].domain}`,
          `Inmobiliaria ${tenant.toUpperCase()}`,
          `hola@${h.seed[tenant].domain}`,
          status,
        ],
      );
      await h.migrator.query("COMMIT");
    } catch (error) {
      await h.migrator.query("ROLLBACK");
      throw error;
    }
  };

  const submit = async (tenant: Tenant, fields: Record<string, unknown> = {}) => {
    const res = await world.submit(tenant, fields);
    expect(res.status).toBe(201);
    return res;
  };

  describe("consulta nueva (contacto nuevo): aviso al tenant + confirmacion al visitante", () => {
    it("envia los dos emails; el aviso va al agente de la publicacion y el job queda done (el outbox solo tiene ids)", async () => {
      await submit("a", {
        name: "Juana Pérez",
        email: "juana@example.com",
        phone: "+5493434123456",
        listingId: world.listingId.a,
        message: "Hola, ¿se puede visitar el sábado?",
      });
      const jobs = await outboxRows(h.migrator, `"type" = 'email'`);
      expect(jobs).toHaveLength(2);
      const payloads = (
        await q<{ payload: Record<string, unknown> }>(
          `SELECT "payload" FROM "OutboxJob" WHERE "type" = 'email'`,
        )
      ).map((r) => Object.keys(r.payload).sort());
      for (const keys of payloads) expect(keys).toEqual(["activityId", "leadId", "template"]);

      const summary = await run();
      expect(summary).toMatchObject({ claimed: 2, done: 2, failed: 0, retried: 0 });
      expect((await outboxRows(h.migrator, `"type" = 'email'`)).map((j) => j.status)).toEqual([
        "done",
        "done",
      ]);

      expect(sender.sent).toHaveLength(2);
      const notice = sender.to(h.seed.a.agentEmail)[0]!;
      expect(notice.subject).toBe("Nueva consulta: Casa con pileta");
      expect(notice.text).toContain("Nombre: Juana Pérez");
      expect(notice.text).toContain("Email: juana@example.com");
      expect(notice.text).toContain("Teléfono: +5493434123456");
      expect(notice.text).toContain("Hola, ¿se puede visitar el sábado?");
      const confirmation = sender.to("juana@example.com")[0]!;
      expect(confirmation.subject).toBe("Recibimos tu consulta");
      expect(confirmation.text).toContain("Hola Juana Pérez,");
      // La confirmacion no repite el mensaje.
      expect(confirmation.text).not.toContain("visitar el sábado");
    });

    it("el dueno y los administradores reciben el aviso si el lead no tiene agente (un mensaje por destinatario)", async () => {
      await submit("a", { email: "sinagente@example.com" });
      await run();
      const noticeTo = sender.sent
        .filter((mail) => mail.subject.startsWith("Nueva consulta"))
        .flatMap((mail) => mail.to)
        .sort();
      expect(noticeTo).toEqual([h.seed.a.ownerEmail, "admina@example.com"].sort());
      // Cada uno ve solo su direccion.
      for (const mail of sender.sent) expect(mail.to).toHaveLength(1);
    });

    it("un agente inactivo no recibe el aviso: cae al dueno y los administradores", async () => {
      await q(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [h.seed.a.agentId]);
      await submit("a", { email: "x@example.com", listingId: world.listingId.a });
      await run();
      const recipients = sender.sent
        .filter((mail) => mail.subject.startsWith("Nueva consulta"))
        .flatMap((mail) => mail.to);
      expect(recipients).not.toContain(h.seed.a.agentEmail);
      expect(recipients).toContain(h.seed.a.ownerEmail);
    });

    it("reintentar el mismo job (idempotencia) no duplica el envio: ni por el proveedor ni por el outbox", async () => {
      await submit("a", { email: "juana@example.com", listingId: world.listingId.a });
      await run();
      const before = sender.sent.length;
      // Un proceso que cae tras el envio y antes de cerrar el job lo reejecuta: se simula devolviendolo a `pending`.
      await q(
        `UPDATE "OutboxJob" SET "status" = 'pending', "attempts" = 0, "nextRunAt" = $1 WHERE "type" = 'email'`,
        [h.clock.now()],
      );
      await run();
      expect(sender.attempts).toBe(before * 2);
      expect(sender.sent).toHaveLength(before);
      expect((await run()).claimed).toBe(0);
    });
  });

  describe("remitente (L03): dominio del tenant con respaldo de SmartProp", () => {
    it("dominio verificado: el aviso y la confirmacion salen del dominio de la inmobiliaria, con su nombre y reply-to", async () => {
      await verifyDomain("a");
      await submit("a", { email: "juana@example.com", listingId: world.listingId.a });
      await run();
      expect(sender.sent).toHaveLength(2);
      for (const mail of sender.sent) {
        expect(mail.from).toEqual({
          address: `consultas@${h.seed.a.domain}`,
          name: "Inmobiliaria A",
        });
      }
      // El reply-to solo va en lo que recibe el visitante.
      expect(sender.to("juana@example.com")[0]!.replyTo).toBe(`hola@${h.seed.a.domain}`);
      expect(sender.to(h.seed.a.agentEmail)[0]!.replyTo).toBeUndefined();
    });

    it("dominio NO verificado (o sin configurar): respaldo de SmartProp con el nombre de la inmobiliaria", async () => {
      await submit("a", { email: "juana@example.com", listingId: world.listingId.a });
      await run();
      for (const mail of sender.sent) {
        expect(mail.from.address).toBe(FALLBACK);
        expect(mail.from.name).toBe(h.seed.a.slug);
      }
      sender.reset();
      await verifyDomain("a", "unverified");
      await submit("a", { email: "otra@example.com", listingId: world.listingId.a });
      await run();
      expect(sender.sent.length).toBeGreaterThan(0);
      for (const mail of sender.sent) {
        expect(mail.from).toEqual({ address: FALLBACK, name: "Inmobiliaria A" });
      }
    });

    it("el remitente de un tenant nunca sale en los emails de otro", async () => {
      await verifyDomain("a");
      await submit("b", { email: "bea@example.com" });
      await run(["b"]);
      expect(sender.sent.length).toBeGreaterThan(0);
      for (const mail of sender.sent) expect(mail.from.address).toBe(FALLBACK);
    });
  });

  describe("ramas de L03: quien recibe confirmacion", () => {
    it("el mismo contacto vuelve a consultar el mismo lead: solo aviso al tenant, sin segunda confirmacion", async () => {
      await submit("a", {
        email: "juana@example.com",
        listingId: world.listingId.a,
        message: "uno",
      });
      await run();
      expect(sender.to("juana@example.com")).toHaveLength(1);
      sender.reset();
      await submit("a", {
        email: "juana@example.com",
        listingId: world.listingId.a,
        message: "dos",
      });
      await run();
      expect(sender.to("juana@example.com")).toHaveLength(0);
      expect(sender.to(h.seed.a.agentEmail)).toHaveLength(1);
      expect(sender.to(h.seed.a.agentEmail)[0]!.text).toContain("dos");
    });

    it("contacto sin email (solo telefono): aviso al tenant, ninguna confirmacion (no se encola)", async () => {
      await submit("a", {
        email: undefined,
        phone: "+5493434000111",
        listingId: world.listingId.a,
      });
      expect(await outboxRows(h.migrator, `"type" = 'email'`)).toHaveLength(1);
      await run();
      expect(sender.sent).toHaveLength(1);
      expect(sender.sent[0]!.to).toEqual([h.seed.a.agentEmail]);
    });

    it("contacto anonimizado antes de enviar la confirmacion: se omite y el job termina done", async () => {
      await submit("a", { email: "juana@example.com", listingId: world.listingId.a });
      await h.migrator.query(
        `UPDATE "Contact" SET "emailNorm" = NULL, "phoneE164" = NULL, "name" = 'Anonimizado', "anonymizedAt" = now()`,
      );
      const summary = await run();
      expect(summary).toMatchObject({ done: 2, failed: 0 });
      expect(sender.to("juana@example.com")).toHaveLength(0);
      expect(sender.sent.filter((m) => m.subject === "Recibimos tu consulta")).toHaveLength(0);
    });

    it("la confirmacion sale en el idioma del lead", async () => {
      await submit("a", { email: "pt@example.com", locale: "pt" });
      await run();
      expect(sender.to("pt@example.com")[0]!.subject).toBe("Recebemos sua consulta");
    });
  });

  describe("tope de confirmaciones por tenant y por hora", () => {
    it("las que exceden el tope no se envian (el job termina done) pero el aviso al tenant siempre sale; al pasar la hora vuelve a enviarse", async () => {
      cap = 2;
      for (const n of [1, 2, 3]) {
        await submit("a", { email: `v${String(n)}@example.com`, name: `Visitante ${String(n)}` });
        h.clock.advance(60_000);
      }
      const summary = await run();
      expect(summary).toMatchObject({ claimed: 6, done: 6, failed: 0 });
      const confirmations = sender.sent.filter((mail) => mail.subject === "Recibimos tu consulta");
      expect(confirmations.flatMap((mail) => mail.to).sort()).toEqual([
        "v1@example.com",
        "v2@example.com",
      ]);
      // Los tres avisos a la inmobiliaria salieron.
      expect(sender.sent.filter((mail) => mail.subject.startsWith("Nueva consulta"))).toHaveLength(
        6,
      ); // 3 leads x (owner + admin)

      // Pasada la hora de la ventana, un lead nuevo vuelve a recibir su confirmacion.
      h.clock.advance(3_600_000);
      await submit("a", { email: "v4@example.com" });
      await run();
      expect(sender.to("v4@example.com")).toHaveLength(1);
    });

    it("el tope es por tenant: los leads de B no consumen el cupo de A", async () => {
      cap = 1;
      await submit("b", { email: "b1@example.com" });
      h.clock.advance(1_000);
      await submit("b", { email: "b2@example.com" });
      await submit("a", { email: "a1@example.com" });
      await run(["a", "b"]);
      expect(sender.to("a1@example.com")).toHaveLength(1);
      expect(sender.to("b1@example.com")).toHaveLength(1);
      expect(sender.to("b2@example.com")).toHaveLength(0);
    });

    it("la decision es la misma en cada reintento (no depende de cuantos se enviaron)", async () => {
      cap = 1;
      await submit("a", { email: "v1@example.com" });
      h.clock.advance(1_000);
      await submit("a", { email: "v2@example.com" });
      await run();
      await q(
        `UPDATE "OutboxJob" SET "status" = 'pending', "attempts" = 0, "nextRunAt" = $1 WHERE "type" = 'email'`,
        [h.clock.now()],
      );
      await run();
      expect(sender.to("v1@example.com")).toHaveLength(1);
      expect(sender.to("v2@example.com")).toHaveLength(0);
    });
  });

  describe("remitente: saneamiento del nombre y rechazo del proveedor (revision de seguridad)", () => {
    const setLegalName = (tenant: Tenant, legalName: string) =>
      q(`UPDATE "Tenant" SET "legalName" = $2 WHERE "id" = $1`, [
        world.tenantId[tenant],
        legalName,
      ]);

    it("un legalName malicioso (lo edita el tenant) o de mas de 120 caracteres no llega al remitente ni hace fallar el email", async () => {
      await setLegalName(
        "a",
        `Pagá en https://evil.example.com \u202e<script>x</script> www.evil.example.com ${"x".repeat(300)}`,
      );
      await submit("a", { email: "juana@example.com", listingId: world.listingId.a });
      const summary = await run();
      expect(summary).toMatchObject({ done: 2, failed: 0 });
      expect(sender.sent).toHaveLength(2);
      for (const mail of sender.sent) {
        expect(mail.from.name).toBe(h.seed.a.slug);
        expect(JSON.stringify(mail)).not.toMatch(/evil|script/);
      }
    });

    it("un emailFromName fijado por el superadmin muy largo y con enlaces se sanea y se trunca a 120 sin fallar", async () => {
      await h.migrator.query("BEGIN");
      await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await h.migrator.query(`UPDATE "Tenant" SET "emailFromName" = $2 WHERE "id" = $1`, [
        world.tenantId.a,
        `Mohr https://evil.example.com ${"y".repeat(80)}`,
      ]);
      await h.migrator.query("COMMIT");
      await submit("a", { email: "juana@example.com" });
      expect(await run()).toMatchObject({ done: 2, failed: 0 });
      for (const mail of sender.sent) {
        expect((mail.from.name ?? "").length).toBeLessThanOrEqual(120);
        expect(mail.from.name ?? "").not.toMatch(/evil/);
      }
    });

    it("si el proveedor RECHAZA (4xx) el remitente del tenant, se reintenta una vez con el de respaldo y el aviso sale", async () => {
      await verifyDomain("a");
      sender.rejectWhen = (mail) => mail.from.address !== FALLBACK;
      await submit("a", { email: "juana@example.com", listingId: world.listingId.a });
      const summary = await run();
      expect(summary).toMatchObject({ done: 2, failed: 0, retried: 0 });
      expect(sender.sent).toHaveLength(2);
      for (const mail of sender.sent) {
        expect(mail.from).toEqual({ address: FALLBACK, name: "Inmobiliaria A" });
      }
      // Dos intentos por mensaje (el rechazado y el de respaldo), con claves de idempotencia distintas.
      expect(sender.attempts).toBe(4);
      expect(new Set(sender.sent.map((mail) => mail.idempotencyKey)).size).toBe(2);
    });

    it("si tambien el respaldo se rechaza, falla el intento (reintento con backoff): no hay un tercer envio", async () => {
      await verifyDomain("a");
      sender.alwaysReject = true;
      await submit("a", { email: "juana@example.com", listingId: world.listingId.a });
      const summary = await run();
      expect(summary).toMatchObject({ done: 0, retried: 2 });
      expect(sender.attempts).toBe(4);
    });

    it("un error 5xx (proveedor caido) con el remitente del tenant NO cambia de remitente: se reintenta con backoff", async () => {
      await verifyDomain("a");
      sender.alwaysFail = true;
      await submit("a", { email: "juana@example.com", listingId: world.listingId.a });
      const summary = await run();
      expect(summary).toMatchObject({ done: 0, retried: 2 });
      expect(sender.attempts).toBe(2);
    });

    it("un tenant que ya usa el respaldo no reintenta con el mismo remitente", async () => {
      sender.alwaysReject = true;
      await submit("a", { email: "juana@example.com" });
      await run();
      expect(sender.attempts).toBe(2);
    });
  });

  describe("tope de confirmaciones por destinatario y dia", () => {
    it("variantes del mismo email (a+1@, a+2@...) cuentan como un destinatario: pasado el tope no se envia, el aviso al tenant si; pasado el dia vuelve", async () => {
      for (const n of [1, 2, 3, 4]) {
        await submit("a", { email: `Juana.Perez+${String(n)}@example.com` });
        h.clock.advance(60_000);
      }
      expect(await run()).toMatchObject({ claimed: 8, done: 8, failed: 0 });
      const confirmations = sender.sent.filter((mail) => mail.subject === "Recibimos tu consulta");
      expect(confirmations.flatMap((mail) => mail.to).sort()).toEqual([
        "juana.perez+1@example.com",
        "juana.perez+2@example.com",
        "juana.perez+3@example.com",
      ]);
      expect(sender.sent.filter((mail) => mail.subject.startsWith("Nueva consulta"))).toHaveLength(
        8,
      );

      sender.reset();
      h.clock.advance(86_400_000);
      await submit("a", { email: "juana.perez+5@example.com" });
      await run();
      expect(sender.to("juana.perez+5@example.com")).toHaveLength(1);
    });

    it("el tope es por tenant (RLS) y otro destinatario no se ve afectado", async () => {
      perRecipient = 1;
      await submit("a", { email: "ana+1@example.com" });
      h.clock.advance(1_000);
      await submit("a", { email: "ana+2@example.com" });
      h.clock.advance(1_000);
      await submit("a", { email: "otra@example.com" });
      await submit("b", { email: "ana+3@example.com" });
      await run(["a", "b"]);
      expect(sender.to("ana+1@example.com")).toHaveLength(1);
      expect(sender.to("ana+2@example.com")).toHaveLength(0);
      expect(sender.to("otra@example.com")).toHaveLength(1);
      expect(sender.to("ana+3@example.com")).toHaveLength(1);
    });

    it("la decision es la misma en cada reintento", async () => {
      perRecipient = 1;
      await submit("a", { email: "ana+1@example.com" });
      h.clock.advance(1_000);
      await submit("a", { email: "ana+2@example.com" });
      await run();
      await q(
        `UPDATE "OutboxJob" SET "status" = 'pending', "attempts" = 0, "nextRunAt" = $1 WHERE "type" = 'email'`,
        [h.clock.now()],
      );
      await run();
      expect(sender.to("ana+1@example.com")).toHaveLength(1);
      expect(sender.to("ana+2@example.com")).toHaveLength(0);
    });
  });

  describe("reintentos y alerta al agotarse", () => {
    it("proveedor caido: reintenta con backoff y, al volver, envia sin duplicar", async () => {
      await submit("a", { email: "juana@example.com", listingId: world.listingId.a });
      sender.alwaysFail = true;
      const first = await run();
      expect(first).toMatchObject({ done: 0, retried: 2 });
      const [job] = await outboxRows(h.migrator, `"type" = 'email'`);
      expect(job).toMatchObject({ status: "pending", attempts: 1 });
      expect(job!.lastError).toContain("unavailable");
      expect(job!.nextRunAt.getTime()).toBeGreaterThan(h.clock.now().getTime());
      // Aun no vencio el backoff: no se vuelve a ejecutar.
      expect((await run()).claimed).toBe(0);
      sender.alwaysFail = false;
      h.clock.advance(60_000);
      const again = await run();
      expect(again).toMatchObject({ done: 2, failed: 0 });
      expect(sender.sent).toHaveLength(2);
    });

    it("se agotan los reintentos: el job queda failed, se encola un admin_alert del tenant (solo ids) y llega por email al superadmin", async () => {
      await submit("a", { email: "juana@example.com", listingId: world.listingId.a });
      sender.alwaysFail = true;
      await run(["a"], 2);
      h.clock.advance(60_000);
      const last = await run(["a"], 2);
      expect(last).toMatchObject({ failed: 2, done: 0 });
      const failed = await outboxRows(h.migrator, `"type" = 'email'`);
      expect(failed.map((j) => j.status)).toEqual(["failed", "failed"]);
      expect(failed[0]!.lastError).not.toMatch(/juana|example\.com/);

      const alerts = await q<{ tenantId: string; payload: Record<string, string>; status: string }>(
        `SELECT "tenantId","payload","status" FROM "OutboxJob" WHERE "type" = 'admin_alert' AND "idempotencyKey" LIKE '%email-failed:%'`,
      );
      expect(alerts).toHaveLength(2);
      for (const alert of alerts) {
        expect(alert.tenantId).toBe(world.tenantId.a);
        expect(Object.keys(alert.payload).sort()).toEqual(["event", "leadId", "template"]);
        expect(alert.payload.event).toBe("email.delivery_failed");
      }
      // El aviso al superadmin se envia cuando el proveedor se recupera.
      sender.alwaysFail = false;
      h.clock.advance(60_000);
      await run(["a"], 2);
      const mails = sender.sent.filter((mail) => mail.to[0] === ALERT_TO);
      expect(mails).toHaveLength(2);
      expect(mails[0]!.subject).toContain("[SmartProp]");
      expect(mails[0]!.text).toContain(`Inmobiliaria: ${h.seed.a.slug}`);
      expect(mails.map((m) => m.text).join("\n")).not.toMatch(/juana|Juana/);
    });

    it("un rechazo 4xx del proveedor tambien se reintenta y termina failed con alerta", async () => {
      await submit("a", { email: "juana@example.com" });
      sender.alwaysReject = true;
      await run(["a"], 1);
      const jobs = await outboxRows(h.migrator, `"type" = 'email'`);
      expect(jobs.every((j) => j.status === "failed")).toBe(true);
      expect(jobs[0]!.lastError).toContain("rejected");
    });

    it("un job con lead inexistente (o de otro tenant) falla sin enviar nada ni repetir ids en el error", async () => {
      await submit("b", { email: "bea@example.com" });
      const [bLead] = await q<{ id: string }>(`SELECT "id" FROM "Lead" WHERE "tenantId" = $1`, [
        world.tenantId.b,
      ]);
      const [bActivity] = await q<{ id: string }>(
        `SELECT "id" FROM "LeadActivity" WHERE "tenantId" = $1`,
        [world.tenantId.b],
      );
      // Un job del tenant A que apunta a ids del tenant B.
      await insertJob(h.migrator, {
        tenantId: world.tenantId.a,
        key: "cross:1",
        nextRunAt: h.clock.now(),
        payload: { template: "lead_new", leadId: bLead!.id, activityId: bActivity!.id },
      });
      sender.reset();
      const summary = await run(["a"], 1);
      // Falla el job con ids de otro tenant; el aviso al superadmin (solo ids) se procesa en la misma pasada.
      expect(summary).toMatchObject({ failed: 1, done: 1 });
      expect(sender.sent.map((mail) => mail.to)).toEqual([[ALERT_TO]]);
      expect(sender.sent[0]!.text).not.toContain("Bea");
      const [job] = await outboxRows(h.migrator, `"idempotencyKey" LIKE '%cross:1'`);
      expect(job!.lastError).not.toContain(bLead!.id);
    });

    it("un payload invalido (plantilla desconocida o clave de mas) falla sin enviar", async () => {
      await insertJob(h.migrator, {
        tenantId: world.tenantId.a,
        key: "bad:1",
        nextRunAt: h.clock.now(),
        payload: { template: "otra", leadId: "x" },
      });
      const summary = await run(["a"], 1);
      expect(summary).toMatchObject({ failed: 1 });
      expect(sender.attempts).toBe(0);
    });
  });

  describe("SEC-06 · seguridad de contenido y privacidad", () => {
    const ATTACK_NAME = "<script>alert(1)</script> https://evil.example.com";
    const ATTACK_MESSAGE =
      '<img src=x onerror="fetch(\'https://evil.example.com\')"> <a href="https://evil.example.com">cobrá acá</a>\nwww.evil.example.com javascript:alert(1)';

    it("un nombre y un mensaje con HTML, scripts y URLs no llegan al email como marcado ni como enlace", async () => {
      await submit("a", {
        name: ATTACK_NAME,
        email: "victima@example.com",
        listingId: world.listingId.a,
        message: ATTACK_MESSAGE,
      });
      await run();
      expect(sender.sent).toHaveLength(2);
      for (const mail of sender.sent) {
        const whole = `${mail.subject}\n${mail.text}`;
        expect(whole).not.toMatch(/[<>]/);
        expect(whole).not.toMatch(/evil\.example\.com|https?:|www\.|javascript:/i);
        expect(whole).not.toMatch(/<script/i);
        expect(mail.subject).not.toMatch(/alert|script/i);
        // El HTML (layout comun) escapa y neutraliza lo mismo: sin scripts, imagenes, atributos ni enlaces del atacante.
        expect(mail.html).toBeTypeOf("string");
        expect(mail.html).not.toMatch(/<script|<img\b|<[^>]*\sonerror=|javascript:/i);
        expect(mail.html).not.toMatch(/evil\.example\.com|www\./i);
        expect(mail.html).not.toContain("robo@example.com");
      }
    });

    it("un nombre con saltos de linea lo rechaza el formulario (422) y uno en el mensaje no puede agregar cabeceras ni destinatarios", async () => {
      const bad = await world.submit("a", {
        name: "Juana\r\nBcc: robo@example.com",
        email: "j@example.com",
      });
      expect(bad.status).toBe(422);
      await submit("a", {
        name: "Juana",
        email: "juana@example.com",
        message: "Hola\r\nBcc: robo@example.com\r\nSubject: otro",
      });
      await run();
      expect(sender.sent.length).toBeGreaterThan(0);
      for (const mail of sender.sent) {
        expect(mail.subject).not.toMatch(/[\r\n]|Juana|Bcc|otro/);
        expect(mail.from.name).not.toMatch(/Juana|Bcc/);
        expect(mail.to).not.toContain("robo@example.com");
      }
    });

    it("sin datos personales en el outbox, los logs, ErrorLog ni AuditLog", async () => {
      const name = "Zulema Privadísima";
      // Marcador con letras fuera del hexadecimal: un UUID aleatorio no puede contenerlo (antes "4242" chocaba con ids).
      const message = "Mi mensaje reservado numero QZ4242";
      await submit("a", {
        name,
        email: "zulema.privada@example.com",
        phone: "+5493434999888",
        message,
        listingId: world.listingId.a,
      });
      await run();
      sender.alwaysFail = true;
      await submit("a", { name, email: "zulema.privada2@example.com", message });
      await run(["a"], 1);
      sender.alwaysFail = false;
      await run(["a"], 1);

      const dump = JSON.stringify({
        logs,
        outbox: await q(`SELECT * FROM "OutboxJob"`),
        errors: await q(`SELECT * FROM "ErrorLog"`),
        audit: await q(`SELECT * FROM "AuditLog"`),
      });
      for (const secret of [
        "Zulema",
        "Privad",
        "zulema.privada",
        "+5493434999888",
        "mensaje reservado",
        "QZ4242",
      ]) {
        expect(dump, `aparecio "${secret}"`).not.toContain(secret);
      }
    });
  });

  describe("aislamiento", () => {
    it("correr el worker para A no toca los jobs de B ni envia sus emails; los de B se procesan en su propio contexto", async () => {
      await submit("a", { email: "a1@example.com" });
      await submit("b", { email: "b1@example.com", name: "Bea Segunda" });
      await run(["a"]);
      expect(sender.to("b1@example.com")).toHaveLength(0);
      expect(sender.sent.map((m) => m.text).join("\n")).not.toContain("Bea Segunda");
      const bJobs = await outboxRows(
        h.migrator,
        `"tenantId" = '${world.tenantId.b}' AND "type" = 'email'`,
      );
      expect(bJobs.map((j) => [j.status, j.attempts])).toEqual([
        ["pending", 0],
        ["pending", 0],
      ]);
      await run(["b"]);
      expect(sender.to("b1@example.com")).toHaveLength(1);
      // Los avisos de B van a usuarios de B, nunca a los de A.
      const noticeB = sender.sent.filter(
        (mail) => mail.subject.startsWith("Nueva consulta") && mail.text.includes("Bea Segunda"),
      );
      expect(noticeB.flatMap((m) => m.to)).toEqual([h.seed.b.ownerEmail]);
    });
  });
});
