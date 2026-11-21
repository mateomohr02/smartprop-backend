import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeEmailSender } from "../../src/integrations/email/index.js";
import { hashToken } from "../../src/shared/crypto/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { registerEmailHandlers } from "../../src/worker/handlers/index.js";
import { clearOutbox, insertJob, outboxRows } from "../../test-utils/outbox.js";
import {
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
} from "../../test-utils/auth-harness.js";

const BASE = "https://app.example.com";
const NEW_PASSWORD = ["Nueva", "clave", "segura", "2026"].join("-");
const MIN = 60_000;

/**
 * D29 · emails de recuperacion e invitacion por outbox. Postgres real con RLS (rol `app`), el runner de verdad y el envio
 * FALSO. El outbox solo lleva IDs; el WORKER genera el token al enviar y guarda solo su hash.
 */
describe("worker · emails de invitacion y recuperacion (D29)", () => {
  let h: AuthHarness;
  const sender = new FakeEmailSender();
  const logs: unknown[] = [];
  const logger = {
    info: (o: unknown) => logs.push(o),
    warn: (o: unknown) => logs.push(o),
    error: (o: unknown) => logs.push(o),
  };

  beforeAll(async () => {
    h = await startAuthHarness({ config: { forgotMinDurationMs: 0, forgotMaxDurationMs: 1 } });
  }, 240_000);
  beforeEach(async () => {
    // La siembra deja jobs y tokens de ejemplo: cada prueba parte de una cola y una tabla de tokens vacias.
    await clearOutbox(h.migrator);
    await h.migrator.query(`DELETE FROM "PasswordResetToken"`);
  });
  afterEach(async () => {
    await h.reset();
    sender.reset();
    logs.length = 0;
  });
  afterAll(async () => {
    await h?.close();
  });

  const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await h.migrator.query(sql, params)).rows as T[];

  const worker = (maxAttempts = 5) => {
    const registry = new HandlerRegistry();
    registerEmailHandlers(registry, {
      sequelize: h.sequelize,
      sender,
      logger,
      maxAttempts,
      fallbackFromAddress: "avisos@smartprop.example.com",
      confirmationPerTenantPerHour: 60,
      adminAlertRecipients: ["alertas@smartprop.example.com"],
      appBaseUrl: BASE,
    });
    return createOutboxRunner({
      sequelize: h.sequelize,
      registry,
      logger,
      jitter: () => 0,
      config: { maxAttempts, backoffBaseMs: 1_000, backoffMaxMs: 60_000 },
    });
  };
  const run = (tenants: ("a" | "b")[] = ["a"], maxAttempts = 5) =>
    worker(maxAttempts).runOnce(h.clock, { tenantIds: tenants.map((t) => h.seed[t].id) });

  const forgot = (email: string) =>
    request(h.app).post("/api/v1/auth/password/forgot").send({ email });
  const reset = (token: string) =>
    request(h.app).post("/api/v1/auth/password/reset").send({ token, password: NEW_PASSWORD });
  const accept = (token: string) =>
    request(h.app).post("/api/v1/auth/invitations/accept").send({ token, password: NEW_PASSWORD });
  const ownerAccess = async () => {
    const res = await request(h.app).post("/api/v1/auth/login").send(loginBody(h.passwords.ownerA));
    expect(res.status).toBe(200);
    return parseSetCookies(res).sp_access!.value;
  };
  const invite = async (email: string, name = "Nora Nueva") => {
    const res = await request(h.app)
      .post("/api/v1/users")
      .set({ Authorization: `Bearer ${await ownerAccess()}` })
      .send({ email, name, role: "agent" });
    expect(res.status).toBe(201);
    return res.body.data.id as string;
  };

  /** Token del enlace del email (`?token=...`) y la ruta a la que apunta. */
  const linkOf = (mail: { text: string }, path: string): string => {
    const match = new RegExp(`${BASE}${path}\\?token=([A-Za-z0-9_-]+)`).exec(mail.text);
    expect(match, "el email lleva el enlace a la pantalla correcta").not.toBeNull();
    return match![1]!;
  };

  const everyStoredText = async (): Promise<string> =>
    JSON.stringify([
      await q(`SELECT * FROM "OutboxJob"`),
      await q(`SELECT * FROM "AuditLog"`),
      await q(`SELECT * FROM "ErrorLog"`),
      logs,
    ]);

  describe("recuperacion de contrasena (password_reset)", () => {
    it("el outbox lleva solo el userId; el worker genera el token, guarda su hash y manda el enlace a /smartprop/restablecer", async () => {
      expect((await forgot(h.seed.a.ownerEmail)).status).toBe(200);
      const jobs = await outboxRows(h.migrator, `"tenantId" = '${h.seed.a.id}'`);
      expect(jobs).toHaveLength(1);
      expect(await q(`SELECT 1 FROM "PasswordResetToken"`)).toHaveLength(0); // aun no hay token

      await run();
      expect((await outboxRows(h.migrator))[0]!.status).toBe("done");
      expect(sender.sent).toHaveLength(1);
      const mail = sender.sent[0]!;
      expect(mail.to).toEqual([h.seed.a.ownerEmail]);
      expect(mail.from.address).toBe("avisos@smartprop.example.com");
      expect(mail.subject).toBe("Restablecé tu contraseña de SmartProp");
      expect(mail.text).toContain("30 minutos");
      const token = linkOf(mail, "/smartprop/restablecer");

      const [row] = await q<{ tokenHash: string; expiresAt: Date; usedAt: Date | null }>(
        `SELECT * FROM "PasswordResetToken"`,
      );
      expect(row!.tokenHash).toBe(hashToken(token));
      expect(row!.tokenHash).not.toContain(token);
      expect(row!.usedAt).toBeNull();
      expect(row!.expiresAt.getTime()).toBe(h.clock.now().getTime() + 30 * MIN);
      // Ni el token ni el email estan en el outbox, el AuditLog, el ErrorLog ni los logs.
      const stored = await everyStoredText();
      expect(stored).not.toContain(token);
      expect(stored).not.toContain(h.seed.a.ownerEmail);

      expect((await reset(token)).status).toBe(200);
    });

    it("un solo uso: el mismo enlace no sirve dos veces", async () => {
      await forgot(h.seed.a.ownerEmail);
      await run();
      const token = linkOf(sender.sent[0]!, "/smartprop/restablecer");
      expect((await reset(token)).status).toBe(200);
      expect((await reset(token)).status).toBe(422);
    });

    it("vence a los 30 minutos con el reloj inyectado (29:59 sirve, 30:00 no)", async () => {
      await forgot(h.seed.a.ownerEmail);
      await run();
      const token = linkOf(sender.sent[0]!, "/smartprop/restablecer");
      h.clock.advance(30 * MIN - 1_000);
      const stillOk = await q(`SELECT "expiresAt" > $1 AS ok FROM "PasswordResetToken"`, [
        h.clock.now(),
      ]);
      expect(stillOk[0]).toEqual({ ok: true });
      h.clock.advance(1_000);
      expect((await reset(token)).status).toBe(422);
    });

    it("reenviar invalida el anterior: solo el ultimo enlace sirve", async () => {
      await forgot(h.seed.a.ownerEmail);
      await run();
      h.clock.advance(6 * MIN); // otra ventana de 5 min: el pedido encola un job nuevo
      await forgot(h.seed.a.ownerEmail);
      await run();
      expect(sender.sent).toHaveLength(2);
      const [first, second] = sender.sent.map((mail) => linkOf(mail, "/smartprop/restablecer"));
      expect(first).not.toBe(second);
      expect((await reset(first!)).status).toBe(422);
      expect((await reset(second!)).status).toBe(200);
    });

    it("un reintento tras un fallo del proveedor emite un token nuevo y solo el entregado sirve", async () => {
      await forgot(h.seed.a.ownerEmail);
      sender.failNext = 1;
      await run();
      expect(sender.sent).toHaveLength(0);
      expect((await outboxRows(h.migrator))[0]).toMatchObject({ status: "pending", attempts: 1 });
      h.clock.advance(5 * MIN);
      await run();
      expect(sender.sent).toHaveLength(1);
      const token = linkOf(sender.sent[0]!, "/smartprop/restablecer");
      const rows = await q<{ tokenHash: string; usedAt: Date | null }>(
        `SELECT * FROM "PasswordResetToken" ORDER BY "createdAt"`,
      );
      expect(rows).toHaveLength(2);
      expect(rows.filter((row) => row.usedAt === null).map((row) => row.tokenHash)).toEqual([
        hashToken(token),
      ]);
      expect((await reset(token)).status).toBe(200);
      const stored = await everyStoredText();
      expect(stored).not.toContain(token);
    });

    it("un usuario desactivado antes de enviar: el job termina done, sin email ni token", async () => {
      await forgot(h.seed.a.ownerEmail);
      await q(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [h.seed.a.ownerId]);
      await run();
      expect((await outboxRows(h.migrator))[0]!.status).toBe("done");
      expect(sender.sent).toHaveLength(0);
      expect(await q(`SELECT 1 FROM "PasswordResetToken"`)).toHaveLength(0);
    });
  });

  describe("invitacion de usuario (user_invitation)", () => {
    it("el outbox lleva solo el invitationId; el worker emite el token y manda el enlace a /smartprop/invitacion", async () => {
      const invitationId = await invite("nora.nueva@example.com");
      const [job] = await outboxRows(h.migrator, `"payload"->>'invitationId' = '${invitationId}'`);
      expect(job!.status).toBe("pending");
      const before = await q<{ tokenHash: string }>(
        `SELECT "tokenHash" FROM "Invitation" WHERE "id" = $1`,
        [invitationId],
      );

      await run();
      expect(sender.sent).toHaveLength(1);
      const mail = sender.sent[0]!;
      expect(mail.to).toEqual(["nora.nueva@example.com"]);
      expect(mail.subject).toBe("Te invitaron a SmartProp");
      expect(mail.text).toContain("Hola, Nora Nueva:");
      expect(mail.text).toContain(h.seed.a.slug);
      expect(mail.text).toContain("agente");
      const token = linkOf(mail, "/smartprop/invitacion");

      const [row] = await q<{ tokenHash: string; expiresAt: Date; tokenExpiresAt: Date }>(
        `SELECT "tokenHash","expiresAt","tokenExpiresAt" FROM "Invitation" WHERE "id" = $1`,
        [invitationId],
      );
      expect(row!.tokenHash).not.toBe(before[0]!.tokenHash);
      expect(row!.tokenHash).toBe(hashToken(token));
      // El enlace vence a los 30 min (D29); la invitacion conserva su vigencia de dias (`INVITATION_TTL_DAYS`).
      expect(row!.tokenExpiresAt.getTime()).toBe(h.clock.now().getTime() + 30 * MIN);
      expect(row!.expiresAt.getTime()).toBe(h.clock.now().getTime() + 7 * 24 * 60 * MIN);
      const stored = await everyStoredText();
      expect(stored).not.toContain(token);
      expect(stored).not.toContain("nora.nueva@example.com");

      expect((await accept(token)).status).toBe(201);
      expect((await accept(token)).status).toBe(422); // un solo uso
      expect(
        await q(
          `SELECT 1 FROM "User" WHERE "emailNorm" = 'nora.nueva@example.com' AND "tenantId" = $1`,
          [h.seed.a.id],
        ),
      ).toHaveLength(1);
    });

    it("vence a los 30 minutos con el reloj inyectado", async () => {
      await invite("nora.nueva@example.com");
      await run();
      const token = linkOf(sender.sent[0]!, "/smartprop/invitacion");
      h.clock.advance(30 * MIN);
      expect((await accept(token)).status).toBe(422);
      expect(
        await q(`SELECT 1 FROM "User" WHERE "emailNorm" = 'nora.nueva@example.com'`),
      ).toHaveLength(0);
    });

    it("reenviar (invitar de nuevo al mismo email) invalida el enlace anterior", async () => {
      await invite("nora.nueva@example.com");
      await run();
      h.clock.advance(MIN);
      await invite("nora.nueva@example.com");
      await run();
      expect(sender.sent).toHaveLength(2);
      const [first, second] = sender.sent.map((mail) => linkOf(mail, "/smartprop/invitacion"));
      expect((await accept(first!)).status).toBe(422);
      expect((await accept(second!)).status).toBe(201);
    });

    it("reenviar el MISMO job (reintento) reemplaza el hash: solo el ultimo token sirve", async () => {
      const invitationId = await invite("nora.nueva@example.com");
      sender.failNext = 1;
      await run();
      h.clock.advance(5 * MIN);
      await run();
      expect(sender.sent).toHaveLength(1);
      const token = linkOf(sender.sent[0]!, "/smartprop/invitacion");
      const [row] = await q<{ tokenHash: string }>(
        `SELECT "tokenHash" FROM "Invitation" WHERE "id" = $1`,
        [invitationId],
      );
      expect(row!.tokenHash).toBe(hashToken(token));
    });

    it("un reintento 31 min despues del primero SI envia (la invitacion de 7 dias sigue vigente) con un enlace nuevo de 30 min", async () => {
      const invitationId = await invite("nora.nueva@example.com");
      sender.failNext = 1;
      await run();
      expect(sender.sent).toHaveLength(0);
      h.clock.advance(31 * MIN);
      await run();
      expect(sender.sent).toHaveLength(1);
      expect(
        (await outboxRows(h.migrator, `"payload"->>'invitationId' = '${invitationId}'`))[0]!.status,
      ).toBe("done");
      const token = linkOf(sender.sent[0]!, "/smartprop/invitacion");
      const [row] = await q<{ tokenExpiresAt: Date }>(
        `SELECT "tokenExpiresAt" FROM "Invitation" WHERE "id" = $1`,
        [invitationId],
      );
      expect(row!.tokenExpiresAt.getTime()).toBe(h.clock.now().getTime() + 30 * MIN);
      expect((await accept(token)).status).toBe(201);
    });

    it("aceptar exige las dos condiciones: enlace vigente e invitacion vigente", async () => {
      const invitationId = await invite("nora.nueva@example.com");
      await run();
      const token = linkOf(sender.sent[0]!, "/smartprop/invitacion");
      // Enlace vigente pero invitacion vencida: no sirve.
      await q(`UPDATE "Invitation" SET "expiresAt" = $2 WHERE "id" = $1`, [
        invitationId,
        new Date(h.clock.now().getTime() + 10 * MIN),
      ]);
      h.clock.advance(11 * MIN);
      expect((await accept(token)).status).toBe(422);
      // Invitacion vigente pero enlace vencido: tampoco.
      await q(`UPDATE "Invitation" SET "expiresAt" = $2 WHERE "id" = $1`, [
        invitationId,
        new Date(h.clock.now().getTime() + 7 * 24 * 60 * MIN),
      ]);
      h.clock.advance(31 * MIN);
      expect((await accept(token)).status).toBe(422);
      expect(
        await q(`SELECT 1 FROM "User" WHERE "emailNorm" = 'nora.nueva@example.com'`),
      ).toHaveLength(0);
    });

    it("una invitacion ya aceptada o vencida no se envia: el job termina done", async () => {
      const invitationId = await invite("nora.nueva@example.com");
      await q(`UPDATE "Invitation" SET "expiresAt" = $2 WHERE "id" = $1`, [
        invitationId,
        new Date(h.clock.now().getTime() - 1_000),
      ]);
      await run();
      expect(
        (await outboxRows(h.migrator, `"payload"->>'invitationId' = '${invitationId}'`))[0]!.status,
      ).toBe("done");
      expect(sender.sent).toHaveLength(0);
    });

    it("el nombre y el rol salen de la invitacion; un enlace en el nombre no llega al email", async () => {
      await invite("nora.nueva@example.com", "Visita http://malo.example.net/x");
      await run();
      const text = sender.sent[0]!.text;
      expect(text).not.toContain("malo.example.net");
      expect(text.match(/https?:\/\//g)).toHaveLength(1); // solo el enlace del sistema
    });
  });

  describe("concurrencia de la emision (recuperacion)", () => {
    it("emisiones simultaneas del mismo usuario dejan UN solo token vigente", async () => {
      const issue = () =>
        h.credentials.issuePasswordResetToken({ tenantId: h.seed.a.id, userId: h.seed.a.ownerId });
      const issued = await Promise.all([issue(), issue(), issue(), issue()]);
      expect(issued.every((token) => token !== null)).toBe(true);
      const live = await q<{ tokenHash: string }>(
        `SELECT "tokenHash" FROM "PasswordResetToken"
          WHERE "userId" = $1 AND "usedAt" IS NULL AND "expiresAt" > $2`,
        [h.seed.a.ownerId, h.clock.now()],
      );
      expect(live).toHaveLength(1);
      expect(
        await q(`SELECT 1 FROM "PasswordResetToken" WHERE "userId" = $1`, [h.seed.a.ownerId]),
      ).toHaveLength(4);
      // Solo sirve uno de los cuatro tokens entregados.
      const statuses = await Promise.all(issued.map((token) => reset(token!.token)));
      expect(statuses.filter((res) => res.status === 200)).toHaveLength(1);
    });

    it("dos jobs simultaneos del mismo usuario (dos workers) dejan un solo enlace vigente", async () => {
      for (const key of ["c1", "c2"]) {
        await insertJob(h.migrator, {
          tenantId: h.seed.a.id,
          key: `${h.seed.a.id}:${key}`,
          nextRunAt: h.clock.now(),
          payload: { template: "password_reset", userId: h.seed.a.ownerId },
        });
      }
      await Promise.all([run(), run()]);
      const live = await q(
        `SELECT 1 FROM "PasswordResetToken" WHERE "userId" = $1 AND "usedAt" IS NULL AND "expiresAt" > $2`,
        [h.seed.a.ownerId, h.clock.now()],
      );
      expect(live).toHaveLength(1);
    });
  });

  describe("estado del tenant (D11, D21.3)", () => {
    const setStatus = async (status: string) => {
      await h.migrator.query("BEGIN");
      try {
        await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
        await h.migrator.query(`UPDATE "Tenant" SET "status" = $2 WHERE "id" = $1`, [
          h.seed.a.id,
          status,
        ]);
        await h.migrator.query("COMMIT");
      } catch (error) {
        await h.migrator.query("ROLLBACK");
        throw error;
      }
    };

    it("purged: no se envia ni se emite token (el job termina done)", async () => {
      await forgot(h.seed.a.ownerEmail);
      await invite("nora.nueva@example.com");
      await setStatus("purged");
      await run();
      expect(
        (await outboxRows(h.migrator, `"tenantId" = '${h.seed.a.id}'`)).map((job) => job.status),
      ).toEqual(["done", "done"]);
      expect(sender.sent).toHaveLength(0);
      expect(await q(`SELECT 1 FROM "PasswordResetToken"`)).toHaveLength(0);
    });

    it.each(["blocked", "site_suspended", "canceled"])(
      "%s: se envia igual y la invitacion se acepta (el login despues muestra la pantalla de pago)",
      async (status) => {
        await invite("nora.nueva@example.com");
        await setStatus(status);
        await run();
        expect(sender.sent).toHaveLength(1);
        expect((await accept(linkOf(sender.sent[0]!, "/smartprop/invitacion"))).status).toBe(201);
      },
    );
  });

  describe("avisos sin enlace con token (password_changed, ownership_transferred)", () => {
    it("password_changed: tras restablecer, el usuario recibe el aviso (solo ID en el outbox, sin token)", async () => {
      await forgot(h.seed.a.ownerEmail);
      await run();
      const token = linkOf(sender.sent[0]!, "/smartprop/restablecer");
      expect((await reset(token)).status).toBe(200);
      const [job] = await outboxRows(h.migrator, `"payload"->>'template' = 'password_changed'`);
      expect(job!.status).toBe("pending");
      await run();
      expect(
        (await outboxRows(h.migrator, `"payload"->>'template' = 'password_changed'`))[0]!.status,
      ).toBe("done");
      expect(sender.sent).toHaveLength(2);
      const notice = sender.sent[1]!;
      expect(notice.to).toEqual([h.seed.a.ownerEmail]);
      expect(notice.from.address).toBe("avisos@smartprop.example.com");
      expect(notice.subject).toBe("Cambiaste tu contraseña de SmartProp");
      expect(notice.text).toContain("cerramos todas tus sesiones");
      // El unico enlace es la pantalla de recuperacion, sin token.
      expect(notice.text).toContain(`${BASE}/smartprop/recuperar`);
      expect(notice.text).not.toContain("token=");
      expect(notice.text).not.toContain(token);
      expect(await everyStoredText()).not.toContain(h.seed.a.ownerEmail);
    });

    it("ownership_transferred: el nuevo y el anterior titular reciben su aviso, sin nombrar a la otra persona", async () => {
      const res = await request(h.app)
        .post("/api/v1/tenant/transfer-ownership")
        .set({ Authorization: `Bearer ${await ownerAccess()}` })
        .send({ userId: h.seed.a.agentId, password: h.passwords.ownerA.password });
      expect(res.status).toBe(200);
      const jobs = await outboxRows(h.migrator, `"payload"->>'template' = 'ownership_transferred'`);
      expect(jobs).toHaveLength(2);
      for (const job of jobs) {
        expect(
          Object.keys(
            (
              await q<{ payload: object }>(`SELECT "payload" FROM "OutboxJob" WHERE "id" = $1`, [
                job.id,
              ])
            )[0]!.payload,
          ).sort(),
        ).toEqual(["kind", "template", "userId"]);
      }
      await run();
      expect(sender.sent.map((mail) => mail.to[0]).sort()).toEqual(
        [h.seed.a.ownerEmail, h.seed.a.agentEmail].sort(),
      );
      const toNew = sender.to(h.seed.a.agentEmail)[0]!;
      const toPrevious = sender.to(h.seed.a.ownerEmail)[0]!;
      expect(toNew.subject).toBe("Ahora sos el titular de la cuenta de SmartProp");
      expect(toPrevious.subject).toBe("Se transfirió la titularidad de la cuenta de SmartProp");
      expect(toPrevious.text).toContain("administrador");
      for (const mail of [toNew, toPrevious]) {
        expect(mail.text).not.toContain(h.seed.a.ownerEmail);
        expect(mail.text).not.toContain(h.seed.a.agentEmail);
        expect(mail.text).not.toContain("http");
      }
      expect(
        (await outboxRows(h.migrator, `"payload"->>'template' = 'ownership_transferred'`)).map(
          (job) => job.status,
        ),
      ).toEqual(["done", "done"]);
    });

    it("un usuario inactivo no recibe el aviso: el job termina done sin enviar", async () => {
      await insertJob(h.migrator, {
        tenantId: h.seed.a.id,
        key: `${h.seed.a.id}:notice-inactive`,
        nextRunAt: h.clock.now(),
        payload: { template: "password_changed", userId: h.seed.a.agentId },
      });
      await q(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [h.seed.a.agentId]);
      await run();
      expect((await outboxRows(h.migrator))[0]!.status).toBe("done");
      expect(sender.sent).toHaveLength(0);
    });

    it("un job con otro formato (clave de mas) no rompe la pasada: ese job falla y el resto se procesa", async () => {
      await insertJob(h.migrator, {
        tenantId: h.seed.a.id,
        key: `${h.seed.a.id}:legacy`,
        nextRunAt: h.clock.now(),
        payload: {
          template: "password_changed",
          userId: h.seed.a.ownerId,
          extraId: h.seed.a.ownerId,
        },
      });
      await forgot(h.seed.a.ownerEmail);
      await run();
      expect(sender.sent).toHaveLength(1); // el restablecer salio
      const rows = await outboxRows(h.migrator, `"payload"->>'extraId' IS NOT NULL`);
      expect(rows[0]!.status).not.toBe("done");
    });
  });

  describe("aislamiento entre tenants (SEC-09, SEC-12, SEC-14)", () => {
    it("un job de A con el userId o el invitationId de B no emite token ni envia nada, y B no cambia", async () => {
      const fingerprint = async () =>
        JSON.stringify([
          await q(`SELECT * FROM "PasswordResetToken" WHERE "tenantId" = $1`, [h.seed.b.id]),
          await q(`SELECT * FROM "Invitation" WHERE "tenantId" = $1`, [h.seed.b.id]),
          await q(`SELECT * FROM "User" WHERE "tenantId" = $1 ORDER BY "id"`, [h.seed.b.id]),
        ]);
      const before = await fingerprint();
      for (const [key, payload] of [
        ["x1", { template: "password_reset", userId: h.seed.b.ownerId }],
        ["x2", { template: "user_invitation", invitationId: h.seed.b.invitationId }],
      ] as const) {
        await insertJob(h.migrator, {
          tenantId: h.seed.a.id,
          key: `${h.seed.a.id}:${key}`,
          nextRunAt: h.clock.now(),
          payload,
        });
      }
      await run(["a"]);
      expect((await outboxRows(h.migrator)).map((job) => job.status)).toEqual(["done", "done"]);
      expect(sender.sent).toHaveLength(0);
      expect(await fingerprint()).toBe(before);
    });

    it("la pasada de A no toca los jobs de B", async () => {
      await insertJob(h.migrator, {
        tenantId: h.seed.b.id,
        key: `${h.seed.b.id}:pending-b`,
        nextRunAt: h.clock.now(),
        payload: { template: "password_reset", userId: h.seed.b.ownerId },
      });
      await run(["a"]);
      expect((await outboxRows(h.migrator))[0]).toMatchObject({ status: "pending", attempts: 0 });
      expect(sender.sent).toHaveLength(0);
      await run(["b"]);
      expect(sender.sent).toHaveLength(1);
      expect(sender.sent[0]!.to).toEqual([h.seed.b.ownerEmail]);
      // El token quedo bajo el tenant B y nunca bajo A.
      expect(
        await q(`SELECT 1 FROM "PasswordResetToken" WHERE "tenantId" = $1`, [h.seed.a.id]),
      ).toHaveLength(0);
    });

    it("el token emitido para A no restablece a un usuario de B", async () => {
      await forgot(h.seed.a.ownerEmail);
      await run();
      const token = linkOf(sender.sent[0]!, "/smartprop/restablecer");
      expect((await reset(token)).status).toBe(200);
      const logins = await request(h.app)
        .post("/api/v1/auth/login")
        .send(loginBody(h.passwords.ownerB));
      expect(logins.status).toBe(200); // la contrasena de B no cambio
    });
  });

  it("un payload con claves de mas (p. ej. un email) no se envia como email de cuenta", async () => {
    await insertJob(h.migrator, {
      tenantId: h.seed.a.id,
      key: `${h.seed.a.id}:extra`,
      nextRunAt: h.clock.now(),
      payload: { template: "password_reset", userId: h.seed.a.ownerId, extraId: h.seed.a.ownerId },
    });
    await run();
    expect(sender.sent).toHaveLength(0);
    expect(await q(`SELECT 1 FROM "PasswordResetToken"`)).toHaveLength(0);
  });
});
