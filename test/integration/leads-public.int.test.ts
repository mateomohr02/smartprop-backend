import {
  ApiErrorResponseSchema,
  LeadListDtoSchema,
  PublicLeadResponseSchema,
  apiSuccessSchema,
  contactFormStateFromOutcome,
} from "@smartprop/shared";
import type request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FAKE_TURNSTILE_TOKENS } from "../../src/integrations/turnstile/index.js";
import { startLeadsWorld, type LeadsWorld } from "../../test-utils/leads-world.js";

type Tenant = "a" | "b";

/**
 * `POST /public/leads` (M5-02, L03, FUN-01..04, SEC-02). Postgres real con RLS (rol `app`), dos tenants (A y B) y
 * Turnstile FALSO (nunca se llama a Cloudflare). Cada rama del diagrama L03 tiene su prueba: bot (honeypot,
 * Turnstile invalido, Cloudflare caido), validacion, contacto nuevo y existente, lead abierto o no, asignacion,
 * consentimiento, outbox en la misma transaccion y atomicidad. Los limites de velocidad estan en
 * `leads-public-limits.int.test.ts`.
 */
describe("POST /public/leads (L03)", () => {
  let world: LeadsWorld;
  beforeAll(async () => {
    world = await startLeadsWorld();
  }, 240_000);
  beforeEach(async () => {
    await world.reset();
  });
  afterAll(async () => {
    await world?.close();
  });

  const { q } = {
    q: <T = Record<string, unknown>>(sql: string, params?: unknown[]) => world.q<T>(sql, params),
  };
  const count = async (table: string, tenant: Tenant): Promise<number> =>
    Number(
      (
        await q<{ n: string }>(`SELECT count(*)::text AS n FROM "${table}" WHERE "tenantId" = $1`, [
          world.tenantId[tenant],
        ])
      )[0]!.n,
    );
  const counts = async (tenant: Tenant) => ({
    contact: await count("Contact", tenant),
    lead: await count("Lead", tenant),
    activity: await count("LeadActivity", tenant),
    consent: await count("Consent", tenant),
    outbox: await count("OutboxJob", tenant),
  });
  const NOTHING = { contact: 0, lead: 0, activity: 0, consent: 0, outbox: 0 };
  const jobs = (tenant: Tenant) =>
    q<{
      type: string;
      status: string;
      payload: Record<string, string>;
      idempotencyKey: string;
      nextRunAt: Date;
      tenantId: string;
    }>(
      `SELECT "type","status","payload","idempotencyKey","nextRunAt","tenantId" FROM "OutboxJob"
       WHERE "tenantId" = $1 ORDER BY "createdAt","idempotencyKey"`,
      [world.tenantId[tenant]],
    );
  const templates = async (tenant: Tenant, template: string): Promise<number> =>
    (await jobs(tenant)).filter((job) => job.payload.template === template).length;
  const leadsOf = (tenant: Tenant) =>
    q<{
      id: string;
      contactId: string;
      listingId: string | null;
      assignedUserId: string | null;
      status: string;
      source: string;
      channel: string | null;
      platform: string | null;
      campaign: string | null;
      locale: string | null;
      landingPageType: string | null;
      visitorDayHash: string | null;
      seenAt: Date | null;
      firstResponseAt: Date | null;
    }>(`SELECT * FROM "Lead" WHERE "tenantId" = $1 ORDER BY "createdAt","id"`, [
      world.tenantId[tenant],
    ]);
  const contactsOf = (tenant: Tenant) =>
    q<{
      id: string;
      name: string;
      emailNorm: string | null;
      phoneE164: string | null;
    }>(`SELECT * FROM "Contact" WHERE "tenantId" = $1 ORDER BY "createdAt","id"`, [
      world.tenantId[tenant],
    ]);
  const fail = (res: request.Response) => ApiErrorResponseSchema.parse(res.body);
  const fieldsOf = (res: request.Response): string[] =>
    ((res.body as { errors?: { field: string }[] }).errors ?? []).map((e) => e.field);
  const SUCCESS_BODY = {
    status: "success",
    data: { received: true },
    message: "Consulta recibida.",
  };

  describe("consulta valida (FUN-01)", () => {
    it("guarda contacto, lead, actividad, consentimiento y los dos emails en UNA transaccion; responde 201 con el contrato", async () => {
      const res = await world.submit("a", {
        listingId: world.listingId.a,
        phone: "0343 15 412 3456",
        message: "Hola, me interesa la casa. ¿Se puede visitar el sábado?",
      });
      expect(res.status).toBe(201);
      expect(PublicLeadResponseSchema.parse(res.body).data).toEqual({ received: true });
      expect(res.body).toEqual(SUCCESS_BODY);
      expect(res.headers["cache-control"]).toBe("private, no-store");

      expect(await counts("a")).toEqual({
        contact: 1,
        lead: 1,
        activity: 1,
        consent: 1,
        outbox: 2,
      });
      const [contact] = await contactsOf("a");
      expect(contact).toMatchObject({
        name: "Juana Pérez",
        emailNorm: "juana.perez@example.com",
        phoneE164: "+5493434123456",
      });
      const [lead] = await leadsOf("a");
      expect(lead).toMatchObject({
        contactId: contact!.id,
        listingId: world.listingId.a,
        // Asignado al agente de la publicacion (D6).
        assignedUserId: world.h.seed.a.agentId,
        status: "new",
        source: "form",
        locale: "es",
        seenAt: null,
        firstResponseAt: null,
      });
      // Atribucion minima del contrato: sin senales es trafico directo; la pagina de entrada y el hash diario son de M6.
      expect(lead).toMatchObject({
        channel: "direct",
        platform: null,
        campaign: null,
        landingPageType: null,
        visitorDayHash: null,
      });
      const [activity] = await q<{
        type: string;
        body: string;
        data: unknown;
        userId: string | null;
      }>(`SELECT "type","body","data","userId" FROM "LeadActivity" WHERE "leadId" = $1`, [
        lead!.id,
      ]);
      expect(activity).toEqual({
        type: "inquiry",
        body: "Hola, me interesa la casa. ¿Se puede visitar el sábado?",
        data: { source: "form" },
        userId: null,
      });
      const [consent] = await q<{ textVersion: number; acceptedAt: Date }>(
        `SELECT "textVersion","acceptedAt" FROM "Consent" WHERE "contactId" = $1`,
        [contact!.id],
      );
      expect(consent!.textVersion).toBe(1);
      expect(consent!.acceptedAt.toISOString()).toBe(world.h.clock.now().toISOString());
    });

    it("el outbox lleva SOLO ids y etiquetas: tipo email, tenant del contexto, clave idempotente, listo para correr ya (< 1 minuto)", async () => {
      await world.submit("a", {
        listingId: world.listingId.a,
        message: "Mensaje secreto del visitante",
      });
      const [lead] = await leadsOf("a");
      const [activity] = await q<{ id: string }>(
        `SELECT "id" FROM "LeadActivity" WHERE "leadId" = $1`,
        [lead!.id],
      );
      const list = await jobs("a");
      expect(list).toHaveLength(2);
      const byTemplate = Object.fromEntries(list.map((job) => [job.payload.template, job]));
      for (const [template, suffix] of [
        ["lead_new", "notify-tenant"],
        ["lead_visitor_confirmation", "confirm-visitor"],
      ] as const) {
        const job = byTemplate[template]!;
        expect(job.type).toBe("email");
        expect(job.status).toBe("pending");
        expect(job.tenantId).toBe(world.tenantId.a);
        expect(job.payload).toEqual({ template, leadId: lead!.id, activityId: activity!.id });
        expect(job.idempotencyKey).toBe(
          `${world.tenantId.a}:lead:${lead!.id}:inquiry:${activity!.id}:${suffix}`,
        );
        // Objetivo de FUN-01 (L03): el aviso sale en menos de un minuto; el job esta vencido desde el commit.
        expect(job.nextRunAt.getTime()).toBeLessThanOrEqual(world.h.clock.now().getTime());
      }
      // Sin datos personales en ningun lado del outbox.
      const text = JSON.stringify(list);
      for (const pii of ["juana", "perez", "Pérez", "example.com", "secreto", "+54"]) {
        expect(text).not.toContain(pii);
      }
      expect(Object.keys(list[0]!.payload).sort()).toEqual(["activityId", "leadId", "template"]);
    });

    it("aparece en el panel del tenant A y no en el del B (FUN-01, aislamiento visible)", async () => {
      await world.submit("a", { listingId: world.listingId.a });
      const mine = await world.get("ownerA", "/api/v1/leads");
      expect(mine.status).toBe(200);
      const page = apiSuccessSchema(LeadListDtoSchema).parse(mine.body).data;
      expect(page.items).toHaveLength(1);
      expect(page.items[0]).toMatchObject({
        contact: { name: "Juana Pérez" },
        status: "new",
        source: "form",
        listing: { id: world.listingId.a },
        assignedUser: { id: world.h.seed.a.agentId },
        seenAt: null,
      });
      const theirs = await world.get("ownerB", "/api/v1/leads");
      expect(apiSuccessSchema(LeadListDtoSchema).parse(theirs.body).data.total).toBe(0);
      expect(JSON.stringify(theirs.body)).not.toContain("Juana");
    });

    it("sin publicacion (consulta general): lead sin publicacion y sin agente", async () => {
      expect((await world.submit("a")).status).toBe(201);
      const [lead] = await leadsOf("a");
      expect(lead).toMatchObject({ listingId: null, assignedUserId: null });
    });

    it("los campos que no declara el contrato (tenantId del body, contactId, status, id...) se ignoran: el tenant sale de la firma", async () => {
      const res = await world.submit("a", {
        tenantId: world.tenantId.b,
        contactId: "00000000-0000-4000-8000-000000000000",
        status: "won",
        id: "00000000-0000-4000-8000-000000000001",
        assignedUserId: world.h.seed.a.ownerId,
      });
      expect(res.status).toBe(201);
      expect(await counts("b")).toEqual(NOTHING);
      const [lead] = await leadsOf("a");
      expect(lead).toMatchObject({ status: "new", assignedUserId: null });
      expect(lead!.id).not.toBe("00000000-0000-4000-8000-000000000001");
    });

    it("la atribucion se clasifica con las senales del formulario (canal, plataforma, campania en minusculas)", async () => {
      await world.submit("a", {
        attribution: { utm: { source: "instagram", medium: "social", campaign: "Primavera" } },
      });
      expect((await leadsOf("a"))[0]).toMatchObject({
        channel: "organic_social",
        platform: "instagram",
        campaign: "primavera",
      });
    });

    it("clickId gclid -> paid_search/google; referrer de un buscador -> organic_search; el propio dominio del tenant no es un origen", async () => {
      await world.submit("a", { email: "a1@example.com", attribution: { clickId: "gclid" } });
      await world.submit("a", {
        email: "a2@example.com",
        attribution: { referrerHost: "google.com" },
      });
      await world.submit("a", {
        email: "a3@example.com",
        attribution: { referrerHost: world.h.seed.a.domain },
      });
      const byEmail = Object.fromEntries(
        (
          await q<{ email: string; channel: string; platform: string | null }>(
            `SELECT c."emailNorm" AS email, l."channel", l."platform" FROM "Lead" l
             JOIN "Contact" c ON c."id" = l."contactId" WHERE l."tenantId" = $1`,
            [world.tenantId.a],
          )
        ).map((row) => [row.email, row]),
      );
      expect(byEmail["a1@example.com"]).toMatchObject({
        channel: "paid_search",
        platform: "google",
      });
      expect(byEmail["a2@example.com"]).toMatchObject({
        channel: "organic_search",
        platform: "google",
      });
      expect(byEmail["a3@example.com"]).toMatchObject({ channel: "direct", platform: null });
    });

    it("el idioma del visitante se guarda en el lead", async () => {
      await world.submit("a", { locale: "pt" });
      expect((await leadsOf("a"))[0]!.locale).toBe("pt");
    });
  });

  describe("deduplicacion y leads abiertos (FUN-03, FUN-04)", () => {
    it("FUN-03: la misma persona (mismo email) consulta dos veces por la misma publicacion -> un contacto, un lead, dos actividades", async () => {
      const first = await world.submit("a", {
        listingId: world.listingId.a,
        message: "Primera consulta",
      });
      const second = await world.submit("a", {
        listingId: world.listingId.a,
        message: "Segunda consulta",
      });
      expect([first.status, second.status]).toEqual([201, 201]);
      expect(await counts("a")).toMatchObject({ contact: 1, lead: 1, activity: 2, consent: 2 });
      // Aviso a la inmobiliaria en CADA consulta; confirmacion al visitante solo en el primer contacto del lead.
      expect(await templates("a", "lead_new")).toBe(2);
      expect(await templates("a", "lead_visitor_confirmation")).toBe(1);
      const activities = await q<{ body: string }>(
        `SELECT "body" FROM "LeadActivity" WHERE "tenantId" = $1 ORDER BY "createdAt","body"`,
        [world.tenantId.a],
      );
      expect(activities.map((a) => a.body).sort()).toEqual([
        "Primera consulta",
        "Segunda consulta",
      ]);
    });

    it("un reenvio IDENTICO tambien suma actividad nueva y responde 201 (no se descarta)", async () => {
      const body = { listingId: world.listingId.a, message: "Exactamente lo mismo" };
      expect((await world.submit("a", body)).status).toBe(201);
      world.h.clock.advance(1000);
      expect((await world.submit("a", body)).status).toBe(201);
      expect(await counts("a")).toMatchObject({ contact: 1, lead: 1, activity: 2 });
      const keys = (await jobs("a")).map((job) => job.idempotencyKey);
      expect(new Set(keys).size).toBe(keys.length);
    });

    it("una segunda consulta mueve el updatedAt del lead abierto y no toca su estado", async () => {
      await world.submit("a", { listingId: world.listingId.a });
      const [before] = await q<{ updatedAt: Date; status: string }>(
        `SELECT "updatedAt","status" FROM "Lead" WHERE "tenantId" = $1`,
        [world.tenantId.a],
      );
      world.h.clock.advance(60_000);
      await world.submit("a", { listingId: world.listingId.a });
      const [after] = await q<{ updatedAt: Date; status: string }>(
        `SELECT "updatedAt","status" FROM "Lead" WHERE "tenantId" = $1`,
        [world.tenantId.a],
      );
      expect(after!.updatedAt.getTime()).toBeGreaterThan(before!.updatedAt.getTime());
      expect(after!.status).toBe(before!.status);
    });

    it("el telefono dedupica: 0343 15 412 3456 y +54 9 343 412 3456 son la misma persona; sin email no hay confirmacion", async () => {
      await world.submit("a", { email: undefined, phone: "0343 15 412 3456" });
      await world.submit("a", {
        email: undefined,
        phone: "+54 9 343 412 3456",
        name: "Otro nombre",
      });
      expect(await counts("a")).toMatchObject({ contact: 1, lead: 1, activity: 2 });
      expect((await contactsOf("a"))[0]).toMatchObject({
        name: "Juana Pérez",
        emailNorm: null,
        phoneE164: "+5493434123456",
      });
      expect(await templates("a", "lead_new")).toBe(2);
      expect(await templates("a", "lead_visitor_confirmation")).toBe(0);
    });

    it("el email tiene prioridad sobre el telefono: si cada dato es de un contacto distinto, se usa el del email y no se modifica ninguno", async () => {
      const [byEmail, byPhone] = await Promise.all([
        q<{ id: string }>(
          `INSERT INTO "Contact" ("tenantId","name","emailNorm") VALUES ($1,'Por email','juana.perez@example.com') RETURNING "id"`,
          [world.tenantId.a],
        ),
        q<{ id: string }>(
          `INSERT INTO "Contact" ("tenantId","name","phoneE164") VALUES ($1,'Por telefono','+5493434123456') RETURNING "id"`,
          [world.tenantId.a],
        ),
      ]);
      expect((await world.submit("a", { phone: "0343 15 412 3456" })).status).toBe(201);
      expect(await count("Contact", "a")).toBe(2);
      expect((await leadsOf("a"))[0]!.contactId).toBe(byEmail[0]!.id);
      const contacts = await contactsOf("a");
      expect(contacts.find((c) => c.id === byEmail[0]!.id)!.phoneE164).toBeNull();
      expect(contacts.find((c) => c.id === byPhone[0]!.id)!.emailNorm).toBeNull();
    });

    it("un contacto existente (por telefono) no se completa con el email de la nueva consulta", async () => {
      await world.submit("a", { email: undefined, phone: "0343 15 412 3456" });
      await world.submit("a", { email: "nuevo@example.com", phone: "0343 15 412 3456" });
      const [contact] = await contactsOf("a");
      expect(contact!.emailNorm).toBeNull();
      expect(await count("Contact", "a")).toBe(1);
    });

    it("otra publicacion -> lead nuevo del mismo contacto (y otra confirmacion)", async () => {
      const other = await world.publishedListing("a");
      await world.submit("a", { listingId: world.listingId.a });
      await world.submit("a", { listingId: other });
      expect(await counts("a")).toMatchObject({ contact: 1, lead: 2, activity: 2 });
      expect(await templates("a", "lead_visitor_confirmation")).toBe(2);
    });

    it("la consulta general y la de una publicacion son leads distintos", async () => {
      await world.submit("a");
      await world.submit("a", { listingId: world.listingId.a });
      await world.submit("a");
      expect(await counts("a")).toMatchObject({ contact: 1, lead: 2, activity: 3 });
    });

    it.each([
      ["won", null],
      ["lost", "price"],
    ])(
      "si el lead anterior esta %s, la consulta abre un lead NUEVO",
      async (status, lostReason) => {
        await world.submit("a", { listingId: world.listingId.a });
        await q(
          `UPDATE "Lead" SET "status" = $2, "lostReason" = $3, "firstResponseAt" = now() WHERE "tenantId" = $1`,
          [world.tenantId.a, status, lostReason],
        );
        await world.submit("a", { listingId: world.listingId.a });
        const leads = await leadsOf("a");
        expect(leads.map((l) => l.status).sort()).toEqual([status, "new"].sort());
        expect(await count("Contact", "a")).toBe(1);
      },
    );

    it.each(["contacted", "visit_scheduled", "visited", "negotiating"])(
      "si el lead esta abierto en %s, la consulta se suma a ese lead (no abre otro)",
      async (status) => {
        await world.submit("a", { listingId: world.listingId.a });
        await q(
          `UPDATE "Lead" SET "status" = $2, "firstResponseAt" = now() WHERE "tenantId" = $1`,
          [world.tenantId.a, status],
        );
        await world.submit("a", { listingId: world.listingId.a });
        expect(await counts("a")).toMatchObject({ lead: 1, activity: 2 });
        expect((await leadsOf("a"))[0]!.status).toBe(status);
      },
    );

    it("FUN-04: el mismo email en dos tenants son dos contactos independientes, cada uno con su lead y su outbox", async () => {
      expect((await world.submit("a", { listingId: world.listingId.a })).status).toBe(201);
      expect((await world.submit("b", { listingId: world.listingId.b })).status).toBe(201);
      expect(await counts("a")).toEqual({
        contact: 1,
        lead: 1,
        activity: 1,
        consent: 1,
        outbox: 2,
      });
      expect(await counts("b")).toEqual({
        contact: 1,
        lead: 1,
        activity: 1,
        consent: 1,
        outbox: 2,
      });
      const [a] = await contactsOf("a");
      const [b] = await contactsOf("b");
      expect(a!.id).not.toBe(b!.id);
      expect(a!.emailNorm).toBe(b!.emailNorm);
      expect((await leadsOf("a"))[0]!.contactId).toBe(a!.id);
      expect((await leadsOf("b"))[0]!.contactId).toBe(b!.id);
      expect((await jobs("a")).every((job) => job.tenantId === world.tenantId.a)).toBe(true);
    });

    it("consultas SIMULTANEAS de la misma persona nueva: un contacto, un lead, una actividad por consulta, una sola confirmacion", async () => {
      const results = await Promise.all(
        Array.from({ length: 5 }, () => world.submit("a", { listingId: world.listingId.a })),
      );
      expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201, 201]);
      expect(await counts("a")).toMatchObject({ contact: 1, lead: 1, activity: 5, consent: 5 });
      expect(await templates("a", "lead_new")).toBe(5);
      expect(await templates("a", "lead_visitor_confirmation")).toBe(1);
    });
  });

  describe("asignacion (D6)", () => {
    it("el agente de la publicacion; si esta inactivo o la publicacion no tiene agente, queda sin asignar", async () => {
      await world.submit("a", { email: "uno@example.com", listingId: world.listingId.a });
      await q(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [world.h.seed.a.agentId]);
      await world.submit("a", { email: "dos@example.com", listingId: world.listingId.a });
      const noAgent = await world.publishedListing("a");
      await world.submit("a", { email: "tres@example.com", listingId: noAgent });
      const rows = await q<{ email: string; assigned: string | null }>(
        `SELECT c."emailNorm" AS email, l."assignedUserId" AS assigned FROM "Lead" l
         JOIN "Contact" c ON c."id" = l."contactId" WHERE l."tenantId" = $1`,
        [world.tenantId.a],
      );
      const by = Object.fromEntries(rows.map((r) => [r.email, r.assigned]));
      expect(by["uno@example.com"]).toBe(world.h.seed.a.agentId);
      expect(by["dos@example.com"]).toBeNull();
      expect(by["tres@example.com"]).toBeNull();
    });
  });

  describe("validacion (422, nunca 200 simulado)", () => {
    it("sin email ni telefono: 422 con el error en `email` y nada se guarda", async () => {
      const res = await world.submit("a", { email: undefined });
      expect(res.status).toBe(422);
      expect(fail(res)).toMatchObject({ status: "fail", code: "VALIDATION_ERROR" });
      expect(fieldsOf(res)).toContain("email");
      expect(await counts("a")).toEqual(NOTHING);
    });

    it("sin consentimiento: 422 con el mensaje del prototipo; consent=false o texto tambien", async () => {
      for (const consent of [false, undefined, "true", 1]) {
        const res = await world.submit("a", { consent });
        expect(res.status, String(consent)).toBe(422);
        expect(fieldsOf(res)).toContain("consent");
      }
      expect(await counts("a")).toEqual(NOTHING);
    });

    it.each([
      [{ name: "" }, "name"],
      [{ name: undefined }, "name"],
      [{ email: "no-es-un-email" }, "email"],
      [{ phone: "abc" }, "phone"],
      [{ locale: "fr" }, "locale"],
      [{ consentTextVersion: 0 }, "consentTextVersion"],
      [{ listingId: "no-uuid" }, "listingId"],
    ])("campo invalido %j: 422 en `%s`", async (fields, field) => {
      const res = await world.submit("a", fields);
      expect(res.status).toBe(422);
      expect(fieldsOf(res)).toContain(field);
      expect(await counts("a")).toEqual(NOTHING);
    });

    it("un mensaje de mas de 5.000 caracteres es 422 en `message`", async () => {
      const res = await world.submit("a", { message: "x".repeat(5001) });
      expect(res.status).toBe(422);
      expect(fieldsOf(res)).toContain("message");
      expect((await world.submit("a", { message: "x".repeat(5000) })).status).toBe(201);
    });

    it("un telefono que tiene la forma pero no puede serlo (libphonenumber) es 422 en `phone`", async () => {
      const res = await world.submit("a", { phone: "12345678" });
      expect(res.status).toBe(422);
      expect(fieldsOf(res)).toContain("phone");
      expect(await counts("a")).toEqual(NOTHING);
    });

    it("publicacion inexistente, de otro tenant o en borrador: 422 identicos (sin oraculo de existencia)", async () => {
      const draft = await world.draftListing("a");
      const replies = await Promise.all(
        ["00000000-0000-4000-8000-00000000dead", world.listingId.b, draft].map((listingId) =>
          world.submit("a", { listingId }),
        ),
      );
      for (const res of replies) {
        expect(res.status).toBe(422);
        expect(res.body).toEqual(replies[0]!.body);
        expect(fieldsOf(res)).toEqual(["listingId"]);
      }
      expect(await counts("a")).toEqual(NOTHING);
      expect(await counts("b")).toEqual(NOTHING);
    });

    it("una publicacion pausada o cerrada SI se acepta (el visitante pudo cargarla un segundo antes)", async () => {
      await q(`UPDATE "Listing" SET "status" = 'paused' WHERE "id" = $1`, [world.listingId.a]);
      expect((await world.submit("a", { listingId: world.listingId.a })).status).toBe(201);
    });
  });

  describe("bots y Turnstile (D15 punto 4, decision del 2026-11-14)", () => {
    it("honeypot completo: 200 simulado con el MISMO cuerpo que el exito, no guarda nada y no llama a Turnstile", async () => {
      const res = await world.submit("a", { website: "http://spam.example" });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(SUCCESS_BODY);
      expect(await counts("a")).toEqual(NOTHING);
      expect(world.turnstile.calls).toEqual([]);
    });

    it("honeypot gana a la validacion: aunque el cuerpo sea invalido responde 200 (nunca 422), y tampoco guarda", async () => {
      const res = await world.submit("a", {
        website: "x",
        name: "",
        email: "roto",
        consent: false,
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(SUCCESS_BODY);
      expect(await counts("a")).toEqual(NOTHING);
    });

    it("token de Turnstile invalido: 200 simulado y no guarda nada", async () => {
      const res = await world.submit("a", { turnstileToken: FAKE_TURNSTILE_TOKENS.invalid });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(SUCCESS_BODY);
      expect(await counts("a")).toEqual(NOTHING);
      expect(world.turnstile.calls).toEqual([FAKE_TURNSTILE_TOKENS.invalid]);
    });

    it("sin token de Turnstile: 200 simulado (no 422) y sin llamar a Cloudflare", async () => {
      const res = await world.submit("a", { turnstileToken: undefined });
      expect(res.status).toBe(200);
      expect(res.body).toEqual(SUCCESS_BODY);
      expect(await counts("a")).toEqual(NOTHING);
      expect(world.turnstile.calls).toEqual([]);
    });

    it("Turnstile se verifica ANTES de validar: un token invalido con un cuerpo invalido sigue siendo 200 simulado", async () => {
      const res = await world.submit("a", {
        turnstileToken: FAKE_TURNSTILE_TOKENS.invalid,
        email: undefined,
      });
      expect(res.status).toBe(200);
    });

    it("Cloudflare caido: 503 SERVICE_UNAVAILABLE con Retry-After; el sitio lo traduce al fallback de WhatsApp; no guarda nada", async () => {
      const res = await world.submit("a", { turnstileToken: FAKE_TURNSTILE_TOKENS.unavailable });
      expect(res.status).toBe(503);
      expect(res.body).toEqual({
        status: "error",
        message: "Servicio no disponible",
        code: "SERVICE_UNAVAILABLE",
      });
      expect(Number(res.headers["retry-after"])).toBeGreaterThan(0);
      expect(await counts("a")).toEqual(NOTHING);
      expect(contactFormStateFromOutcome({ kind: "response", httpStatus: res.status })).toEqual({
        status: "error",
        reason: "unavailable",
      });
      // Con Cloudflare de vuelta, el mismo visitante envia sin problema.
      world.turnstile.forced = null;
      expect((await world.submit("a")).status).toBe(201);
    });

    it("el sitio interpreta 200 y 201 igual (el bot y el humano ven el mismo exito) y 422 como validacion", async () => {
      const ok = await world.submit("a");
      const simulated = await world.submit("a", { website: "x" });
      for (const res of [ok, simulated]) {
        expect(contactFormStateFromOutcome({ kind: "response", httpStatus: res.status })).toEqual({
          status: "success",
        });
      }
      const invalid = await world.submit("a", { email: undefined });
      expect(
        contactFormStateFromOutcome({ kind: "response", httpStatus: invalid.status }).status,
      ).toBe("error");
    });
  });

  describe("version del texto de privacidad (consentimiento, D6)", () => {
    it("debe ser la vigente del sitio publicado (la sembrada es 1): otra version es 422 y no se guarda nada", async () => {
      for (const consentTextVersion of [2, 9999]) {
        const res = await world.submit("a", { consentTextVersion });
        expect(res.status, String(consentTextVersion)).toBe(422);
        expect(fieldsOf(res)).toEqual(["consentTextVersion"]);
      }
      expect(await counts("a")).toEqual(NOTHING);
    });

    it("al publicar una version nueva del texto, la anterior se rechaza y la nueva se acepta", async () => {
      await q(
        `UPDATE "TenantSite" SET "publishedConfig" = jsonb_set("publishedConfig", '{legal,privacy,version}', '4') WHERE "tenantId" = $1`,
        [world.tenantId.a],
      );
      expect((await world.submit("a", { consentTextVersion: 1 })).status).toBe(422);
      expect((await world.submit("a", { consentTextVersion: 4 })).status).toBe(201);
      const [consent] = await q<{ textVersion: number }>(`SELECT "textVersion" FROM "Consent"`);
      expect(consent!.textVersion).toBe(4);
    });
  });

  describe("firma, tenant y estado del sitio (SEC-02, L01)", () => {
    it("sin firma, con clave inventada o firmada por el tenant B declarando A: 401 y nada se guarda", async () => {
      const variants = [
        await world.submit("a", {}, { signWith: "none" }),
        await world.submit("a", {}, { signWith: "b" }),
        await world.submit("a", {}, { declare: world.tenantId.b }),
        await world.submit("b", {}, { declare: world.tenantId.a }),
      ];
      for (const res of variants) {
        expect(res.status).toBe(401);
        expect(res.body).toEqual(variants[0]!.body);
      }
      expect(await counts("a")).toEqual(NOTHING);
      expect(await counts("b")).toEqual(NOTHING);
    });

    it("firma vencida: 401", async () => {
      const old = Math.floor(world.h.clock.now().getTime() / 1000) - 3600;
      expect((await world.submit("a", {}, { timestamp: old })).status).toBe(401);
    });

    it("firmado por A con la IP del visitante: 201; la IP no se guarda en ninguna tabla", async () => {
      const res = await world.submit("a", {}, { clientIp: "203.0.113.77" });
      expect(res.status).toBe(201);
      const dump = await q<{ t: string }>(
        `SELECT (to_jsonb(c)::text || to_jsonb(l)::text || to_jsonb(a)::text) AS t
         FROM "Contact" c, "Lead" l, "LeadActivity" a WHERE c."tenantId" = $1`,
        [world.tenantId.a],
      );
      expect(dump[0]!.t).not.toContain("203.0.113.77");
      expect(JSON.stringify(await jobs("a"))).not.toContain("203.0.113.77");
    });

    it.each(["site_suspended", "canceled", "purged"])(
      "tenant en estado %s: 503 con Retry-After (el sitio muestra el fallback) y nada se guarda",
      async (status) => {
        await world.setTenantStatus("a", status);
        const res = await world.submit("a");
        expect(res.status).toBe(503);
        expect(res.body.code).toBe("SERVICE_UNAVAILABLE");
        expect(res.headers["retry-after"]).toBeDefined();
        expect(world.turnstile.calls).toEqual([]);
        expect(await counts("a")).toEqual(NOTHING);
      },
    );

    it("el sitio de un tenant suspendido no afecta al otro", async () => {
      await world.setTenantStatus("a", "site_suspended");
      expect((await world.submit("b")).status).toBe(201);
    });
  });

  describe("atomicidad (L03: si falla el COMMIT no se envia ningun email)", () => {
    it("si el outbox falla, la consulta responde 500 sin detalles y NO queda ni contacto, ni lead, ni actividad, ni consentimiento", async () => {
      await q(`
        CREATE FUNCTION test_fail_outbox() RETURNS trigger LANGUAGE plpgsql
          AS $$ BEGIN RAISE EXCEPTION 'falla simulada del outbox'; END $$;
        CREATE TRIGGER test_fail_outbox BEFORE INSERT ON "OutboxJob"
          FOR EACH ROW EXECUTE FUNCTION test_fail_outbox();
      `);
      try {
        const res = await world.submit("a", {
          listingId: world.listingId.a,
          message: "Mensaje privado",
        });
        expect(res.status).toBe(500);
        expect(res.text).not.toContain("falla simulada");
        expect(res.text).not.toContain("juana");
        expect(res.text).not.toContain("privado");
        expect(await counts("a")).toEqual(NOTHING);
      } finally {
        await q(`DROP TRIGGER test_fail_outbox ON "OutboxJob"; DROP FUNCTION test_fail_outbox();`);
      }
      // Recuperado: la misma consulta ahora funciona y queda todo junto.
      expect((await world.submit("a", { listingId: world.listingId.a })).status).toBe(201);
      expect(await counts("a")).toMatchObject({ contact: 1, lead: 1, outbox: 2 });
    });

    it("una validacion que falla ya con el contacto resuelto (publicacion de otro tenant) no deja el contacto huerfano", async () => {
      const res = await world.submit("a", { listingId: world.listingId.b });
      expect(res.status).toBe(422);
      expect(await counts("a")).toEqual(NOTHING);
    });
  });
});
