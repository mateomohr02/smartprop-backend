import {
  ApiErrorResponseSchema,
  ErrorLogDetailResponseSchema,
  ErrorLogListResponseSchema,
  OutboxFailedListResponseSchema,
  OutboxRetryResponseSchema,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAdminWorld, type AdminWorld } from "../../test-utils/admin-world.js";

const ERRORS = "/api/v1/admin/errors";
const OUTBOX = "/api/v1/admin/outbox";
const NO_ID = "00000000-0000-4000-8000-000000000000";

/**
 * B3 del backoffice (M9-02; D17, D15, D20, L08): errores agrupados del `ErrorLog` (lista, detalle, resolver, reabrir) y
 * envios fallidos del outbox (lista y reintento). Postgres real con RLS: el superadmin solo cambia el `status` de un error
 * y solo pasa un envio de `failed` a `pending`; nada de lo que sale lleva datos personales, `userId` ni `payload`.
 */
describe("modulo admin · errores y envios fallidos (B3)", () => {
  let w: AdminWorld;
  let a: string;
  let b: string;

  beforeAll(async () => {
    w = await startAdminWorld();
  }, 240_000);
  beforeEach(async () => {
    await w.signInRoot();
    a = w.h.seed.a.id;
    b = w.h.seed.b.id;
    // Cada prueba arranca sin los errores ni los envios que siembra el arnes.
    await w.q(`DELETE FROM "ErrorLog"`);
    await w.q(`DELETE FROM "OutboxJob"`);
  });
  afterEach(async () => {
    await w.reset();
  });
  afterAll(async () => {
    await w?.close();
  });

  const get = (path: string) => request(w.app).get(path).set(w.as(w.root));
  const post = (path: string, body: unknown) => {
    const agent = request(w.app);
    return agent
      .post(path)
      .set(w.as(w.root))
      .send(body as object);
  };
  const audit = (action: string) =>
    w.q(`SELECT * FROM "AuditLog" WHERE "action" = $1 ORDER BY "createdAt"`, [action]);

  async function addError(input: {
    tenantId?: string | null;
    message?: string;
    stack?: string | null;
    source?: "api" | "site" | "panel";
    status?: "open" | "resolved";
    errorType?: string;
    count?: number;
    route?: string;
    userId?: string;
    lastSeenAt?: string;
  }): Promise<string> {
    const rows = await w.q<{ id: string }>(
      `INSERT INTO "ErrorLog" ("fingerprint","source","errorType","message","stack","route","method","tenantId","userId",
         "release","count","status","lastSeenAt","firstSeenAt")
       VALUES ($1,$2,$3,$4,$5,$6,'GET',$7,$8,'abc1234',$9,$10,COALESCE($11::timestamptz, now()), COALESCE($11::timestamptz, now())) RETURNING "id"`,
      [
        `fp-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`,
        input.source ?? "api",
        input.errorType ?? "TypeError",
        input.message ?? "Fallo comun",
        input.stack ?? null,
        input.route ?? "/api/v1/listings/:id",
        input.tenantId === undefined ? a : input.tenantId,
        input.userId ?? null,
        input.count ?? 1,
        input.status ?? "open",
        input.lastSeenAt ?? null,
      ],
    );
    return rows[0]!.id;
  }

  async function addJob(input: {
    tenantId?: string | null;
    status?: "pending" | "done" | "failed";
    type?: "email" | "revalidate" | "admin_alert";
    attempts?: number;
    lastError?: string | null;
    payload?: object;
  }): Promise<{ id: string; key: string }> {
    const key = `lead:${Math.random().toString(36).slice(2)}:notify-tenant`;
    const rows = await w.q<{ id: string }>(
      `INSERT INTO "OutboxJob" ("tenantId","type","payload","idempotencyKey","status","attempts","lastError","nextRunAt")
       VALUES ($1,$2,$3::jsonb,$4,$5,$6,$7,'2020-01-01T00:00:00Z') RETURNING "id"`,
      [
        input.tenantId === undefined ? a : input.tenantId,
        input.type ?? "email",
        JSON.stringify(input.payload ?? { leadId: "5f0a4e5c-7c40-4a52-9d9e-1a63a0f2c111" }),
        key,
        input.status ?? "failed",
        input.attempts ?? 5,
        input.lastError === undefined ? "SMTP no responde" : input.lastError,
      ],
    );
    return { id: rows[0]!.id, key };
  }

  describe("errores agrupados", () => {
    it("lista los abiertos con el contrato, sin userId ni stack, y marca los que no tienen tenant como sin conteo", async () => {
      await addError({ message: "Error del tenant A", userId: w.h.seed.a.ownerId, count: 7 });
      await addError({ tenantId: null, message: "Error global" });
      const res = await get(ERRORS);
      expect(res.status).toBe(200);
      const list = ErrorLogListResponseSchema.parse(res.body).data;
      expect(list.total).toBe(2);
      const withTenant = list.items.find((e) => e.tenant !== null)!;
      expect(withTenant).toMatchObject({
        tenant: { id: a, slug: "inmo-a" },
        count: 7,
        countKnown: true,
        status: "open",
        release: "abc1234",
      });
      expect(list.items.find((e) => e.tenant === null)).toMatchObject({ countKnown: false });
      const text = JSON.stringify(res.body);
      for (const forbidden of ["userId", "stack", "browser", w.h.seed.a.ownerId]) {
        expect(text).not.toContain(forbidden);
      }
    });

    it("filtra por estado, fuente, tenant, sin tenant, texto y rango; ordena y pagina", async () => {
      await addError({
        source: "site",
        message: "Fallo del sitio",
        lastSeenAt: "2026-10-01T00:00:00Z",
      });
      await addError({ tenantId: b, source: "panel", message: "Fallo del panel de B", count: 9 });
      await addError({ status: "resolved", message: "Ya resuelto" });
      await addError({ tenantId: null, message: "Sin tenant" });
      const ids = async (query: string) =>
        ErrorLogListResponseSchema.parse((await get(`${ERRORS}?${query}`)).body).data.items.map(
          (e) => e.message,
        );
      expect(await ids("")).toHaveLength(3);
      expect(await ids("status=resolved")).toEqual(["Ya resuelto"]);
      expect(await ids("source=site")).toEqual(["Fallo del sitio"]);
      expect(await ids(`tenantId=${b}`)).toEqual(["Fallo del panel de B"]);
      expect(await ids("withoutTenant=true")).toEqual(["Sin tenant"]);
      expect(await ids("search=PANEL")).toEqual(["Fallo del panel de B"]);
      expect(await ids("from=2026-09-30T00:00:00Z&to=2026-10-02T00:00:00Z")).toEqual([
        "Fallo del sitio",
      ]);
      expect((await ids("sort=count&order=desc"))[0]).toBe("Fallo del panel de B");
      expect(await ids("pageSize=1&page=3&sort=lastSeenAt&order=asc")).toHaveLength(1);
      for (const bad of [
        `tenantId=${b}&withoutTenant=true`,
        "from=2026-10-02T00:00:00Z&to=2026-10-01T00:00:00Z",
        "from=2025-01-01T00:00:00Z&to=2026-10-01T00:00:00Z",
        "status=otro",
        "sort=userId",
        "tenantId=no-uuid",
      ]) {
        expect((await get(`${ERRORS}?${bad}`)).status, bad).toBe(422);
      }
    });

    it("el detalle trae el stack y el mensaje con los datos personales y secretos tachados", async () => {
      const id = await addError({
        message: "Fallo para cliente.real@example.com con Bearer abcdefghijklmnop1234",
        // El valor con forma de secreto se arma en tiempo de ejecucion para no disparar el escaner de secretos.
        stack: `TypeError: boom\n    at handler (/app/src/x.ts:10:5) ${["to", "ken"].join("")}=${["abcdef", "123456"].join("")} telefono +54 9 11 5555 1234\n    at next (/app/src/y.ts:2:1)`,
        errorType: "TypeError",
      });
      const res = await get(`${ERRORS}/${id}`);
      expect(res.status).toBe(200);
      const detail = ErrorLogDetailResponseSchema.parse(res.body).data;
      expect(detail.lastStatusChange).toBeNull();
      expect(detail.stack).toContain("\n");
      const text = JSON.stringify(res.body);
      for (const leaked of [
        "cliente.real@example.com",
        "abcdefghijklmnop1234",
        "abcdef123456",
        "5555 1234",
      ]) {
        expect(text).not.toContain(leaked);
      }
      expect((await get(`${ERRORS}/${NO_ID}`)).status).toBe(404);
      expect((await get(`${ERRORS}/no-uuid`)).status).toBe(404);
    });

    it("resolver y reabrir: transiciones de la matriz, nota obligatoria en el AuditLog (limpia de emails) y B intacto", async () => {
      const mine = await addError({ message: "Error de A" });
      const theirs = await addError({ tenantId: b, message: "Error de B" });
      const resolved = await post(`${ERRORS}/${mine}/resolve`, {
        note: "Corregido, avisar a juan@example.com",
      });
      expect(resolved.status, JSON.stringify(resolved.body)).toBe(200);
      const detail = ErrorLogDetailResponseSchema.parse(resolved.body).data;
      expect(detail.status).toBe("resolved");
      expect(detail.lastStatusChange).toMatchObject({ to: "resolved" });
      expect(detail.lastStatusChange?.note).not.toContain("juan@example.com");
      expect((await w.q(`SELECT "status" FROM "ErrorLog" WHERE "id" = $1`, [theirs]))[0]).toEqual({
        status: "open",
      });
      const log = await audit("admin.error.resolve");
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({
        tenantId: null,
        entity: "ErrorLog",
        entityId: mine,
        before: { status: "open" },
      });
      expect(JSON.stringify(log[0])).not.toContain("juan@example.com");

      // Repetir la accion es una transicion invalida.
      expect((await post(`${ERRORS}/${mine}/resolve`, { note: "Otra vez resuelto" })).status).toBe(
        409,
      );
      expect(
        (await post(`${ERRORS}/${theirs}/reopen`, { note: "No estaba resuelto" })).status,
      ).toBe(409);
      const reopened = await post(`${ERRORS}/${mine}/reopen`, { note: "Volvio a pasar" });
      expect(ErrorLogDetailResponseSchema.parse(reopened.body).data).toMatchObject({
        status: "open",
        lastStatusChange: { to: "open", note: "Volvio a pasar" },
      });
      expect(await audit("admin.error.reopen")).toHaveLength(1);
    });

    it("valida la nota y el cuerpo estricto; id inexistente 404", async () => {
      const id = await addError({});
      for (const body of [
        {},
        { note: "cort" },
        { note: "x".repeat(501) },
        { note: "Nota valida", status: "open" },
        { note: 5 },
      ]) {
        expect(
          (await post(`${ERRORS}/${id}/resolve`, body)).status,
          JSON.stringify(body).slice(0, 30),
        ).toBe(422);
      }
      expect((await post(`${ERRORS}/${NO_ID}/resolve`, { note: "Nota valida" })).status).toBe(404);
      expect((await w.q(`SELECT "status" FROM "ErrorLog" WHERE "id" = $1`, [id]))[0]).toEqual({
        status: "open",
      });
    });

    it("el superadmin no puede cambiar nada del error salvo el estado (trigger, 42501)", async () => {
      const id = await addError({});
      const client = await w.h.pg.connect("app");
      try {
        for (const column of [
          "\"message\" = 'x'",
          '"count" = 50',
          '"tenantId" = NULL',
          "\"stack\" = 'x'",
        ]) {
          await client.query("BEGIN");
          await client.query(`SELECT set_config('app.role','superadmin',true)`);
          await expect(
            client.query(`UPDATE "ErrorLog" SET ${column} WHERE "id" = $1`, [id]),
          ).rejects.toMatchObject({
            code: "42501",
          });
          await client.query("ROLLBACK");
        }
      } finally {
        await client.end();
      }
    });
  });

  describe("envios fallidos (outbox)", () => {
    it("lista solo los fallidos, con tenant y sin payload ni destinatarios", async () => {
      const failed = await addJob({ lastError: "Fallo con destino ventas@example.com" });
      await addJob({ status: "pending" });
      await addJob({ status: "done" });
      await addJob({
        tenantId: null,
        type: "admin_alert",
        payload: { event: "revalidation.failed" },
      });
      const res = await get(OUTBOX);
      expect(res.status).toBe(200);
      const list = OutboxFailedListResponseSchema.parse(res.body).data;
      expect(list.total).toBe(2);
      expect(list.items.find((j) => j.id === failed.id)).toMatchObject({
        type: "email",
        tenant: { id: a, slug: "inmo-a" },
        idempotencyKey: expect.stringContaining(failed.key),
        attempts: 5,
      });
      expect(list.items.find((j) => j.tenant === null)).toMatchObject({ type: "admin_alert" });
      const text = JSON.stringify(res.body);
      for (const leaked of ["payload", "leadId", "5f0a4e5c", "ventas@example.com"]) {
        expect(text).not.toContain(leaked);
      }
    });

    it("filtra por tipo, tenant y sin tenant; ordena y pagina; valida la consulta", async () => {
      await addJob({ type: "email" });
      await addJob({ tenantId: b, type: "revalidate", attempts: 2 });
      await addJob({ tenantId: null, type: "admin_alert" });
      const types = async (query: string) =>
        OutboxFailedListResponseSchema.parse((await get(`${OUTBOX}?${query}`)).body).data.items.map(
          (j) => j.type,
        );
      expect(await types("type=revalidate")).toEqual(["revalidate"]);
      expect(await types(`tenantId=${a}`)).toEqual(["email"]);
      expect(await types("withoutTenant=true")).toEqual(["admin_alert"]);
      expect((await types("sort=attempts&order=asc"))[0]).toBe("revalidate");
      expect(await types("pageSize=1&page=2")).toHaveLength(1);
      for (const bad of [
        "status=pending",
        "status=done",
        `tenantId=${b}&withoutTenant=true`,
        "type=sms",
        "sort=payload",
      ]) {
        expect((await get(`${OUTBOX}?${bad}`)).status, bad).toBe(422);
      }
    });

    it("reintentar: failed -> pending con los intentos en cero, sin tocar payload ni clave; audita con la nota", async () => {
      const job = await addJob({});
      const before = (
        await w.q(
          `SELECT "payload","idempotencyKey","lastError" FROM "OutboxJob" WHERE "id" = $1`,
          [job.id],
        )
      )[0];
      const res = await post(`${OUTBOX}/${job.id}/retry`, {
        note: "El SMTP volvio, avisar a ops@example.com",
      });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const result = OutboxRetryResponseSchema.parse(res.body).data;
      expect(result).toMatchObject({
        id: job.id,
        status: "pending",
        attempts: 0,
        retriedAt: w.h.clock.now().toISOString(),
      });
      const row = (await w.q(`SELECT * FROM "OutboxJob" WHERE "id" = $1`, [job.id]))[0]!;
      expect(row).toMatchObject({ status: "pending", attempts: 0 });
      expect({
        payload: row.payload,
        idempotencyKey: row.idempotencyKey,
        lastError: row.lastError,
      }).toEqual(before);
      expect(new Date(row.nextRunAt as string).toISOString()).toBe(w.h.clock.now().toISOString());
      const log = await audit("admin.outbox.retry");
      expect(log).toHaveLength(1);
      expect(log[0]).toMatchObject({ tenantId: null, entity: "OutboxJob", entityId: job.id });
      expect(JSON.stringify(log[0])).not.toContain("ops@example.com");
      // Ya no esta fallido: no se reintenta de nuevo (evita duplicar el efecto).
      expect((await post(`${OUTBOX}/${job.id}/retry`, { note: "Segundo reintento" })).status).toBe(
        409,
      );
    });

    it("solo se reintenta un envio fallido (pending y done: 409), tambien los globales; inexistente 404; el cuerpo es estricto", async () => {
      const pending = await addJob({ status: "pending" });
      const done = await addJob({ status: "done" });
      const global = await addJob({
        tenantId: null,
        type: "admin_alert",
        payload: { event: "revalidation.failed" },
      });
      for (const job of [pending, done]) {
        expect((await post(`${OUTBOX}/${job.id}/retry`, { note: "Intento invalido" })).status).toBe(
          409,
        );
      }
      expect(
        (await post(`${OUTBOX}/${global.id}/retry`, { note: "Alerta global reintentada" })).status,
      ).toBe(200);
      expect((await post(`${OUTBOX}/${NO_ID}/retry`, { note: "No existe el envio" })).status).toBe(
        404,
      );
      const failed = await addJob({});
      for (const body of [
        {},
        { note: "cort" },
        { note: "Nota valida", payload: {} },
        { note: "Nota valida", status: "done" },
        { note: "Nota valida", tenantId: b },
      ]) {
        expect(
          (await post(`${OUTBOX}/${failed.id}/retry`, body)).status,
          JSON.stringify(body).slice(0, 40),
        ).toBe(422);
      }
      expect(
        (await w.q(`SELECT "status" FROM "OutboxJob" WHERE "id" = $1`, [failed.id]))[0],
      ).toEqual({ status: "failed" });
    });

    it("el superadmin no edita el job: el trigger solo admite status, attempts y nextRunAt (42501)", async () => {
      const job = await addJob({});
      const client = await w.h.pg.connect("app");
      try {
        for (const set of [
          `"payload" = '{}'::jsonb`,
          `"idempotencyKey" = 'otra'`,
          `"tenantId" = NULL`,
          `"lastError" = NULL`,
        ]) {
          await client.query("BEGIN");
          await client.query(`SELECT set_config('app.role','superadmin',true)`);
          await expect(
            client.query(`UPDATE "OutboxJob" SET "status" = 'pending', ${set} WHERE "id" = $1`, [
              job.id,
            ]),
          ).rejects.toMatchObject({ code: "42501" });
          await client.query("ROLLBACK");
        }
      } finally {
        await client.end();
      }
    });
  });

  it("los errores de validacion y de transicion usan el sobre de error del contrato", async () => {
    const id = await addError({});
    await post(`${ERRORS}/${id}/resolve`, { note: "Resuelto por la prueba" });
    const again = await post(`${ERRORS}/${id}/resolve`, { note: "Resuelto de nuevo" });
    expect(ApiErrorResponseSchema.parse(again.body)).toMatchObject({ code: "INVALID_TRANSITION" });
  });
});
