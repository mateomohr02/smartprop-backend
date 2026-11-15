import {
  EXPORT_DATASETS,
  ExportDownloadResponseSchema,
  ExportResponseSchema,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeEmailSender } from "../../src/integrations/email/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { registerEmailHandlers } from "../../src/worker/handlers/index.js";
import { expectSqlState, inContext } from "../../test-utils/db-context.js";
import {
  diffSnapshots,
  snapshotTenant,
  startIsolationWorld,
  type IsolationWorld,
} from "../../test-utils/isolation-world.js";
import { readZip } from "../../test-utils/zip.js";

/**
 * Exportacion de datos a pedido (M8-04, D24): el superadmin la solicita (202), el worker genera un ZIP de CSV en el
 * contexto del tenant, el archivo vive 7 dias y se descarga por una URL firmada de 15 minutos. El superadmin nunca recibe
 * datos del tenant por la API. Postgres real con RLS, dos tenants y almacen de archivos y email FALSOS.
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

  const runWorker = (maxAttempts = 3, tenants: string[] = [world.seed.a.id, world.seed.b.id]) => {
    const registry = new HandlerRegistry();
    registerEmailHandlers(registry, {
      sequelize: world.sequelize,
      sender,
      logger,
      maxAttempts,
      fallbackFromAddress: "avisos@smartprop.example.com",
      confirmationPerTenantPerHour: 60,
      adminAlertRecipients: ["alertas@smartprop.example.com"],
      exportStorage: world.exportStorage,
    });
    return createOutboxRunner({
      sequelize: world.sequelize,
      registry,
      logger,
      jitter: () => 0,
      config: { maxAttempts, backoffBaseMs: 1_000, backoffMaxMs: 60_000 },
    }).runOnce(world.clock, { tenantIds: tenants });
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
      expect(sender.sent.filter((mail) => mail.subject.includes("exportación"))).toEqual([]);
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
    const download = (exportId: string) => get(`${world.seed.a.id}/exports/${exportId}/download`);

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
      const audit = await q<{ action: string; before: unknown; after: unknown }>(
        `SELECT "action","before","after" FROM "AuditLog" WHERE "entityId" = $1 AND "action" = 'export.download_signed'`,
        [exportId],
      );
      expect(audit).toHaveLength(1);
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
      const foreign = await get(`${world.seed.b.id}/exports/${exportId}/download`);
      const missing = await get(
        `${world.seed.b.id}/exports/00000000-0000-4000-8000-00000000dead/download`,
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
      for (const type of ["email", "revalidate", "admin_alert"]) {
        await inContext(world.appClient, as(world.seed.a.id), (c) =>
          expectSqlState(c.query(insertJob(world.seed.a.id, type)), "42501"),
        );
      }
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
});
