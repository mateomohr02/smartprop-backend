import {
  ApiErrorResponseSchema,
  CommercialInquiryAlertPayloadSchema,
  CommercialInquiryDetailResponseSchema,
  CommercialInquiryListResponseSchema,
  CommercialInquiryResponseSchema,
} from "@smartprop/shared";
import request from "supertest";
import { CommercialInquiryActionResultSchema } from "../../src/modules/commercial/commercial.service.js";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeEmailSender } from "../../src/integrations/email/index.js";
import { FAKE_TURNSTILE_TOKENS } from "../../src/integrations/turnstile/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { registerEmailHandlers } from "../../src/worker/handlers/index.js";
import { anonymizeCommercialInquiries } from "../../src/worker/jobs/anonymize-commercial-inquiries.js";
import {
  COMMERCIAL_PATH,
  COMMERCIAL_SERVER_SECRET,
  startCommercialWorld,
  type CommercialWorld,
} from "../../test-utils/commercial-world.js";
import { outboxRows } from "../../test-utils/outbox.js";

const ADMIN = "/api/v1/admin/commercial-inquiries";
const DAY_MS = 86_400_000;

/**
 * Contacto comercial de SmartProp (M10-02): formulario publico del sitio comercial, aviso por outbox, retencion de 90 dias y
 * backoffice del superadmin. Postgres real (rol `app`), Turnstile y email FALSOS. Cada rama del formulario y de las acciones tiene
 * su prueba; ninguna prueba llama a un servicio real.
 */
describe("modulo commercial (M10-02)", () => {
  let w: CommercialWorld;
  beforeAll(async () => {
    w = await startCommercialWorld();
  }, 240_000);
  beforeEach(async () => {
    await w.reset();
  });
  afterAll(async () => {
    await w?.close();
  });

  const rows = () => w.q<Record<string, unknown>>(`SELECT * FROM "CommercialInquiry"`);
  const jobs = () =>
    outboxRows(
      w.h.migrator,
      `"type" = 'admin_alert' AND "payload"->>'template' = 'commercial_inquiry_new'`,
    );

  describe("POST /public/commercial-inquiries", () => {
    it("201: guarda la consulta y encola UN aviso global (solo ids) en la misma transaccion; respuesta { received: true }", async () => {
      const res = await w.submit();
      expect(res.status).toBe(201);
      expect(res.headers["cache-control"]).toBe("private, no-store");
      CommercialInquiryResponseSchema.parse(res.body);
      expect(JSON.stringify(res.body)).not.toMatch(/lucia|example\.com|planes/i);
      const [row] = await rows();
      expect(row).toMatchObject({
        name: "Lucía Fernández",
        email: "lucia@example.com",
        phone: "+5493434000001",
        consentTextVersion: 1,
        readAt: null,
        archivedAt: null,
        anonymizedAt: null,
      });
      expect(row).not.toHaveProperty("tenantId");
      const queue = await jobs();
      expect(queue).toHaveLength(1);
      expect(queue[0]).toMatchObject({ tenantId: null, status: "pending" });
      const { rows: payloads } = await w.h.migrator.query(
        `SELECT "payload","idempotencyKey" FROM "OutboxJob" WHERE "type" = 'admin_alert' AND "payload"->>'template' = 'commercial_inquiry_new'`,
      );
      expect(CommercialInquiryAlertPayloadSchema.parse(payloads[0]!.payload)).toEqual({
        template: "commercial_inquiry_new",
        inquiryId: row!.id,
      });
      expect(payloads[0]!.idempotencyKey).toBe(
        `global:commercial-inquiry:${String(row!.id)}:notify-admin`,
      );
      // El outbox, el AuditLog y el ErrorLog no llevan datos personales.
      const everything = JSON.stringify([
        payloads,
        await w.q(`SELECT * FROM "AuditLog" WHERE "tenantId" IS NULL`),
        await w.q(`SELECT * FROM "ErrorLog"`),
      ]);
      expect(everything).not.toMatch(/Luc|lucia@|Hola, quiero/);
    });

    it("el telefono es opcional y se guarda compactado; la consulta sin telefono tambien se acepta", async () => {
      expect((await w.submit(w.body({ phone: "" }))).status).toBe(201);
      expect((await rows())[0]!.phone).toBeNull();
    });

    it("sin la IP firmada por el servidor de SmartProp -> 401 sin guardar nada: sin headers, firma ajena, vencida o con IP alterada", async () => {
      const ok = w.ipHeaders("203.0.113.7");
      const cases: Array<[string, Record<string, string>]> = [
        ["sin headers", {}],
        ["firma con otra clave", w.ipHeaders("203.0.113.7", { secret: "o".repeat(40) })],
        [
          "firma vencida",
          w.ipHeaders("203.0.113.7", {
            timestamp: Math.floor(w.h.clock.now().getTime() / 1000) - 3600,
          }),
        ],
        ["IP cambiada despues de firmar", { ...ok, "x-sp-client-ip": "198.51.100.9" }],
        ["IP que no es IP", w.ipHeaders("no-es-una-ip")],
      ];
      for (const [label, headers] of cases) {
        const res = await w.submit(w.body(), { headers });
        expect(res.status, label).toBe(401);
        ApiErrorResponseSchema.parse(res.body);
      }
      // `X-Forwarded-For` no reemplaza a la firma.
      expect(
        (await w.submit(w.body(), { headers: { "x-forwarded-for": "198.51.100.9" } })).status,
      ).toBe(401);
      expect(await rows()).toEqual([]);
      expect(await jobs()).toEqual([]);
      expect(w.turnstile.calls).toEqual([]);
    });

    it("honeypot: 200 simulado con el MISMO cuerpo que el exito, sin guardar, sin aviso y sin llamar a Turnstile", async () => {
      const real = await w.submit();
      await w.reset();
      const bot = await w.submit(w.body({ website: "https://spam.example" }));
      expect(bot.status).toBe(200);
      expect(bot.body).toEqual(real.body);
      expect(await rows()).toEqual([]);
      expect(await jobs()).toEqual([]);
      expect(w.turnstile.calls).toEqual([]);
      // Un bot con campos de mas tambien recibe el 200 simulado (el honeypot va antes del schema estricto).
      const sloppy = await w.submit({ ...w.body({ website: "x" }), tenantId: "cualquiera" });
      expect(sloppy.status).toBe(200);
    });

    it("Turnstile: token invalido o ausente -> 200 simulado sin guardar; Cloudflare caido -> 503 con Retry-After y sin guardar", async () => {
      const invalid = await w.submit(w.body({ turnstileToken: FAKE_TURNSTILE_TOKENS.invalid }));
      expect(invalid.status).toBe(200);
      CommercialInquiryResponseSchema.parse(invalid.body);
      const missing = await w.submit({ ...w.body(), turnstileToken: undefined });
      expect(missing.status).toBe(200);
      expect(await rows()).toEqual([]);

      const down = await w.submit(w.body({ turnstileToken: FAKE_TURNSTILE_TOKENS.unavailable }));
      expect(down.status).toBe(503);
      expect(down.headers["retry-after"]).toBeDefined();
      expect((down.body as { code?: string }).code).toBe("SERVICE_UNAVAILABLE");
      w.turnstile.forced = "unavailable";
      expect((await w.submit()).status).toBe(503);
      w.turnstile.forced = null;
      expect(await rows()).toEqual([]);
      expect(await jobs()).toEqual([]);
    });

    it("validacion ESTRICTA (422 con el campo): sin consentimiento, email invalido, mensaje corto, tenantId o campos de mas", async () => {
      const bad: Array<[string, Record<string, unknown>, string]> = [
        ["sin consentimiento", w.body({ consent: false }), "consent"],
        ["consentimiento ausente", { ...w.body(), consent: undefined }, "consent"],
        ["email invalido", w.body({ email: "no-es-un-email" }), "email"],
        ["email ausente", { ...w.body(), email: undefined }, "email"],
        ["mensaje corto", w.body({ message: "hola" }), "message"],
        ["mensaje enorme", w.body({ message: "x".repeat(2001) }), "message"],
        ["nombre vacio", w.body({ name: "  " }), "name"],
        [
          "version de consentimiento invalida",
          w.body({ consentTextVersion: 0 }),
          "consentTextVersion",
        ],
      ];
      for (const [label, body, field] of bad) {
        const res = await w.submit(body);
        expect(res.status, label).toBe(422);
        const errors = (res.body as { errors?: Array<{ field: string }> }).errors ?? [];
        expect(
          errors.map((e) => e.field),
          label,
        ).toContain(field);
      }
      for (const extra of [
        { tenantId: "3f2b8c1e-5d4a-4b6e-9a7c-1d2e3f4a5b6c" },
        { campoInventado: 1 },
      ]) {
        expect((await w.submit(w.body(extra))).status).toBe(422);
      }
      expect(await rows()).toEqual([]);
    });
  });

  describe("limite por IP verificada (5 por hora, como el contrato)", () => {
    let strict: CommercialWorld;
    beforeAll(async () => {
      strict = await startCommercialWorld({ config: { ipPerHour: 5, emailPerHour: 100 } });
    }, 240_000);
    afterAll(async () => {
      await strict?.close();
    });
    beforeEach(async () => {
      await strict.reset();
    });

    it("rate limit por IP verificada: 5 por hora y el sexto es 429 con Retry-After (aunque sean bots); otra IP no se afecta; cuenta antes que el honeypot", async () => {
      for (let i = 0; i < 5; i += 1) {
        expect(
          (await strict.submit(strict.body({ email: `p${String(i)}@example.com` }))).status,
        ).toBe(201);
      }
      const limited = await strict.submit(strict.body({ email: "otro@example.com" }));
      expect(limited.status).toBe(429);
      expect((limited.body as { code?: string }).code).toBe("RATE_LIMITED");
      expect(limited.headers["retry-after"]).toBeDefined();
      // Un bot (honeypot) de la misma IP tambien recibe 429: el limite va primero.
      expect((await strict.submit(strict.body({ website: "x" }))).status).toBe(429);
      expect((await strict.submit(strict.body(), { ip: "198.51.100.20" })).status).toBe(201);
      expect(await strict.q(`SELECT 1 FROM "CommercialInquiry"`)).toHaveLength(6);
      // Pasada la ventana, vuelve a funcionar.
      strict.h.clock.advance(2 * 3_600_000);
      expect((await strict.submit(strict.body({ email: "despues@example.com" }))).status).toBe(201);
    });
  });

  describe("tope GLOBAL del endpoint (por hora y por dia, todas las IP juntas)", () => {
    let capped: CommercialWorld;
    beforeAll(async () => {
      capped = await startCommercialWorld({
        config: { ipPerHour: 100, emailPerHour: 100, globalPerHour: 4, globalPerDay: 6 },
      });
    }, 240_000);
    afterAll(async () => {
      await capped?.close();
    });
    beforeEach(async () => {
      await capped.reset();
    });

    const send = (n: number, extra: Record<string, unknown> = {}) =>
      capped.submit(capped.body({ email: `g${String(n)}@example.com`, ...extra }), {
        ip: `203.0.113.${String(n + 10)}`,
      });

    it("con IP y email distintos en cada envio, el quinto de la hora es 429 con Retry-After; pasada la hora sigue el tope del dia (6) y al dia siguiente se reinicia", async () => {
      for (let n = 1; n <= 4; n += 1)
        expect((await send(n)).status, `envio ${String(n)}`).toBe(201);
      const limited = await send(5);
      expect(limited.status).toBe(429);
      expect((limited.body as { code?: string }).code).toBe("RATE_LIMITED");
      expect(limited.headers["retry-after"]).toBeDefined();
      // El tope va al FINAL de la cadena: un bot (honeypot) sigue recibiendo el 200 simulado y un payload invalido el 422.
      expect((await send(6, { website: "x" })).status).toBe(200);
      expect((await send(6, { message: "x" })).status).toBe(422);
      expect(await capped.q(`SELECT 1 FROM "CommercialInquiry"`)).toHaveLength(4);
      // Otra hora: vuelven a entrar hasta el tope del dia.
      capped.h.clock.advance(2 * 3_600_000);
      expect((await send(7)).status).toBe(201);
      expect((await send(8)).status).toBe(201);
      capped.h.clock.advance(2 * 3_600_000);
      const day = await send(9);
      expect(day.status).toBe(429);
      expect(day.headers["retry-after"]).toBeDefined();
      // Pasado el dia, se reinicia.
      capped.h.clock.advance(26 * 3_600_000);
      expect((await send(10)).status).toBe(201);
    });

    it("honeypot lleno, Turnstile invalido y payload invalido NO consumen el tope global; las consultas validas si", async () => {
      // Mucho mas trafico basura que el tope (4 por hora), cada uno con otra IP y otro email.
      for (let n = 1; n <= 12; n += 1) {
        expect((await send(n, { website: "https://spam.example" })).status, "honeypot").toBe(200);
        expect(
          (await send(n, { turnstileToken: FAKE_TURNSTILE_TOKENS.invalid })).status,
          "turnstile",
        ).toBe(200);
        expect((await send(n, { email: "no-es-un-email" })).status, "payload").toBe(422);
      }
      expect(await capped.q(`SELECT 1 FROM "CommercialInquiry"`)).toHaveLength(0);
      // El tope esta intacto: entran las 4 validas y la quinta es 429 (fail-closed).
      for (let n = 1; n <= 4; n += 1)
        expect((await send(n)).status, `valida ${String(n)}`).toBe(201);
      expect((await send(5)).status).toBe(429);
      expect(await capped.q(`SELECT 1 FROM "CommercialInquiry"`)).toHaveLength(4);
    });

    it("un pedido sin la IP firmada no consume el tope global (se rechaza antes con 401)", async () => {
      for (let n = 0; n < 6; n += 1) {
        expect((await capped.submit(capped.body(), { ip: null })).status).toBe(401);
      }
      expect((await send(1)).status).toBe(201);
    });
  });

  describe("limite por email (config baja)", () => {
    let low: CommercialWorld;
    beforeAll(async () => {
      low = await startCommercialWorld({ config: { emailPerHour: 2, ipPerHour: 50 } });
    }, 240_000);
    afterAll(async () => {
      await low?.close();
    });

    it("el tercer envio con el mismo email (aunque cambie la IP o use +etiqueta) es 429; otro email pasa", async () => {
      expect(
        (await low.submit(low.body({ email: "Mismo@Example.com" }), { ip: "203.0.113.1" })).status,
      ).toBe(201);
      expect(
        (await low.submit(low.body({ email: "mismo+a@example.com" }), { ip: "203.0.113.2" }))
          .status,
      ).toBe(201);
      const third = await low.submit(low.body({ email: "mismo+b@example.com" }), {
        ip: "203.0.113.3",
      });
      expect(third.status).toBe(429);
      expect(
        (await low.submit(low.body({ email: "distinto@example.com" }), { ip: "203.0.113.4" }))
          .status,
      ).toBe(201);
    });
  });

  describe("aviso por outbox y retencion", () => {
    it("el handler de admin_alert envia un email de TEXTO PLANO neutralizado a ADMIN_ALERT_EMAIL, sin PII en logs; el job queda done", async () => {
      const hostile =
        "<script>alert(1)</script> visita https://phishing.example/login ahora mismo!";
      expect((await w.submit(w.body({ name: "Ana <b>Gómez</b>", message: hostile }))).status).toBe(
        201,
      );
      const sender = new FakeEmailSender();
      const logs: unknown[] = [];
      const logger = {
        info: (o: unknown) => logs.push(o),
        warn: (o: unknown) => logs.push(o),
        error: (o: unknown) => logs.push(o),
      };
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
      });
      const runner = createOutboxRunner({
        sequelize: w.h.sequelize,
        registry,
        logger,
        jitter: () => 0,
        config: { backoffBaseMs: 1_000, backoffMaxMs: 60_000, maxAttempts: 3 },
      });
      w.h.clock.advance(1_000);
      expect(await runner.runOnce(w.h.clock)).toMatchObject({ done: 1, failed: 0 });
      expect(sender.sent).toHaveLength(1);
      const mail = sender.sent[0]!;
      expect(mail.to).toEqual(["alertas@smartprop.example.com"]);
      expect(mail.subject).toBe("[SmartProp] Nueva consulta comercial");
      expect(mail.text).toContain("Ana ‹b›Gómez‹/b›");
      expect(mail.text).toContain("lucia@example.com");
      expect(mail.text).not.toContain("<script>");
      expect(mail.text).not.toContain("phishing.example");
      expect(mail.text).toContain("[enlace omitido]");
      expect((await jobs())[0]!.status).toBe("done");
      // Ni un dato personal en los logs del handler y del runner.
      expect(JSON.stringify(logs)).not.toMatch(/Ana|lucia@|script|phishing|Gómez/);
      // Idempotente: una segunda pasada no reenvia.
      expect(await runner.runOnce(w.h.clock)).toMatchObject({ claimed: 0 });
      expect(sender.sent).toHaveLength(1);
    });

    it("retencion de 90 dias (reloj inyectado): anonimiza las de 90 dias o mas y conserva el estado; las recientes y las ya anonimizadas no se tocan; idempotente", async () => {
      const now = w.h.clock.now();
      const ago = (days: number, extraMs = 0) =>
        new Date(now.getTime() - days * DAY_MS - extraMs).toISOString();
      const old = await w.seed({ createdAt: ago(120), readAt: ago(100) });
      const archived = await w.seed({ createdAt: ago(95), archivedAt: ago(10) });
      const boundary = await w.seed({ createdAt: ago(90) });
      const recent = await w.seed({ createdAt: ago(89, -1_000) });
      const done = await w.seed({ createdAt: ago(200), anonymizedAt: ago(100) });
      const before = await w.q<{ id: string; anonymizedAt: Date | null }>(
        `SELECT "id","anonymizedAt" FROM "CommercialInquiry" WHERE "id" = $1`,
        [done],
      );

      const deps = { sequelize: w.h.sequelize };
      expect(await anonymizeCommercialInquiries(deps, w.h.clock)).toEqual({ anonymized: 3 });
      const after = await w.q<Record<string, unknown>>(
        `SELECT "id","name","email","phone","message","readAt","archivedAt","anonymizedAt","consentTextVersion","createdAt" FROM "CommercialInquiry"`,
      );
      const byId = Object.fromEntries(after.map((r) => [r.id as string, r]));
      for (const id of [old, archived, boundary]) {
        expect(byId[id], id).toMatchObject({ name: null, email: null, phone: null, message: null });
        expect(byId[id]!.anonymizedAt).toEqual(now);
        expect(byId[id]!.consentTextVersion).toBe(1);
      }
      expect(byId[old]!.readAt).not.toBeNull();
      expect(byId[archived]!.archivedAt).not.toBeNull();
      expect(byId[recent]).toMatchObject({ anonymizedAt: null });
      expect(byId[recent]!.name).not.toBeNull();
      expect(byId[done]!.anonymizedAt).toEqual(before[0]!.anonymizedAt);
      // Idempotente.
      expect(await anonymizeCommercialInquiries(deps, w.h.clock)).toEqual({ anonymized: 0 });
      // Con el reloj adelantado, la reciente tambien vence.
      w.h.clock.advance(2 * DAY_MS);
      expect(await anonymizeCommercialInquiries(deps, w.h.clock)).toEqual({ anonymized: 1 });
    });
  });

  describe("backoffice del superadmin", () => {
    it("exige sesion de superadmin: sin token 401; un usuario de tenant no entra (401/403)", async () => {
      const id = await w.seed();
      expect((await request(w.app).get(ADMIN)).status).toBe(401);
      expect((await request(w.app).get(`${ADMIN}/${id}`)).status).toBe(401);
      const tenantToken = w.h.jwt.sign({
        sub: w.h.seed.a.ownerId,
        sid: "00000000-0000-4000-8000-000000000001",
        tid: w.h.seed.a.id,
        role: "owner",
      });
      for (const res of [
        await request(w.app).get(ADMIN).set("Authorization", `Bearer ${tenantToken}`),
        await request(w.app).get(`${ADMIN}/${id}`).set("Authorization", `Bearer ${tenantToken}`),
        await request(w.app)
          .post(`${ADMIN}/${id}/read`)
          .set("Authorization", `Bearer ${tenantToken}`)
          .send({}),
      ]) {
        expect([401, 403]).toContain(res.status);
        expect(res.text).not.toContain("Persona de prueba");
      }
    });

    it("lista SIN datos personales, con estado derivado; por defecto `open` (sin archivadas); filtros, rango, orden y paginacion", async () => {
      const now = w.h.clock.now().getTime();
      const at = (days: number) => new Date(now - days * DAY_MS).toISOString();
      const unread = await w.seed({
        createdAt: at(1),
        name: "Nombre Sin Leer",
        email: "sinleer@example.com",
      });
      const read = await w.seed({ createdAt: at(2), readAt: at(1) });
      const archived = await w.seed({ createdAt: at(3), archivedAt: at(1) });
      const anonymized = await w.seed({ createdAt: at(4), anonymizedAt: at(1) });

      const res = await w.admin.get(ADMIN);
      expect(res.status).toBe(200);
      expect(res.headers["cache-control"]).toBe("private, no-store");
      const list = CommercialInquiryListResponseSchema.parse(res.body).data;
      expect(list.items.map((i) => [i.id, i.state])).toEqual([
        [unread, "unread"],
        [read, "read"],
        [anonymized, "unread"],
      ]);
      // Ninguna fila trae nombre, email, telefono ni mensaje.
      expect(res.text).not.toMatch(
        /Nombre Sin Leer|sinleer@|Persona de prueba|Mensaje de prueba|"name"|"email"|"message"|"phone"/,
      );
      const states = async (query: string) =>
        CommercialInquiryListResponseSchema.parse(
          (await w.admin.get(`${ADMIN}?${query}`)).body,
        ).data.items.map((i) => i.id);
      expect(await states("state=archived")).toEqual([archived]);
      expect(await states("state=unread")).toEqual([unread, anonymized]);
      expect(await states("state=read")).toEqual([read]);
      expect(await states("state=all&order=asc")).toEqual([anonymized, archived, read, unread]);
      expect(
        await states(
          `state=all&from=${encodeURIComponent(at(2.5))}&to=${encodeURIComponent(at(1.5))}`,
        ),
      ).toEqual([read]);
      const page = CommercialInquiryListResponseSchema.parse(
        (await w.admin.get(`${ADMIN}?state=all&pageSize=3&page=2`)).body,
      ).data;
      expect(page).toMatchObject({ page: 2, pageSize: 3, total: 4, totalPages: 2 });
      expect(page.items).toHaveLength(1);
      for (const bad of [
        "state=otro",
        "from=ayer",
        `from=${encodeURIComponent(at(0))}&to=${encodeURIComponent(at(5))}`,
        "page=1001",
      ]) {
        expect((await w.admin.get(`${ADMIN}?${bad}`)).status, bad).toBe(422);
      }
    });

    it("detalle CON datos personales; leerlo deja un AuditLog (solo ids) y se puede leer varias veces; id invalido o inexistente -> 404", async () => {
      const id = await w.seed({
        name: "Marta Díaz",
        email: "marta@example.com",
        phone: "+5493410000000",
        message: "Necesito una demo del panel.",
      });
      const res = await w.admin.get(`${ADMIN}/${id}`);
      expect(res.status).toBe(200);
      const detail = CommercialInquiryDetailResponseSchema.parse(res.body).data;
      expect(detail).toMatchObject({
        id,
        state: "unread",
        name: "Marta Díaz",
        email: "marta@example.com",
        phone: "+5493410000000",
        message: "Necesito una demo del panel.",
        lastAction: null,
      });
      // Leer el detalle no cambia el estado.
      expect((await rows())[0]!.readAt).toBeNull();
      await w.admin.get(`${ADMIN}/${id}`);
      const audit = await w.q<{
        action: string;
        entityId: string;
        tenantId: string | null;
        before: unknown;
        after: unknown;
      }>(
        `SELECT "action","entityId","tenantId","before","after" FROM "AuditLog" WHERE "entity" = 'CommercialInquiry'`,
      );
      expect(audit.map((a) => [a.action, a.entityId, a.tenantId])).toEqual([
        ["commercial_inquiry.read", id, null],
        ["commercial_inquiry.read", id, null],
      ]);
      expect(JSON.stringify(audit)).not.toMatch(/Marta|marta@|demo|5493410/);
      expect((await w.admin.get(`${ADMIN}/00000000-0000-4000-8000-0000000000aa`)).status).toBe(404);
      expect((await w.admin.get(`${ADMIN}/no-es-uuid`)).status).toBe(404);
    });

    it("una consulta anonimizada se ve sin datos personales (null) en el detalle", async () => {
      const id = await w.seed({ anonymizedAt: w.h.clock.now().toISOString() });
      const detail = CommercialInquiryDetailResponseSchema.parse(
        (await w.admin.get(`${ADMIN}/${id}`)).body,
      ).data;
      expect([detail.name, detail.email, detail.phone, detail.message]).toEqual([
        null,
        null,
        null,
        null,
      ]);
      expect(detail.anonymizedAt).not.toBeNull();
    });

    it("acciones (checkCommercialInquiryAction): leer, archivar (con nota obligatoria), desarchivar; repetir es 409 INVALID_TRANSITION; el detalle muestra la ultima accion", async () => {
      const id = await w.seed();
      const act = (name: "read" | "archive" | "unarchive", body: object = {}) =>
        w.admin.post(`${ADMIN}/${id}/${name}`, body);
      // Una accion devuelve SOLO el estado (nunca datos personales); el detalle (con PII y auditoria) es GET /:id.
      const result = (res: request.Response) =>
        CommercialInquiryActionResultSchema.parse(res.body.data);
      const last = async () =>
        CommercialInquiryDetailResponseSchema.parse((await w.admin.get(`${ADMIN}/${id}`)).body)
          .data;

      const read = await act("read", { note: "Se la paso a ventas" });
      expect(read.status).toBe(200);
      expect(result(read)).toMatchObject({ id, state: "read", archivedAt: null });
      expect(read.text).not.toMatch(
        /Persona de prueba|persona-|Mensaje de prueba|"name"|"email"|"message"|"phone"/,
      );
      expect(await last()).toMatchObject({
        state: "read",
        lastAction: { action: "mark_read", note: "Se la paso a ventas" },
      });
      expect((await act("read")).status).toBe(409);
      expect(((await act("read")).body as { code?: string }).code).toBe("INVALID_TRANSITION");

      // Archivar exige nota (422) y no cambia nada.
      expect((await act("archive", {})).status).toBe(422);
      expect((await act("archive", { note: "abc" })).status).toBe(422);
      expect((await rows())[0]!.archivedAt).toBeNull();
      w.h.clock.advance(1_000);
      const archived = await act("archive", { note: "Era spam evidente" });
      expect(archived.status).toBe(200);
      expect(result(archived).state).toBe("archived");
      expect(archived.text).not.toMatch(/"name"|"email"|"message"|"phone"/);
      expect(await last()).toMatchObject({
        state: "archived",
        lastAction: { action: "archive", note: "Era spam evidente" },
      });
      expect((await act("archive", { note: "Otra vez archivada" })).status).toBe(409);
      expect((await act("read")).status).toBe(409);

      const back = await act("unarchive", {});
      expect(result(back)).toMatchObject({ state: "read", archivedAt: null });
      expect(await last()).toMatchObject({
        state: "read",
        archivedAt: null,
        lastAction: { action: "unarchive", note: null },
      });
      expect((await act("unarchive")).status).toBe(409);

      const audit = await w.q<{ action: string; tenantId: string | null }>(
        `SELECT "action","tenantId" FROM "AuditLog" WHERE "entity" = 'CommercialInquiry' AND "action" <> 'commercial_inquiry.read' ORDER BY "createdAt","id"`,
      );
      expect(audit.map((a) => a.action)).toEqual([
        "commercial_inquiry.mark_read",
        "commercial_inquiry.archive",
        "commercial_inquiry.unarchive",
      ]);
      expect(audit.every((a) => a.tenantId === null)).toBe(true);
    });

    it("archivar desde `sin leer` tambien la marca como leida; los cuerpos son estrictos (campo de mas -> 422); inexistente -> 404", async () => {
      const id = await w.seed();
      const res = await w.admin.post(`${ADMIN}/${id}/archive`, {
        note: "Archivada directo sin leer",
      });
      const detail = CommercialInquiryActionResultSchema.parse(res.body.data);
      expect(detail.readAt).not.toBeNull();
      expect(detail.archivedAt).not.toBeNull();
      expect(
        (await w.admin.post(`${ADMIN}/${id}/unarchive`, { note: "x".repeat(501) })).status,
      ).toBe(422);
      expect((await w.admin.post(`${ADMIN}/${id}/unarchive`, { otro: 1 })).status).toBe(422);
      expect(
        (await w.admin.post(`${ADMIN}/00000000-0000-4000-8000-0000000000aa/read`, {})).status,
      ).toBe(404);
    });
  });

  it("el secreto de servidor de las pruebas cumple el minimo de 32 caracteres (el resolver lo exige)", () => {
    expect(COMMERCIAL_SERVER_SECRET.length).toBeGreaterThanOrEqual(32);
    expect(COMMERCIAL_PATH).toBe("/api/v1/public/commercial-inquiries");
  });
});
