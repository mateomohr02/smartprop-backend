import {
  EXPORT_DATASETS,
  ExportDownloadResponseSchema,
  ExportListResponseSchema,
  ExportResponseSchema,
} from "@smartprop/shared";
import { randomBytes } from "node:crypto";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { encodeBase32, totpAad, totpCode, totpStep } from "../../src/shared/crypto/index.js";
import { FakeEmailSender } from "../../src/integrations/email/index.js";
import { FakeExportStorage } from "../../src/integrations/export-storage/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { registerEmailHandlers } from "../../src/worker/handlers/index.js";
import { runBillingLifecycle } from "../../src/worker/jobs/billing-lifecycle.js";
import { expectSqlState, inContext } from "../../test-utils/db-context.js";
import {
  diffSnapshots,
  snapshotTenant,
  startIsolationWorld,
  type IsolationWorld,
} from "../../test-utils/isolation-world.js";
import { readZip } from "../../test-utils/zip.js";

/**
 * Exportacion de datos a pedido (M8-04, D24, D25): el superadmin la solicita (202), el worker genera un ZIP de CSV en el
 * contexto del tenant, el archivo vive 7 dias y se descarga por una URL firmada de 15 minutos, con 2FA en cada descarga y 3
 * descargas por pedido como maximo. El superadmin nunca recibe datos del tenant por la API. Postgres real con RLS, dos
 * tenants y almacen de archivos y email FALSOS.
 */
describe("exportacion de datos a pedido (M8-04)", () => {
  let world: IsolationWorld;
  const sender = new FakeEmailSender();
  const logs: string[] = [];
  const logger = {
    info: (o: unknown, m: string) => logs.push(JSON.stringify([o, m])),
    warn: (o: unknown, m: string) => logs.push(JSON.stringify([o, m])),
    error: (o: unknown, m: string) => logs.push(JSON.stringify([o, m])),
  };

  beforeAll(async () => {
    world = await startIsolationWorld();
  }, 240_000);
  afterAll(async () => {
    await world?.stop();
  });
  beforeEach(async () => {
    await world.reset();
    sender.reset();
    logs.length = 0;
    world.clock.set("2026-11-11T12:00:00Z");
  });

  const admin = (token = world.superadminToken()) => ({ Authorization: `Bearer ${token}` });
  const post = (tenantId: string, body: object = {}, token?: string) =>
    request(world.app)
      .post(`/api/v1/admin/tenants/${tenantId}/export`)
      .set(admin(token))
      .send(body);
  const get = (path: string, token?: string) =>
    request(world.app).get(`/api/v1/admin/tenants/${path}`).set(admin(token));
  const q = async <T = Record<string, unknown>>(
    sql: string,
    params: unknown[] = [],
  ): Promise<T[]> => (await world.migrator.query(sql, params)).rows as T[];

  const runWorker = (
    maxAttempts = 3,
    tenants: string[] = [world.seed.a.id, world.seed.b.id],
    storage: FakeExportStorage = world.exportStorage,
  ) => {
    const registry = new HandlerRegistry();
    registerEmailHandlers(registry, {
      sequelize: world.sequelize,
      sender,
      logger,
      maxAttempts,
      fallbackFromAddress: "avisos@smartprop.example.com",
      confirmationPerTenantPerHour: 60,
      adminAlertRecipients: ["alertas@smartprop.example.com"],
      appBaseUrl: "https://app.example.com",
      exportStorage: storage,
    });
    return createOutboxRunner({
      sequelize: world.sequelize,
      registry,
      logger,
      jitter: () => 0,
      config: { maxAttempts, backoffBaseMs: 1_000, backoffMaxMs: 60_000 },
    }).runOnce(world.clock, { tenantIds: tenants });
  };
  /** Descarga (D25): POST con el codigo 2FA del superadmin. */
  const downloadOf = (tenantId: string, exportId: string, code: string, token?: string) =>
    request(world.app)
      .post(`/api/v1/admin/tenants/${tenantId}/exports/${exportId}/download`)
      .set(admin(token))
      .send({ code });
  /** Siguiente paso TOTP: cada descarga exige un codigo MAYOR que el ultimo usado. */
  const nextTotpStep = (): void => world.clock.advance(30_000);
  /** Un segundo superadmin (secreto TOTP y sesion propios), para pruebas de concurrencia entre dos superadmins. */
  const createSecondSuperadmin = async (): Promise<{ secret: Buffer; token: string }> => {
    const secret = randomBytes(20);
    const rows = await q<{ id: string }>(
      `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash","totpSecretEnc")
       VALUES (NULL,'superadmin','root2@example.com','root2@example.com','Root 2','hash-root-2','enc:totp') RETURNING "id"`,
    );
    const userId = rows[0]!.id;
    await q(`UPDATE "User" SET "totpSecretEnc" = $1 WHERE "id" = $2`, [
      world.cipher.encrypt(encodeBase32(secret), totpAad(userId)),
      userId,
    ]);
    const family = await q<{ familyId: string }>(
      `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt","mfaVerifiedAt")
       VALUES ($1,NULL,'session-root2',gen_random_uuid(), now() + interval '30 days', now()) RETURNING "familyId"`,
      [userId],
    );
    const token = world.jwt.sign({
      sub: userId,
      sid: family[0]!.familyId,
      tid: null,
      role: "superadmin",
      mfa: true,
    });
    return { secret, token };
  };
  /** Solicita la exportacion de A y devuelve su id. */
  const requestA = async (body: object = {}): Promise<string> => {
    const res = await post(world.seed.a.id, body).expect(202);
    return ExportResponseSchema.parse(res.body).data!.id;
  };

  describe("solicitud (POST /admin/tenants/:id/export)", () => {
    it("202 con el pedido; crea el DataExport y el job `export` SOLO del tenant pedido, con solo ids en el outbox", async () => {
      const beforeB = await snapshotTenant(world.migrator, world.seed.b.id);
      const dto = ExportResponseSchema.parse((await post(world.seed.a.id).expect(202)).body).data!;
      expect(dto).toMatchObject({
        status: "requested",
        format: "csv",
        requestedByRole: "superadmin",
        readyAt: null,
        expiresAt: null,
      });
      expect(dto.datasets).toEqual([...EXPORT_DATASETS]);
      const jobs = await q<{
        tenantId: string;
        payload: Record<string, unknown>;
        idempotencyKey: string;
      }>(`SELECT "tenantId","payload","idempotencyKey" FROM "OutboxJob" WHERE "type" = 'export'`);
      expect(jobs).toHaveLength(1);
      expect(jobs[0]!.tenantId).toBe(world.seed.a.id);
      expect(jobs[0]!.payload).toEqual({ exportId: dto.id });
      expect(diffSnapshots(beforeB, await snapshotTenant(world.migrator, world.seed.b.id))).toEqual(
        [],
      );
      // Queda en la auditoria, sin datos del tenant.
      const audit = await q<{ action: string; after: unknown }>(
        `SELECT "action","after" FROM "AuditLog" WHERE "entity" = 'DataExport' AND "entityId" = $1`,
        [dto.id],
      );
      expect(audit.map((row) => row.action)).toEqual(["export.requested"]);
      // D25: el tenant exportado va en `after` (es un id) y nunca datos de contacto.
      expect(audit[0]!.after).toEqual({
        tenantId: world.seed.a.id,
        datasets: [...EXPORT_DATASETS],
      });
    });

    it("los conjuntos se eligen (sin repetir); un cuerpo con tenantId o campos de mas, vacio de conjuntos o invalido es 422", async () => {
      const dto = ExportResponseSchema.parse(
        (await post(world.seed.a.id, { datasets: ["leads"] }).expect(202)).body,
      ).data!;
      expect(dto.datasets).toEqual(["leads"]);
      for (const body of [
        { tenantId: world.seed.b.id },
        { datasets: [] },
        { datasets: ["leads", "leads"] },
        { datasets: ["users"] },
        { format: "xlsx" },
        { requestedByRole: "owner" },
      ]) {
        expect((await post(world.seed.a.id, body)).status, JSON.stringify(body)).toBe(422);
      }
    });

    it("solo el SUPERADMIN con 2FA: owner, admin, agente, sin sesion y un superadmin sin 2FA no", async () => {
      for (const role of ["owner", "admin", "agent"] as const) {
        const res = await post(world.seed.a.id, {}, world.panelToken("a", role));
        expect([401, 403], role).toContain(res.status);
      }
      expect(
        (await request(world.app).post(`/api/v1/admin/tenants/${world.seed.a.id}/export`).send({}))
          .status,
      ).toBe(401);
      // Un token de superadmin SIN 2FA ni siquiera se puede firmar (claims invalidos): la sesion exige `mfa`.
      expect(() =>
        world.jwt.sign({ sub: world.seed.superadminId, sid: "x", tid: null, role: "superadmin" }),
      ).toThrow(/Claims/);
      expect(await q(`SELECT 1 FROM "DataExport" WHERE "status" = 'requested'`)).toEqual([]);
    });

    it("un tenant inexistente o un id que no es uuid responde 404 sin crear nada", async () => {
      expect((await post("00000000-0000-4000-8000-00000000dead")).status).toBe(404);
      expect((await post("no-es-un-uuid")).status).toBe(404);
      expect(await q(`SELECT 1 FROM "OutboxJob" WHERE "type" = 'export'`)).toEqual([]);
    });

    it("no se exporta un tenant purged ni uno canceled pasado el dia 180; canceled antes del 180 si", async () => {
      const setStatus = async (status: string) => {
        await world.migrator.query("BEGIN");
        await world.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
        await world.migrator.query(`UPDATE "Tenant" SET "status" = $2 WHERE "id" = $1`, [
          world.seed.a.id,
          status,
        ]);
        await world.migrator.query("COMMIT");
      };
      await setStatus("purged");
      expect((await post(world.seed.a.id)).status).toBe(409);
      await setStatus("canceled");
      await q(`UPDATE "Subscription" SET "currentPeriodEnd" = '2026-04-01' WHERE "tenantId" = $1`, [
        world.seed.a.id,
      ]);
      expect((await post(world.seed.a.id)).status).toBe(409);
      await q(`UPDATE "Subscription" SET "currentPeriodEnd" = '2026-10-20' WHERE "tenantId" = $1`, [
        world.seed.a.id,
      ]);
      expect((await post(world.seed.a.id)).status).toBe(202);
    });

    it("la respuesta nunca trae datos del tenant (solo metadatos del pedido)", async () => {
      const res = await post(world.seed.a.id).expect(202);
      const text = JSON.stringify(res.body);
      for (const secret of [
        world.seed.a.contactName,
        world.seed.a.contactEmail,
        world.seed.a.leadMessage,
        world.seed.a.postTitle,
        world.seed.a.ownerEmail,
        world.seed.a.exportKey,
      ]) {
        expect(text).not.toContain(secret);
      }
    });
  });

  describe("el job genera el archivo en el contexto del tenant", () => {
    it("deja el pedido `ready` con el ZIP en la carpeta del tenant, vence a los 7 dias y avisa por email", async () => {
      const exportId = await requestA();
      const summary = await runWorker();
      expect(summary).toMatchObject({ tenantErrors: 0 });
      const [row] = await q<{
        status: string;
        storageKey: string;
        readyAt: Date;
        expiresAt: Date;
      }>(`SELECT "status","storageKey","readyAt","expiresAt" FROM "DataExport" WHERE "id" = $1`, [
        exportId,
      ]);
      expect(row!.status).toBe("ready");
      expect(row!.storageKey).toBe(`smartprop/${world.seed.a.id}/exports/${exportId}.zip`);
      expect(row!.readyAt.toISOString()).toBe("2026-11-11T12:00:00.000Z");
      expect(row!.expiresAt.toISOString()).toBe("2026-11-18T12:00:00.000Z");
      expect(world.exportStorage.files.get(row!.storageKey)?.contentType).toBe("application/zip");
      // Aviso `export_ready` al dueño del tenant, sin enlace ni datos del archivo.
      const mails = sender.sent.filter((mail) => mail.subject.includes("exportación"));
      expect(mails.flatMap((mail) => mail.to)).toContain(world.seed.a.ownerEmail);
      for (const mail of mails) expect(mail.text).not.toMatch(/https?:\/\/|exports\.example/);
    });

    it("el ZIP trae un CSV por conjunto con SOLO filas del tenant: los datos de B no aparecen", async () => {
      const exportId = await requestA();
      await runWorker();
      const key = `smartprop/${world.seed.a.id}/exports/${exportId}.zip`;
      const files = readZip(world.exportStorage.files.get(key)!.body);
      expect(Object.keys(files).sort()).toEqual([
        "leads.csv",
        "listings.csv",
        "posts.csv",
        "properties.csv",
      ]);
      const all = Object.values(files)
        .map((buffer) => buffer.toString("utf8"))
        .join("\n");
      // Lo de A esta...
      expect(files["leads.csv"]!.toString("utf8")).toContain(world.seed.a.contactName);
      expect(files["leads.csv"]!.toString("utf8")).toContain(world.seed.a.contactEmail);
      expect(files["posts.csv"]!.toString("utf8")).toContain(world.seed.a.postTitle);
      expect(files["properties.csv"]!.toString("utf8")).toContain(world.seed.a.propertyId);
      // ...y nada de B (ni el contacto, ni el email, ni el mensaje, ni el id de su tenant).
      for (const forbidden of [
        world.seed.b.contactName,
        world.seed.b.contactEmail,
        world.seed.b.postTitle,
        world.seed.b.propertyId,
        world.seed.b.listingId,
        world.seed.b.id,
      ]) {
        expect(all).not.toContain(forbidden);
      }
      // Sin hashes, secretos ni el contenido de los posts.
      expect(all).not.toMatch(/passwordHash|hash-de-prueba|siteApiKey|Contenido reservado/);
    });

    it("solo los conjuntos pedidos; CSV con BOM y fin de linea CRLF", async () => {
      const exportId = await requestA({ datasets: ["properties"] });
      await runWorker();
      const files = readZip(
        world.exportStorage.files.get(`smartprop/${world.seed.a.id}/exports/${exportId}.zip`)!.body,
      );
      expect(Object.keys(files)).toEqual(["properties.csv"]);
      const text = files["properties.csv"]!.toString("utf8");
      expect(text.charCodeAt(0)).toBe(0xfeff);
      expect(text).toContain("\r\n");
      expect(text.split("\r\n")[0]).toContain("direccion");
    });

    it("un texto escrito por un visitante que parece una formula no se ejecuta en la hoja de calculo (prefijo ')", async () => {
      await q(`UPDATE "Contact" SET "name" = $2 WHERE "id" = $1`, [
        world.seed.a.contactId,
        '=HYPERLINK("http://evil.test","clic"), "comillas"',
      ]);
      const exportId = await requestA({ datasets: ["leads"] });
      await runWorker();
      const csv = readZip(
        world.exportStorage.files.get(`smartprop/${world.seed.a.id}/exports/${exportId}.zip`)!.body,
      )["leads.csv"]!.toString("utf8");
      expect(csv).toContain(`"'=HYPERLINK(""http://evil.test"",""clic""), ""comillas"""`);
      expect(csv).not.toMatch(/(^|,)=HYPERLINK/m);
    });

    it("es idempotente: reejecutar el job de un pedido ya generado no vuelve a subir ni a avisar", async () => {
      const exportId = await requestA();
      await runWorker();
      const puts = world.exportStorage.calls.filter((call) => call.method === "put").length;
      const notices = sender.sent.length;
      await q(
        `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey","payload") VALUES ($1,'export',$2,$3::jsonb)`,
        [world.seed.a.id, `${world.seed.a.id}:export:again`, JSON.stringify({ exportId })],
      );
      await runWorker();
      expect(world.exportStorage.calls.filter((call) => call.method === "put")).toHaveLength(puts);
      expect(sender.sent).toHaveLength(notices);
    });

    it("si el almacen falla, el job se reintenta; en el ultimo intento el pedido queda `failed` y sin archivo", async () => {
      const exportId = await requestA();
      world.exportStorage.unavailable = true;
      await runWorker(1);
      const [row] = await q<{ status: string; storageKey: string | null }>(
        `SELECT "status","storageKey" FROM "DataExport" WHERE "id" = $1`,
        [exportId],
      );
      expect(row).toEqual({ status: "failed", storageKey: null });
      const [job] = await q<{ status: string }>(
        `SELECT "status" FROM "OutboxJob" WHERE "type" = 'export'`,
      );
      expect(job!.status).toBe("failed");
      // Ningun aviso `export_ready` al tenant (los avisos a SmartProp de la solicitud si salen).
      expect(sender.sent.filter((mail) => mail.subject.startsWith("Tu exportación"))).toEqual([]);
    });

    it("los logs no llevan datos del tenant: solo ids y conteos", async () => {
      await requestA();
      await runWorker();
      const text = logs.join("\n");
      expect(text).not.toContain(world.seed.a.contactName);
      expect(text).not.toContain(world.seed.a.contactEmail);
      expect(text).not.toMatch(/@example\.com/);
    });

    it("el job de A no toca a B (B no cambia) y el pedido de B se genera aparte con SUS datos", async () => {
      const beforeB = await snapshotTenant(world.migrator, world.seed.b.id);
      await requestA();
      await runWorker(3, [world.seed.a.id]);
      expect(diffSnapshots(beforeB, await snapshotTenant(world.migrator, world.seed.b.id))).toEqual(
        [],
      );
      const exportB = ExportResponseSchema.parse((await post(world.seed.b.id).expect(202)).body)
        .data!.id;
      await runWorker();
      const files = readZip(
        world.exportStorage.files.get(`smartprop/${world.seed.b.id}/exports/${exportB}.zip`)!.body,
      );
      const all = Object.values(files)
        .map((b) => b.toString("utf8"))
        .join("\n");
      expect(all).toContain(world.seed.b.contactName);
      expect(all).not.toContain(world.seed.a.contactName);
    });
  });

  describe("estado y descarga firmada de 15 minutos", () => {
    const download = (exportId: string, code: string = world.superadminTotp()) =>
      downloadOf(world.seed.a.id, exportId, code);

    it("antes de estar lista no hay descarga (409); el estado se consulta", async () => {
      const exportId = await requestA();
      expect((await download(exportId)).status).toBe(409);
      const status = ExportResponseSchema.parse(
        (await get(`${world.seed.a.id}/exports/${exportId}`).expect(200)).body,
      ).data!;
      expect(status.status).toBe("requested");
    });

    it("lista: URL https firmada que vence a los 15 minutos; vencida o alterada no entrega el archivo", async () => {
      const exportId = await requestA();
      await runWorker();
      const res = ExportDownloadResponseSchema.parse(
        (await download(exportId).expect(200)).body,
      ).data!;
      expect(res.url.startsWith("https://")).toBe(true);
      expect(res.expiresAt).toBe("2026-11-11T12:15:00.000Z");
      // Antes de vencer entrega el archivo; despues, no.
      expect(world.exportStorage.fetch(res.url, new Date("2026-11-11T12:14:59Z"))).not.toBeNull();
      expect(world.exportStorage.fetch(res.url, new Date("2026-11-11T12:15:01Z"))).toBeNull();
      // Alterar el vencimiento o la clave invalida la firma.
      const stretched = res.url.replace(/expires=\d+/, "expires=9999999999");
      expect(world.exportStorage.fetch(stretched, new Date("2026-11-11T12:20:00Z"))).toBeNull();
      const other = res.url.replace(world.seed.a.id, world.seed.b.id);
      expect(world.exportStorage.fetch(other, new Date("2026-11-11T12:01:00Z"))).toBeNull();
    });

    it("la descarga se audita sin guardar la URL y el superadmin no recibe el contenido por API", async () => {
      const exportId = await requestA();
      await runWorker();
      const res = await download(exportId).expect(200);
      expect(JSON.stringify(res.body)).not.toContain(world.seed.a.contactName);
      const audit = await q<{ action: string; userId: string; before: unknown; after: unknown }>(
        `SELECT "action","userId","before","after" FROM "AuditLog" WHERE "entityId" = $1 AND "action" = 'export.downloaded'`,
        [exportId],
      );
      expect(audit).toHaveLength(1);
      // D25: quien descargo y el tenant exportado (un id), sin la URL.
      expect(audit[0]!.userId).toBe(world.seed.superadminId);
      expect(audit[0]!.after).toEqual({ tenantId: world.seed.a.id, downloadNumber: 1 });
      expect(JSON.stringify(audit)).not.toMatch(/https?:|signature/);
    });

    it("la URL firmada no pasa del vencimiento del archivo; vencido o `expired` responde 409", async () => {
      const exportId = await requestA();
      await runWorker();
      // Faltan 5 minutos para que el archivo venza: la URL no vive mas que eso.
      world.clock.set("2026-11-18T11:55:00Z");
      const res = ExportDownloadResponseSchema.parse(
        (await download(exportId).expect(200)).body,
      ).data!;
      expect(res.expiresAt).toBe("2026-11-18T12:00:00.000Z");
      world.clock.set("2026-11-18T12:00:01Z");
      expect((await download(exportId)).status).toBe(409);
      await q(`UPDATE "DataExport" SET "status" = 'expired' WHERE "id" = $1`, [exportId]);
      expect((await download(exportId)).status).toBe(409);
    });

    it("si el almacen no responde al firmar, 503 sin datos", async () => {
      const exportId = await requestA();
      await runWorker();
      world.exportStorage.unavailable = true;
      const res = await download(exportId);
      expect(res.status).toBe(503);
      expect(res.body.message).toBe("Servicio no disponible");
    });

    it("un pedido de otro tenant, o inexistente, responde 404 identico", async () => {
      const exportId = await requestA();
      await runWorker();
      const foreign = await downloadOf(world.seed.b.id, exportId, world.superadminTotp());
      const missing = await downloadOf(
        world.seed.b.id,
        "00000000-0000-4000-8000-00000000dead",
        world.superadminTotp(),
      );
      expect(foreign.status).toBe(404);
      expect(JSON.stringify(foreign.body)).toBe(JSON.stringify(missing.body));
    });
  });

  describe("la base: el superadmin solo crea el pedido y su job, con app.audit_tenant_id (migracion 029)", () => {
    const insertExport = (tenantId: string) =>
      `INSERT INTO "DataExport" ("tenantId","datasets") VALUES ('${tenantId}', ARRAY['leads'])`;
    const insertJob = (tenantId: string, type: string) =>
      `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey","payload")
       VALUES ('${tenantId}', '${type}', 'k-${type}-${tenantId}', '{}'::jsonb)`;

    it("con el tenant auditado inserta el pedido y el job `export` de ESE tenant", async () => {
      await inContext(
        world.appClient,
        { role: "superadmin", userId: world.seed.superadminId, auditTenantId: world.seed.a.id },
        async (c) => {
          expect((await c.query(insertExport(world.seed.a.id))).rowCount).toBe(1);
          expect((await c.query(insertJob(world.seed.a.id, "export"))).rowCount).toBe(1);
        },
      );
    });

    it("sin tenant auditado, con otro tenant o con otro tipo de job la base lo rechaza", async () => {
      const as = (auditTenantId?: string) => ({
        role: "superadmin" as const,
        userId: world.seed.superadminId,
        ...(auditTenantId ? { auditTenantId } : {}),
      });
      await inContext(world.appClient, as(), (c) =>
        expectSqlState(c.query(insertExport(world.seed.a.id)), "42501"),
      );
      await inContext(world.appClient, as(world.seed.a.id), (c) =>
        expectSqlState(c.query(insertExport(world.seed.b.id)), "42501"),
      );
      await inContext(world.appClient, as(), (c) =>
        expectSqlState(c.query(insertJob(world.seed.a.id, "export")), "42501"),
      );
      await inContext(world.appClient, as(world.seed.a.id), (c) =>
        expectSqlState(c.query(insertJob(world.seed.b.id, "export")), "42501"),
      );
      await inContext(world.appClient, as(world.seed.a.id), (c) =>
        expectSqlState(c.query(insertJob(world.seed.a.id, "email")), "42501"),
      );
      // M9-02 (043): `revalidate` solo del tenant auditado (publicar o revertir el sitio): sin el o de otro tenant, no.
      await inContext(world.appClient, as(world.seed.a.id), async (c) => {
        expect((await c.query(insertJob(world.seed.a.id, "revalidate"))).rowCount).toBe(1);
      });
      await inContext(world.appClient, as(), (c) =>
        expectSqlState(c.query(insertJob(world.seed.a.id, "revalidate")), "42501"),
      );
      await inContext(world.appClient, as(world.seed.a.id), (c) =>
        expectSqlState(c.query(insertJob(world.seed.b.id, "revalidate")), "42501"),
      );
      // D25: `admin_alert` solo del tenant auditado (el aviso de cada solicitud y descarga); sin el o de otro tenant, no.
      await inContext(world.appClient, as(world.seed.a.id), async (c) => {
        expect((await c.query(insertJob(world.seed.a.id, "admin_alert"))).rowCount).toBe(1);
      });
      await inContext(world.appClient, as(), (c) =>
        expectSqlState(c.query(insertJob(world.seed.a.id, "admin_alert")), "42501"),
      );
      await inContext(world.appClient, as(world.seed.a.id), (c) =>
        expectSqlState(c.query(insertJob(world.seed.b.id, "admin_alert")), "42501"),
      );
    });

    it("el superadmin no lee ni escribe datos personales aunque tenga el tenant auditado (SEC-11)", async () => {
      await inContext(
        world.appClient,
        { role: "superadmin", userId: world.seed.superadminId, auditTenantId: world.seed.a.id },
        async (c) => {
          for (const table of ["Contact", "Lead", "LeadActivity", "Consent", "Visit"]) {
            expect((await c.query(`SELECT 1 FROM "${table}"`)).rowCount, table).toBe(0);
          }
        },
      );
    });

    it("el tenant no puede crear exportaciones por su cuenta sobre otro tenant (WITH CHECK)", async () => {
      await inContext(world.appClient, { tenantId: world.seed.a.id }, (c) =>
        expectSqlState(c.query(insertExport(world.seed.b.id)), "42501"),
      );
    });

    it("la clave del archivo debe ser la del tenant y el pedido; el estado `ready` exige archivo y fechas", async () => {
      await expect(
        world.migrator.query(
          `INSERT INTO "DataExport" ("tenantId","datasets","status","storageKey","readyAt","expiresAt")
           VALUES ($1, ARRAY['leads'], 'ready', 'https://evil.test/x.zip', now(), now())`,
          [world.seed.a.id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        world.migrator.query(
          `INSERT INTO "DataExport" ("tenantId","datasets","status") VALUES ($1, ARRAY['leads'], 'ready')`,
          [world.seed.a.id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
      await expect(
        world.migrator.query(
          `INSERT INTO "DataExport" ("tenantId","datasets") VALUES ($1, ARRAY['users'])`,
          [world.seed.a.id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });
  describe("D25 · salvaguardas de la descarga: 2FA en cada una, 3 por pedido y un pedido activo por tenant", () => {
    const readyExport = async (): Promise<string> => {
      const exportId = await requestA();
      await runWorker();
      return exportId;
    };
    const countOf = async (exportId: string): Promise<number> =>
      (
        await q<{ downloadCount: number }>(
          `SELECT "downloadCount" FROM "DataExport" WHERE "id" = $1`,
          [exportId],
        )
      )[0]!.downloadCount;
    const audits = (action: string) =>
      q<{ userId: string; entityId: string; after: Record<string, unknown> }>(
        `SELECT "userId","entityId","after" FROM "AuditLog" WHERE "action" = $1 ORDER BY "createdAt"`,
        [action],
      );
    const download = (exportId: string, code: string = world.superadminTotp()) =>
      downloadOf(world.seed.a.id, exportId, code);

    it("sin codigo, con un codigo mal formado o incorrecto no hay descarga; el incorrecto se audita sin el codigo", async () => {
      const exportId = await readyExport();
      const url = `/api/v1/admin/tenants/${world.seed.a.id}/exports/${exportId}/download`;
      for (const body of [{}, { code: "12345" }, { code: "abcdef" }]) {
        const res = await request(world.app).post(url).set(admin()).send(body);
        expect(res.status, JSON.stringify(body)).toBe(422);
      }
      const wrong = world.superadminTotp() === "000000" ? "000001" : "000000";
      const denied = await download(exportId, wrong);
      expect(denied.status).toBe(403);
      expect(JSON.stringify(denied.body)).not.toMatch(/https?:/);
      expect(await countOf(exportId)).toBe(0);
      const [row] = await audits("export.download_denied");
      expect(row).toMatchObject({ userId: world.seed.superadminId, entityId: exportId });
      expect(row!.after).toEqual({ tenantId: world.seed.a.id, reason: "invalid_code" });
      expect(JSON.stringify(row)).not.toContain(wrong);
    });

    it("un codigo ya usado no sirve otra vez (hay que esperar al siguiente) y el fallo no cuenta la descarga", async () => {
      const exportId = await readyExport();
      const code = world.superadminTotp();
      await download(exportId, code).expect(200);
      const reused = await download(exportId, code);
      expect(reused.status).toBe(403);
      expect((await audits("export.download_denied")).at(-1)!.after).toMatchObject({
        reason: "code_reused",
      });
      nextTotpStep();
      await download(exportId).expect(200);
      expect(await countOf(exportId)).toBe(2);
    });

    it("el codigo de un paso anterior al ultimo usado tampoco sirve", async () => {
      const exportId = await readyExport();
      await download(exportId, world.superadminTotp(1)).expect(200);
      // El paso actual es MENOR que el ultimo usado (+1): no avanza.
      expect((await download(exportId, world.superadminTotp(0))).status).toBe(403);
    });

    it("maximo 3 descargas por pedido: la cuarta es 409 aunque el codigo sea valido; cada una deja auditoria y aviso", async () => {
      const exportId = await readyExport();
      for (let n = 1; n <= 3; n += 1) {
        if (n > 1) nextTotpStep();
        await download(exportId).expect(200);
        expect(await countOf(exportId)).toBe(n);
      }
      nextTotpStep();
      const fourth = await download(exportId);
      expect(fourth.status).toBe(409);
      expect(await countOf(exportId)).toBe(3);
      const downloads = await audits("export.downloaded");
      expect(downloads.map((row) => row.after)).toEqual([
        { tenantId: world.seed.a.id, downloadNumber: 1 },
        { tenantId: world.seed.a.id, downloadNumber: 2 },
        { tenantId: world.seed.a.id, downloadNumber: 3 },
      ]);
      const alerts = await q<{ tenantId: string; payload: Record<string, unknown> }>(
        `SELECT "tenantId","payload" FROM "OutboxJob"
          WHERE "type" = 'admin_alert' AND "payload"->>'event' = 'export.downloaded'`,
      );
      expect(alerts).toHaveLength(3);
      for (const alert of alerts) {
        expect(alert.tenantId).toBe(world.seed.a.id);
        expect(alert.payload).toEqual({ exportId, event: "export.downloaded" });
      }
    });

    it("dos descargas simultaneas con la ultima descarga disponible: solo una cuenta", async () => {
      const exportId = await readyExport();
      await q(`UPDATE "DataExport" SET "downloadCount" = 2 WHERE "id" = $1`, [exportId]);
      // D25: el codigo debe ser de un paso MAYOR que el ultimo usado POR ESE superadmin. Con un solo superadmin, dos
      // pedidos en paralelo con pasos s y s+1 dependen del orden de llegada (si llega primero el s+1, el s es un codigo
      // "ya usado" -> 403) y ademas se serializan en la fila del usuario. Para probar el cupo de verdad, cada descarga la
      // hace un superadmin propio, con su propio secreto y su propio codigo valido: no hay dependencia de orden ni de bloqueo.
      const second = await createSecondSuperadmin();
      const [first, other] = await Promise.all([
        download(exportId, world.superadminTotp()),
        downloadOf(
          world.seed.a.id,
          exportId,
          totpCode(second.secret, totpStep(world.clock.now().getTime())),
          second.token,
        ),
      ]);
      expect([first.status, other.status].sort()).toEqual([200, 409]);
      expect(await countOf(exportId)).toBe(3);
    });

    it("un fallo despues del 2FA (almacen caido) no cuenta la descarga ni consume el codigo", async () => {
      const exportId = await readyExport();
      world.exportStorage.unavailable = true;
      expect((await download(exportId)).status).toBe(503);
      world.exportStorage.unavailable = false;
      expect(await countOf(exportId)).toBe(0);
      await download(exportId).expect(200);
    });

    it("los intentos de 2FA estan limitados por superadmin: pasados los permitidos, 429 aunque el codigo sea valido", async () => {
      const exportId = await readyExport();
      const wrong = world.superadminTotp() === "000000" ? "000001" : "000000";
      const statuses: number[] = [];
      for (let i = 0; i < 7; i += 1) statuses.push((await download(exportId, wrong)).status);
      expect(statuses.slice(0, 5)).toEqual([403, 403, 403, 403, 403]);
      expect(statuses.slice(5)).toEqual([429, 429]);
      expect((await download(exportId)).status).toBe(429);
      expect(await countOf(exportId)).toBe(0);
    });

    it("la descarga de un owner o un admin del tenant no existe (solo el superadmin con 2FA)", async () => {
      const exportId = await readyExport();
      for (const role of ["owner", "admin"] as const) {
        const res = await downloadOf(
          world.seed.a.id,
          exportId,
          world.superadminTotp(),
          world.panelToken("a", role),
        );
        expect([401, 403], role).toContain(res.status);
      }
      expect(await countOf(exportId)).toBe(0);
    });

    it("un pedido activo por tenant: la segunda solicitud es 409 (B no se ve afectado); al fallar, agotar las descargas o vencer se pide otro", async () => {
      const first = await requestA();
      expect((await post(world.seed.a.id)).status).toBe(409);
      expect((await post(world.seed.b.id)).status).toBe(202);
      // En proceso sigue activo.
      await q(`UPDATE "DataExport" SET "status" = 'processing' WHERE "id" = $1`, [first]);
      expect((await post(world.seed.a.id)).status).toBe(409);
      // Fallido: se puede pedir otro.
      await q(`UPDATE "DataExport" SET "status" = 'failed' WHERE "id" = $1`, [first]);
      const second = await requestA();
      await runWorker(3, [world.seed.a.id]);
      expect((await post(world.seed.a.id)).status).toBe(409);
      // Agotadas las 3 descargas: se puede pedir otro.
      await q(`UPDATE "DataExport" SET "downloadCount" = 3 WHERE "id" = $1`, [second]);
      const third = await requestA();
      await runWorker(3, [world.seed.a.id]);
      // Vencido (`expired`): se puede pedir otro.
      await q(`UPDATE "DataExport" SET "status" = 'expired' WHERE "id" = $1`, [third]);
      expect((await post(world.seed.a.id)).status).toBe(202);
    });

    it("dos solicitudes simultaneas del mismo tenant: una crea el pedido y la otra es 409 (indice unico parcial)", async () => {
      const [one, two] = await Promise.all([post(world.seed.a.id), post(world.seed.a.id)]);
      expect([one.status, two.status].sort()).toEqual([202, 409]);
      expect(
        await q(`SELECT 1 FROM "DataExport" WHERE "tenantId" = $1 AND "status" = 'requested'`, [
          world.seed.a.id,
        ]),
      ).toHaveLength(1);
      expect(await q(`SELECT 1 FROM "OutboxJob" WHERE "type" = 'export'`)).toHaveLength(1);
    });

    it("cada solicitud y cada descarga avisan a SmartProp (admin_alert del tenant, solo ids) y el email llega sin datos personales", async () => {
      const exportId = await requestA();
      const alerts = await q<{ tenantId: string; payload: Record<string, unknown> }>(
        `SELECT "tenantId","payload" FROM "OutboxJob"
          WHERE "type" = 'admin_alert' AND "payload"->>'event' = 'export.requested'`,
      );
      expect(alerts).toEqual([
        { tenantId: world.seed.a.id, payload: { exportId, event: "export.requested" } },
      ]);
      await runWorker(3, [world.seed.a.id]);
      await download(exportId).expect(200);
      await runWorker(3, [world.seed.a.id]);
      const alertMails = sender.sent.filter((mail) =>
        mail.to.includes("alertas@smartprop.example.com"),
      );
      expect(alertMails.map((mail) => mail.subject).sort()).toEqual([
        "[SmartProp] Se descargó una exportación de datos",
        "[SmartProp] Se solicitó una exportación de datos",
      ]);
      for (const mail of alertMails) {
        expect(mail.text).toContain(exportId);
        for (const secret of [
          world.seed.a.contactName,
          world.seed.a.contactEmail,
          world.seed.a.ownerEmail,
          world.seed.a.leadMessage,
        ]) {
          expect(mail.text).not.toContain(secret);
        }
      }
    });

    it("el aviso export_ready al tenant no promete un enlace ni un envio que nadie hace", async () => {
      await readyExport();
      const mails = sender.sent.filter((mail) =>
        mail.subject.includes("exportación de datos de SmartProp"),
      );
      expect(mails.length).toBeGreaterThan(0);
      for (const mail of mails) {
        expect(mail.text).not.toMatch(/te hará llegar|enlace seguro|15 minutos|https?:/);
        expect(mail.text).toContain("7 días");
      }
    });
  });

  describe("D25 · borrado de archivos de pedidos fallidos o colgados", () => {
    const keyOf = (exportId: string): string =>
      `smartprop/${world.seed.a.id}/exports/${exportId}.zip`;
    const stateOf = async (exportId: string) =>
      (
        await q<{ status: string; fileDeletedAt: Date | null }>(
          `SELECT "status","fileDeletedAt" FROM "DataExport" WHERE "id" = $1`,
          [exportId],
        )
      )[0]!;
    const lifecycle = () =>
      runBillingLifecycle(
        { sequelize: world.sequelize, storage: world.exportStorage },
        world.clock,
        { tenantIds: [world.seed.a.id] },
      );

    it("el ultimo intento fallido borra el archivo de la clave deterministica y deja constancia", async () => {
      const exportId = await requestA();
      // Falla DESPUES de subir: el almacen conserva el archivo pero el pedido no llega a `ready`.
      class UploadsThenFails extends FakeExportStorage {
        override async put(input: Parameters<FakeExportStorage["put"]>[0]): Promise<void> {
          await super.put(input);
          throw new Error("cae despues de subir");
        }
      }
      const flaky = new UploadsThenFails();
      await runWorker(1, [world.seed.a.id], flaky);
      expect((await stateOf(exportId)).status).toBe("failed");
      expect(flaky.files.has(keyOf(exportId))).toBe(false);
      expect(
        flaky.calls.filter((call) => call.method === "delete").map((call) => call.key),
      ).toEqual([keyOf(exportId)]);
      expect((await stateOf(exportId)).fileDeletedAt).not.toBeNull();
    });

    it("si el borrado falla en ese intento, el cron lo reintenta hasta confirmarlo", async () => {
      const exportId = await requestA();
      world.exportStorage.unavailable = true;
      await runWorker(1, [world.seed.a.id]);
      expect(await stateOf(exportId)).toMatchObject({ status: "failed", fileDeletedAt: null });
      // Un archivo huerfano en la clave del pedido fallido (una subida a medias).
      world.exportStorage.unavailable = false;
      await world.exportStorage.put({
        key: keyOf(exportId),
        body: Buffer.from("x"),
        contentType: "application/zip",
      });
      expect((await lifecycle()).exportsCleaned).toBe(1);
      expect(world.exportStorage.files.has(keyOf(exportId))).toBe(false);
      expect((await stateOf(exportId)).fileDeletedAt).not.toBeNull();
      // Idempotente: otra corrida no vuelve a borrar nada.
      expect((await lifecycle()).exportsCleaned).toBe(0);
    });

    it("un pedido colgado (requested o processing hace mas de 24 h) pasa a failed y se borra su archivo; uno reciente no se toca", async () => {
      const hung = await requestA();
      await q(
        `UPDATE "DataExport" SET "status" = 'processing', "requestedAt" = $2 WHERE "id" = $1`,
        [hung, "2026-11-10T11:00:00Z"],
      );
      await world.exportStorage.put({
        key: keyOf(hung),
        body: Buffer.from("x"),
        contentType: "application/zip",
      });
      await lifecycle();
      expect(await stateOf(hung)).toMatchObject({ status: "failed" });
      expect((await stateOf(hung)).fileDeletedAt).not.toBeNull();
      expect(world.exportStorage.files.has(keyOf(hung))).toBe(false);
      // Uno reciente (hace 1 hora) sigue en curso.
      const fresh = await requestA();
      await q(`UPDATE "DataExport" SET "requestedAt" = $2 WHERE "id" = $1`, [
        fresh,
        "2026-11-11T11:00:00Z",
      ]);
      await lifecycle();
      expect(await stateOf(fresh)).toMatchObject({ status: "requested", fileDeletedAt: null });
    });
  });

  describe("D25 · la base: el superadmin solo puede CONTAR una descarga (migracion 030)", () => {
    const asSuperadmin = (auditTenantId?: string) => ({
      role: "superadmin" as const,
      userId: world.seed.superadminId,
      ...(auditTenantId ? { auditTenantId } : {}),
    });
    const bump = `UPDATE "DataExport" SET "downloadCount" = "downloadCount" + 1 WHERE "id" = $1`;

    it("con el tenant auditado suma exactamente 1 a `downloadCount` de un pedido listo", async () => {
      await q(`UPDATE "DataExport" SET "downloadCount" = 1 WHERE "id" = $1`, [
        world.seed.a.exportId,
      ]);
      // `inContext` revierte al terminar: el valor se lee dentro del mismo contexto.
      await inContext(world.appClient, asSuperadmin(world.seed.a.id), async (c) => {
        expect((await c.query(bump, [world.seed.a.exportId])).rowCount).toBe(1);
        const { rows } = await c.query(`SELECT "downloadCount" FROM "DataExport" WHERE "id" = $1`, [
          world.seed.a.exportId,
        ]);
        expect(rows[0].downloadCount).toBe(2);
      });
    });

    it("cualquier otro cambio (estado, fechas, tenant, +2) o un pedido no listo lo rechaza el disparador", async () => {
      await q(`UPDATE "DataExport" SET "downloadCount" = 0 WHERE "id" = $1`, [
        world.seed.a.exportId,
      ]);
      for (const assignment of [
        `"status" = 'expired'`,
        `"expiresAt" = now() + interval '30 days'`,
        `"downloadCount" = 2`,
        `"downloadCount" = "downloadCount" + 1, "fileDeletedAt" = now()`,
        `"downloadCount" = "downloadCount" + 1, "datasets" = ARRAY['leads']`,
      ]) {
        await inContext(world.appClient, asSuperadmin(world.seed.a.id), (c) =>
          expectSqlState(
            c.query(`UPDATE "DataExport" SET ${assignment} WHERE "id" = $1`, [
              world.seed.a.exportId,
            ]),
            "42501",
          ),
        );
      }
      await q(`UPDATE "DataExport" SET "status" = 'failed' WHERE "id" = $1`, [
        world.seed.a.exportId,
      ]);
      await inContext(world.appClient, asSuperadmin(world.seed.a.id), (c) =>
        expectSqlState(c.query(bump, [world.seed.a.exportId]), "42501"),
      );
    });

    it("sin el tenant auditado, o con otro tenant, no actualiza ninguna fila (RLS)", async () => {
      await q(`UPDATE "DataExport" SET "downloadCount" = 0 WHERE "id" = $1`, [
        world.seed.a.exportId,
      ]);
      for (const as of [asSuperadmin(), asSuperadmin(world.seed.b.id)]) {
        await inContext(world.appClient, as, async (c) => {
          expect((await c.query(bump, [world.seed.a.exportId])).rowCount).toBe(0);
        });
      }
    });

    it("el indice unico impide dos pedidos activos del mismo tenant aunque se salten la API; el contador va de 0 a 3", async () => {
      await q(`INSERT INTO "DataExport" ("tenantId","datasets") VALUES ($1, ARRAY['leads'])`, [
        world.seed.a.id,
      ]);
      await expect(
        world.migrator.query(
          `INSERT INTO "DataExport" ("tenantId","datasets") VALUES ($1, ARRAY['leads'])`,
          [world.seed.a.id],
        ),
      ).rejects.toMatchObject({ code: "23505" });
      // Otro tenant si.
      await q(`INSERT INTO "DataExport" ("tenantId","datasets") VALUES ($1, ARRAY['leads'])`, [
        world.seed.b.id,
      ]);
      await expect(
        world.migrator.query(`UPDATE "DataExport" SET "downloadCount" = 4 WHERE "id" = $1`, [
          world.seed.a.exportId,
        ]),
      ).rejects.toMatchObject({ code: "23514" });
    });
  });
  describe("M9 · contrato de la exportacion: descargas restantes, codigos 409 y listado", () => {
    const list = (tenantId: string, token?: string) =>
      request(world.app).get(`/api/v1/admin/tenants/${tenantId}/exports`).set(admin(token));

    it("el DTO trae `downloadsRemaining` y `downloadLimit` y baja con cada descarga; solo un pedido listo tiene descargas", async () => {
      const exportId = await requestA();
      const requested = ExportResponseSchema.parse(
        (await get(`${world.seed.a.id}/exports/${exportId}`).expect(200)).body,
      ).data!;
      expect(requested).toMatchObject({
        status: "requested",
        downloadsRemaining: 0,
        downloadLimit: 3,
      });
      await runWorker();
      const ready = ExportResponseSchema.parse(
        (await get(`${world.seed.a.id}/exports/${exportId}`).expect(200)).body,
      ).data!;
      expect(ready).toMatchObject({ status: "ready", downloadsRemaining: 3, downloadLimit: 3 });
      await downloadOf(world.seed.a.id, exportId, world.superadminTotp()).expect(200);
      const after = ExportResponseSchema.parse(
        (await get(`${world.seed.a.id}/exports/${exportId}`).expect(200)).body,
      ).data!;
      expect(after.downloadsRemaining).toBe(2);
    });

    it("409 EXPORT_ALREADY_ACTIVE con un pedido en curso y EXPORT_DOWNLOAD_LIMIT_REACHED al agotar las descargas", async () => {
      const exportId = await requestA();
      const again = await post(world.seed.a.id);
      expect(again.status).toBe(409);
      expect(again.body.code).toBe("EXPORT_ALREADY_ACTIVE");
      await runWorker();
      await q(`UPDATE "DataExport" SET "downloadCount" = 3 WHERE "id" = $1`, [exportId]);
      nextTotpStep();
      const limit = await downloadOf(world.seed.a.id, exportId, world.superadminTotp());
      expect(limit.status).toBe(409);
      expect(limit.body.code).toBe("EXPORT_DOWNLOAD_LIMIT_REACHED");
      const dto = ExportResponseSchema.parse(
        (await get(`${world.seed.a.id}/exports/${exportId}`).expect(200)).body,
      ).data!;
      expect(dto.downloadsRemaining).toBe(0);
      // Un pedido que todavia no esta listo sigue siendo un 409 generico.
      await q(`UPDATE "DataExport" SET "status" = 'failed' WHERE "id" = $1`, [exportId]);
      const other = await requestA();
      expect((await downloadOf(world.seed.a.id, other, world.superadminTotp())).body.code).toBe(
        "CONFLICT",
      );
    });

    it("GET /admin/tenants/:id/exports: los 20 mas recientes, el mas nuevo primero, sin URL ni datos, validado contra el contrato", async () => {
      // 22 pedidos de A (el sembrado ya existe): solo se activa uno por vez, el resto agotado o vencido.
      await q(`UPDATE "DataExport" SET "status" = 'expired' WHERE "tenantId" = $1`, [
        world.seed.a.id,
      ]);
      for (let i = 0; i < 22; i += 1) {
        await q(
          `INSERT INTO "DataExport" ("tenantId","datasets","status","requestedAt","downloadCount")
           VALUES ($1, ARRAY['leads'], 'failed', $2, 0)`,
          [world.seed.a.id, new Date(Date.UTC(2026, 10, 1, 0, i)).toISOString()],
        );
      }
      const res = await list(world.seed.a.id).expect(200);
      const dto = ExportListResponseSchema.parse(res.body).data!;
      expect(dto).toHaveLength(20);
      const times = dto.map((item) => item.requestedAt);
      expect([...times].sort().reverse()).toEqual(times);
      // El mas nuevo de los 22 sinteticos (minuto 21) o el sembrado (ahora, la fecha de la base): el primero es el mas reciente.
      expect(new Date(times[0]!).getTime()).toBeGreaterThanOrEqual(new Date(times[19]!).getTime());
      const text = JSON.stringify(res.body);
      expect(text).not.toMatch(/https?:|storageKey|smartprop\/|signature/);
      for (const secret of [
        world.seed.a.contactName,
        world.seed.a.contactEmail,
        world.seed.a.leadMessage,
        world.seed.b.id,
        world.seed.a.exportKey,
      ]) {
        expect(text).not.toContain(secret);
      }
    });

    it("el listado es del tenant pedido (el pedido de B no aparece), vacio sin pedidos y 404 con un tenant inexistente o un id invalido", async () => {
      const mine = await requestA();
      const ids = ExportListResponseSchema.parse(
        (await list(world.seed.a.id).expect(200)).body,
      ).data!.map((item) => item.id);
      expect(ids).toContain(mine);
      expect(ids).not.toContain(world.seed.b.exportId);
      await q(`DELETE FROM "DataExport" WHERE "tenantId" = $1`, [world.seed.b.id]);
      expect(
        ExportListResponseSchema.parse((await list(world.seed.b.id).expect(200)).body).data,
      ).toEqual([]);
      expect((await list("00000000-0000-4000-8000-00000000dead")).status).toBe(404);
      expect((await list("no-es-un-uuid")).status).toBe(404);
    });

    it("solo el superadmin con 2FA lista los pedidos: owner, admin, agente y sin sesion no", async () => {
      for (const role of ["owner", "admin", "agent"] as const) {
        const res = await list(world.seed.a.id, world.panelToken("a", role));
        expect([401, 403], role).toContain(res.status);
      }
      expect(
        (await request(world.app).get(`/api/v1/admin/tenants/${world.seed.a.id}/exports`)).status,
      ).toBe(401);
    });
  });
});
