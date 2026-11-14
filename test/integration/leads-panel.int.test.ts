import {
  ApiErrorResponseSchema,
  LEAD_STATUSES,
  LEAD_TRANSITION_TARGETS,
  LeadActivityDtoSchema,
  LeadDetailDtoSchema,
  LeadListDtoSchema,
  VisitDtoSchema,
  VisitListDtoSchema,
  apiSuccessSchema,
  type LeadStatus,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startLeadsWorld, type LeadsWorld } from "../../test-utils/leads-world.js";

type Tenant = "a" | "b";

const ListEnvelope = apiSuccessSchema(LeadListDtoSchema);
const DetailEnvelope = apiSuccessSchema(LeadDetailDtoSchema);
const ActivityEnvelope = apiSuccessSchema(LeadActivityDtoSchema);
const VisitEnvelope = apiSuccessSchema(VisitDtoSchema);
const VisitListEnvelope = apiSuccessSchema(VisitListDtoSchema);
const UNKNOWN_ID = "00000000-0000-4000-8000-00000000dead";

/** Aristas de L04 (diagrama de estados), escritas a mano: la prueba no puede depender de la tabla que verifica. */
const EDGES: Record<LeadStatus, readonly string[]> = {
  new: ["contacted", "lost"],
  contacted: ["visit_scheduled", "negotiating", "lost"],
  visit_scheduled: ["visited", "contacted", "lost"],
  visited: ["negotiating", "visit_scheduled", "lost"],
  negotiating: ["won", "lost"],
  won: [],
  lost: ["contacted"],
};

interface LeadSeed {
  tenant?: Tenant;
  name?: string;
  email?: string | null;
  phone?: string | null;
  status?: LeadStatus;
  lostReason?: string | null;
  source?: string;
  channel?: string | null;
  listingId?: string | null;
  assignedUserId?: string | null;
  seenAt?: string | null;
  createdAt?: string;
  firstResponseAt?: string | null;
}

/**
 * Panel del CRM de leads (M5-02, D6, D10, L04): bandeja, detalle, carga manual, reasignacion, transiciones, notas y
 * visitas. Postgres real con RLS (rol `app`), dos tenants (A y B) y los tres roles. Cada arista de L04 tiene su prueba.
 */
describe("panel del CRM de leads", () => {
  let world: LeadsWorld;
  let counter = 0;
  beforeAll(async () => {
    world = await startLeadsWorld();
  }, 240_000);
  beforeEach(async () => {
    await world.reset();
  });
  afterAll(async () => {
    await world?.close();
  });

  const userId = (
    key: "agentA" | "ownerA" | "adminA" | "agentB" | "ownerB" | "inactiveA",
  ): string => world.w.userId[key];

  async function seedLead(seed: LeadSeed = {}): Promise<{ leadId: string; contactId: string }> {
    counter += 1;
    const tenant = seed.tenant ?? "a";
    const tenantId = world.tenantId[tenant];
    const email = seed.email === undefined ? `contacto${String(counter)}@example.com` : seed.email;
    const contactId = (
      await world.q<{ id: string }>(
        `INSERT INTO "Contact" ("tenantId","name","emailNorm","phoneE164") VALUES ($1,$2,$3,$4) RETURNING "id"`,
        [tenantId, seed.name ?? `Contacto ${String(counter)}`, email, seed.phone ?? null],
      )
    )[0]!.id;
    const status = seed.status ?? "new";
    const leadId = (
      await world.q<{ id: string }>(
        `INSERT INTO "Lead" ("tenantId","contactId","listingId","assignedUserId","status","lostReason","source","channel","seenAt","createdAt","updatedAt","firstResponseAt")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,COALESCE($10::timestamptz, now()),COALESCE($10::timestamptz, now()),$11) RETURNING "id"`,
        [
          tenantId,
          contactId,
          seed.listingId ?? null,
          seed.assignedUserId ?? null,
          status,
          seed.lostReason ?? (status === "lost" ? "price" : null),
          seed.source ?? "form",
          seed.channel ?? null,
          seed.seenAt ?? null,
          seed.createdAt ?? null,
          seed.firstResponseAt ?? null,
        ],
      )
    )[0]!.id;
    return { leadId, contactId };
  }

  const list = async (query: string, user: "ownerA" | "agentA" | "adminA" = "ownerA") => {
    const res = await world.get(user, `/api/v1/leads${query}`);
    expect(res.status, res.text).toBe(200);
    return ListEnvelope.parse(res.body).data;
  };
  const ids = async (query: string, user: "ownerA" | "agentA" | "adminA" = "ownerA") =>
    (await list(query, user)).items.map((item) => item.id).sort();
  const detail = (res: request.Response) => DetailEnvelope.parse(res.body).data;
  const codeOf = (res: request.Response): string | undefined =>
    (res.body as { code?: string }).code;
  const fieldsOf = (res: request.Response): string[] =>
    ((res.body as { errors?: { field: string }[] }).errors ?? []).map((e) => e.field);
  const stateOf = async (leadId: string) =>
    (
      await world.q<{
        status: string;
        lostReason: string | null;
        firstResponseAt: Date | null;
        seenAt: Date | null;
        updatedAt: Date;
        assignedUserId: string | null;
        listingId: string | null;
      }>(`SELECT * FROM "Lead" WHERE "id" = $1`, [leadId])
    )[0]!;
  const activitiesOf = (leadId: string) =>
    world.q<{
      type: string;
      body: string | null;
      data: Record<string, unknown> | null;
      userId: string | null;
    }>(
      `SELECT "type","body","data","userId" FROM "LeadActivity" WHERE "leadId" = $1 ORDER BY "createdAt","id"`,
      [leadId],
    );

  describe("GET /leads · bandeja (P4)", () => {
    it("exige sesion (401) y deja pasar a los tres roles del tenant (D10)", async () => {
      expect((await request(world.app).get("/api/v1/leads")).status).toBe(401);
      await seedLead();
      for (const user of ["ownerA", "adminA", "agentA"] as const) {
        expect((await list("", user)).total, user).toBe(1);
      }
    });

    it("cumple el contrato, sin email, telefono, tenantId ni hash en las filas", async () => {
      await seedLead({
        name: "Juana Pérez",
        email: "juana@example.com",
        phone: "+5493434123456",
        listingId: world.listingId.a,
        assignedUserId: userId("agentA"),
        channel: "organic_search",
      });
      const res = await world.get("ownerA", "/api/v1/leads");
      const page = ListEnvelope.parse(res.body).data;
      expect(page.items[0]).toMatchObject({
        contact: { name: "Juana Pérez" },
        listing: { id: world.listingId.a },
        assignedUser: { id: userId("agentA") },
        channel: "organic_search",
      });
      for (const forbidden of [
        "juana@example.com",
        "5493434123456",
        "tenantId",
        "visitorDayHash",
      ]) {
        expect(res.text).not.toContain(forbidden);
      }
      expect(res.headers["cache-control"]).toBe("private, no-store");
    });

    it("no devuelve leads de otro tenant", async () => {
      await seedLead({ name: "Propio" });
      await seedLead({ tenant: "b", name: "Ajeno de B" });
      const res = await world.get("ownerA", "/api/v1/leads");
      expect(res.text).toContain("Propio");
      expect(res.text).not.toContain("Ajeno de B");
      expect((await list("", "ownerA")).total).toBe(1);
    });

    it("orden por defecto: los mas recientes primero; `order=asc` y `sort=updatedAt`", async () => {
      const a = await seedLead({ createdAt: "2026-11-01T12:00:00Z" });
      const b = await seedLead({ createdAt: "2026-11-02T12:00:00Z" });
      const c = await seedLead({ createdAt: "2026-11-03T12:00:00Z" });
      expect((await list("")).items.map((i) => i.id)).toEqual([c.leadId, b.leadId, a.leadId]);
      expect((await list("?order=asc")).items.map((i) => i.id)).toEqual([
        a.leadId,
        b.leadId,
        c.leadId,
      ]);
      await world.q(`UPDATE "Lead" SET "updatedAt" = '2026-12-01T00:00:00Z' WHERE "id" = $1`, [
        a.leadId,
      ]);
      expect((await list("?sort=updatedAt")).items[0]!.id).toBe(a.leadId);
    });

    it("paginacion: page, pageSize, total y totalPages; una pagina mas alla del final es vacia", async () => {
      for (let i = 0; i < 5; i += 1) await seedLead();
      const first = await list("?pageSize=2&page=1");
      expect(first).toMatchObject({ page: 1, pageSize: 2, total: 5, totalPages: 3 });
      expect(first.items).toHaveLength(2);
      const last = await list("?pageSize=2&page=3");
      expect(last.items).toHaveLength(1);
      const beyond = await list("?pageSize=2&page=9");
      expect(beyond.items).toEqual([]);
      expect(beyond.total).toBe(5);
      const all = [
        ...(await list("?pageSize=2&page=1")).items,
        ...(await list("?pageSize=2&page=2")).items,
        ...last.items,
      ].map((i) => i.id);
      expect(new Set(all).size).toBe(5);
    });

    it("parametros invalidos: 422 con el campo (estado, pagina fuera de tope, fechas invertidas, uuid)", async () => {
      for (const [query, field] of [
        ["?status=raro", "status"],
        ["?page=0", "page"],
        ["?page=1001", "page"],
        ["?pageSize=1000", "pageSize"],
        ["?from=2026-11-10&to=2026-11-01", "from"],
        ["?listingId=no-uuid", "listingId"],
        ["?assignee=otro", "assignee"],
        ["?sort=name", "sort"],
      ] as const) {
        const res = await world.get("ownerA", `/api/v1/leads${query}`);
        expect(res.status, query).toBe(422);
        expect(fieldsOf(res), query).toContain(field);
      }
    });

    it("filtros: estado, origen, canal, motivo de perdida y publicacion", async () => {
      const other = await world.publishedListing("a");
      const x = await seedLead({ status: "contacted", source: "manual_phone", channel: null });
      const y = await seedLead({
        status: "lost",
        lostReason: "price",
        channel: "paid_search",
        listingId: world.listingId.a,
      });
      const z = await seedLead({
        status: "lost",
        lostReason: "location",
        channel: "organic_search",
        listingId: other,
      });
      const w = await seedLead({ status: "new", source: "form", channel: "organic_search" });
      expect(await ids("?status=lost")).toEqual([y.leadId, z.leadId].sort());
      expect(await ids("?status=contacted")).toEqual([x.leadId]);
      expect(await ids("?source=manual_phone")).toEqual([x.leadId]);
      expect(await ids("?channel=organic_search")).toEqual([z.leadId, w.leadId].sort());
      expect(await ids("?lostReason=price")).toEqual([y.leadId]);
      expect(await ids(`?listingId=${other}`)).toEqual([z.leadId]);
      expect(await ids("?status=lost&channel=organic_search")).toEqual([z.leadId]);
    });

    it("asignacion: `me` es el usuario de la SESION, `unassigned` la bandeja sin agente, o un usuario puntual", async () => {
      const mine = await seedLead({ assignedUserId: userId("agentA") });
      const owners = await seedLead({ assignedUserId: userId("ownerA") });
      const nobody = await seedLead({ assignedUserId: null });
      expect(await ids("?assignee=me", "agentA")).toEqual([mine.leadId]);
      expect(await ids("?assignee=me", "ownerA")).toEqual([owners.leadId]);
      expect(await ids("?assignee=unassigned")).toEqual([nobody.leadId]);
      expect(await ids(`?assignee=${userId("agentA")}`, "ownerA")).toEqual([mine.leadId]);
      // Un usuario de otro tenant no encuentra nada (ni da error).
      expect(await ids(`?assignee=${userId("agentB")}`)).toEqual([]);
    });

    it("no leidos: `unseen=true` deja los que nadie abrio", async () => {
      const unseen = await seedLead({ seenAt: null });
      await seedLead({ seenAt: "2026-11-10T10:00:00Z" });
      expect(await ids("?unseen=true")).toEqual([unseen.leadId]);
      expect((await list("?unseen=false")).total).toBe(2);
    });

    it("fechas: dias del calendario del tenant (America/Argentina/Cordoba, UTC-3), ambos inclusive", async () => {
      // 2026-11-10T02:30Z es el 9 de noviembre a las 23:30 en Cordoba.
      const lateNight = await seedLead({ createdAt: "2026-11-10T02:30:00Z" });
      const midday = await seedLead({ createdAt: "2026-11-10T15:00:00Z" });
      const nextDay = await seedLead({ createdAt: "2026-11-11T02:59:59Z" });
      const after = await seedLead({ createdAt: "2026-11-11T03:00:00Z" });
      expect(await ids("?from=2026-11-09&to=2026-11-09")).toEqual([lateNight.leadId]);
      expect(await ids("?from=2026-11-10&to=2026-11-10")).toEqual(
        [midday.leadId, nextDay.leadId].sort(),
      );
      expect(await ids("?from=2026-11-11&to=2026-11-11")).toEqual([after.leadId]);
      expect(await ids("?from=2026-11-10")).toEqual(
        [midday.leadId, nextDay.leadId, after.leadId].sort(),
      );
      expect(await ids("?to=2026-11-09")).toEqual([lateNight.leadId]);
    });

    it("busqueda `q`: nombre sin acentos ni mayusculas, email y telefono", async () => {
      const jose = await seedLead({
        name: "José Gómez",
        email: "jose.gomez@example.com",
        phone: "+5493434556677",
      });
      const ana = await seedLead({
        name: "Ana López",
        email: "ana@example.org",
        phone: "+5491155667788",
      });
      expect(await ids("?q=jose")).toEqual([jose.leadId]);
      expect(await ids("?q=JOSÉ")).toEqual([jose.leadId]);
      expect(await ids("?q=gomez")).toEqual([jose.leadId]);
      expect(await ids("?q=lopez")).toEqual([ana.leadId]);
      expect(await ids("?q=example.org")).toEqual([ana.leadId]);
      // Los digitos del texto se buscan dentro del telefono (sin importar espacios ni el +).
      expect(await ids("?q=343 455")).toEqual([jose.leadId]);
      expect(await ids("?q=999 999")).toEqual([]);
      expect(await ids("?q=3434556677")).toEqual([jose.leadId]);
      expect(await ids("?q=%2B549115566")).toEqual([ana.leadId]);
      expect(await ids("?q=nadie")).toEqual([]);
      // Un texto con comillas o comodines no rompe la consulta (va como parametro).
      expect(await ids(`?q=${encodeURIComponent(`'%_"; DROP TABLE "Lead"; --`)}`)).toEqual([]);
      expect((await list("")).total).toBe(2);
    });
  });

  describe("GET /leads/:id · detalle (P5)", () => {
    it("cumple el contrato con contacto completo, consentimiento, linea de tiempo (mas antigua primero) y visitas", async () => {
      const { leadId, contactId } = await seedLead({
        name: "Juana Pérez",
        email: "juana@example.com",
        phone: "+5493434123456",
        listingId: world.listingId.a,
        assignedUserId: userId("agentA"),
      });
      await world.q(
        `INSERT INTO "Consent" ("tenantId","contactId","textVersion","acceptedAt") VALUES ($1,$2,1,'2026-11-01T10:00:00Z'),($1,$2,3,'2026-11-05T10:00:00Z')`,
        [world.tenantId.a, contactId],
      );
      await world.q(
        `INSERT INTO "LeadActivity" ("tenantId","leadId","type","body","data","userId","createdAt") VALUES
           ($1,$2,'note','Segunda',NULL,$3,'2026-11-02T10:00:00Z'),
           ($1,$2,'inquiry','Primera','{"source":"form"}'::jsonb,NULL,'2026-11-01T10:00:00Z')`,
        [world.tenantId.a, leadId, userId("agentA")],
      );
      const res = await world.get("agentA", `/api/v1/leads/${leadId}`);
      expect(res.status).toBe(200);
      const dto = detail(res);
      expect(dto).toMatchObject({
        id: leadId,
        contact: {
          id: contactId,
          name: "Juana Pérez",
          email: "juana@example.com",
          phone: "+5493434123456",
        },
        listing: { id: world.listingId.a },
        assignedUser: { id: userId("agentA") },
        // El ultimo consentimiento aceptado.
        consent: { textVersion: 3 },
      });
      expect(dto.activities.map((a) => a.type)).toEqual(["inquiry", "note"]);
      expect(dto.activities[1]!.user).toEqual({ id: userId("agentA"), name: expect.any(String) });
      expect(res.text).not.toContain("tenantId");
      expect(res.text).not.toContain("visitorDayHash");
    });

    it("la primera apertura registra `seenAt` y no mueve `updatedAt`; las siguientes no lo cambian", async () => {
      const { leadId } = await seedLead({ seenAt: null });
      const before = await stateOf(leadId);
      expect(before.seenAt).toBeNull();
      world.h.clock.advance(60_000);
      const first = detail(await world.get("agentA", `/api/v1/leads/${leadId}`));
      expect(first.seenAt).toBe(world.h.clock.now().toISOString());
      const after = await stateOf(leadId);
      expect(after.seenAt?.toISOString()).toBe(first.seenAt);
      expect(after.updatedAt.getTime()).toBe(before.updatedAt.getTime());
      world.h.clock.advance(60_000);
      const second = detail(await world.get("ownerA", `/api/v1/leads/${leadId}`));
      expect(second.seenAt).toBe(first.seenAt);
      // Y desaparece de la lista de no leidos.
      expect(await ids("?unseen=true")).toEqual([]);
    });

    it("un lead de otro tenant, uno inexistente y un id que no es UUID responden el MISMO 404", async () => {
      const foreign = await seedLead({ tenant: "b", name: "Ajeno de B" });
      const replies = await Promise.all(
        [foreign.leadId, UNKNOWN_ID, "no-es-un-uuid"].map((id) =>
          world.get("ownerA", `/api/v1/leads/${id}`),
        ),
      );
      for (const res of replies) {
        expect(res.status).toBe(404);
        expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code: "NOT_FOUND" });
        expect(res.body).toEqual(replies[0]!.body);
        expect(res.text).not.toContain("Ajeno");
      }
      // Y abrirlo con un usuario de A no marca como visto el lead de B.
      expect((await stateOf(foreign.leadId)).seenAt).toBeNull();
    });
  });

  describe("POST /leads · carga manual (D6)", () => {
    const body = (extra: Record<string, unknown> = {}) => ({
      name: "Pedro Gómez",
      phone: "0343 15 412 3456",
      source: "manual_whatsapp",
      ...extra,
    });

    it("crea contacto, lead `new` y la actividad `inquiry` con el autor; sin consentimiento ni emails; nace visto; 201 con el contrato", async () => {
      const res = await world.post(
        "agentA",
        "/api/v1/leads",
        body({ listingId: world.listingId.a, message: "Pregunto por WhatsApp por la casa" }),
      );
      expect(res.status, res.text).toBe(201);
      const dto = detail(res);
      expect(dto).toMatchObject({
        status: "new",
        source: "manual_whatsapp",
        channel: null,
        platform: null,
        campaign: null,
        locale: null,
        consent: null,
        listing: { id: world.listingId.a },
        // Sin `assignedUserId`: el agente de la publicacion.
        assignedUser: { id: userId("agentA") },
        contact: { name: "Pedro Gómez", phone: "+5493434123456", email: null },
      });
      expect(dto.seenAt).not.toBeNull();
      expect(dto.activities).toHaveLength(1);
      expect(dto.activities[0]).toMatchObject({
        type: "inquiry",
        body: "Pregunto por WhatsApp por la casa",
        data: { source: "manual_whatsapp" },
        user: { id: userId("agentA") },
      });
      expect(
        Number((await world.q<{ n: string }>(`SELECT count(*)::text AS n FROM "OutboxJob"`))[0]!.n),
      ).toBe(0);
      expect(
        Number((await world.q<{ n: string }>(`SELECT count(*)::text AS n FROM "Consent"`))[0]!.n),
      ).toBe(0);
    });

    it("sin mensaje igual registra la consulta (actividad `inquiry` sin texto)", async () => {
      const dto = detail(
        await world.post("ownerA", "/api/v1/leads", body({ source: "manual_office" })),
      );
      expect(dto.activities).toMatchObject([
        { type: "inquiry", body: null, user: { id: userId("ownerA") } },
      ]);
      expect(dto.listing).toBeNull();
      expect(dto.assignedUser).toBeNull();
    });

    it("`assignedUserId` explicito, o `null` para dejarlo sin asignar aunque la publicacion tenga agente", async () => {
      const explicit = detail(
        await world.post(
          "ownerA",
          "/api/v1/leads",
          body({ listingId: world.listingId.a, assignedUserId: userId("adminA") }),
        ),
      );
      expect(explicit.assignedUser?.id).toBe(userId("adminA"));
      const none = detail(
        await world.post(
          "ownerA",
          "/api/v1/leads",
          body({
            name: "Otro",
            phone: "0343 15 555 0000",
            listingId: world.listingId.a,
            assignedUserId: null,
          }),
        ),
      );
      expect(none.assignedUser).toBeNull();
    });

    it("deduplica igual que el formulario: el mismo contacto con un lead abierto sobre la misma publicacion suma la consulta a ese lead", async () => {
      const first = detail(
        await world.post("agentA", "/api/v1/leads", body({ listingId: world.listingId.a })),
      );
      const second = await world.post(
        "agentA",
        "/api/v1/leads",
        body({
          phone: "+54 9 343 412 3456",
          listingId: world.listingId.a,
          message: "Volvio a escribir",
        }),
      );
      expect(second.status).toBe(201);
      expect(detail(second).id).toBe(first.id);
      expect(detail(second).activities).toHaveLength(2);
      expect(
        Number((await world.q<{ n: string }>(`SELECT count(*)::text AS n FROM "Contact"`))[0]!.n),
      ).toBe(1);
    });

    it("validacion: nombre, email o telefono, origen manual (`form` no), email invalido, mensaje largo", async () => {
      for (const [extra, field] of [
        [{ name: "" }, "name"],
        [{ phone: undefined }, "email"],
        [{ source: "form" }, "source"],
        [{ source: undefined }, "source"],
        [{ email: "roto" }, "email"],
        [{ listingId: "no-uuid" }, "listingId"],
        [{ assignedUserId: "no-uuid" }, "assignedUserId"],
      ] as const) {
        const res = await world.post("ownerA", "/api/v1/leads", body(extra));
        expect(res.status, JSON.stringify(extra)).toBe(422);
        expect(fieldsOf(res), JSON.stringify(extra)).toContain(field);
      }
      const long = await world.post("ownerA", "/api/v1/leads", body({ message: "x".repeat(5001) }));
      expect(long.status).toBe(422);
    });

    it("usuario o publicacion que no son del tenant (o no validos): 422 identico, sin oraculo", async () => {
      const draft = await world.draftListing("a");
      const cases = [
        { assignedUserId: userId("agentB") },
        { assignedUserId: UNKNOWN_ID },
        { assignedUserId: userId("inactiveA") },
      ];
      for (const extra of cases) {
        const res = await world.post("ownerA", "/api/v1/leads", body(extra));
        expect(res.status).toBe(422);
        expect(fieldsOf(res)).toEqual(["assignedUserId"]);
      }
      const listings = await Promise.all(
        [world.listingId.b, UNKNOWN_ID].map((listingId) =>
          world.post("ownerA", "/api/v1/leads", body({ listingId })),
        ),
      );
      for (const res of listings) {
        expect(res.status).toBe(422);
        expect(res.body).toEqual(listings[0]!.body);
      }
      // Una publicacion en borrador SI es valida para la carga manual (el agente la conoce desde el panel).
      expect((await world.post("ownerA", "/api/v1/leads", body({ listingId: draft }))).status).toBe(
        201,
      );
      expect(
        Number(
          (
            await world.q<{ n: string }>(
              `SELECT count(*)::text AS n FROM "Lead" WHERE "tenantId" = $1`,
              [world.tenantId.b],
            )
          )[0]!.n,
        ),
      ).toBe(0);
    });
  });

  describe("PUT /leads/:id · reasignar y cambiar la publicacion", () => {
    it("reasigna, deja la bandeja sin asignar con null, deja una fila de auditoria sin datos personales y no toca el estado", async () => {
      const { leadId } = await seedLead({
        status: "contacted",
        assignedUserId: userId("agentA"),
        firstResponseAt: "2026-11-10T10:00:00Z",
      });
      const moved = await world.put("ownerA", `/api/v1/leads/${leadId}`, {
        assignedUserId: userId("adminA"),
      });
      expect(moved.status, moved.text).toBe(200);
      expect(detail(moved)).toMatchObject({
        status: "contacted",
        assignedUser: { id: userId("adminA") },
      });
      const none = detail(
        await world.put("ownerA", `/api/v1/leads/${leadId}`, { assignedUserId: null }),
      );
      expect(none.assignedUser).toBeNull();
      const audit = await world.q<{
        action: string;
        entity: string;
        entityId: string;
        userId: string;
        before: unknown;
        after: unknown;
      }>(
        `SELECT "action","entity","entityId","userId","before","after" FROM "AuditLog" WHERE "tenantId" = $1 AND "entity" = 'Lead' ORDER BY "createdAt"`,
        [world.tenantId.a],
      );
      expect(audit).toHaveLength(2);
      expect(audit[0]).toMatchObject({
        action: "lead.update",
        entityId: leadId,
        userId: userId("ownerA"),
        before: { assignedUserId: userId("agentA"), listingId: null },
        after: { assignedUserId: userId("adminA"), listingId: null },
      });
      expect(JSON.stringify(audit)).not.toMatch(/@|\+54/);
    });

    it("cambia o quita la publicacion de interes", async () => {
      const { leadId } = await seedLead();
      const set = await world.put("agentA", `/api/v1/leads/${leadId}`, {
        listingId: world.listingId.a,
      });
      expect(detail(set).listing?.id).toBe(world.listingId.a);
      const cleared = await world.put("agentA", `/api/v1/leads/${leadId}`, { listingId: null });
      expect(detail(cleared).listing).toBeNull();
    });

    it("cambiar la publicacion a una donde el contacto ya tiene OTRO lead abierto es 409 (un lead abierto por contacto y publicacion)", async () => {
      const first = await seedLead({ email: "mismo@example.com", listingId: world.listingId.a });
      const { contactId } = first;
      const second = (
        await world.q<{ id: string }>(
          `INSERT INTO "Lead" ("tenantId","contactId","source") VALUES ($1,$2,'form') RETURNING "id"`,
          [world.tenantId.a, contactId],
        )
      )[0]!.id;
      const res = await world.put("ownerA", `/api/v1/leads/${second}`, {
        listingId: world.listingId.a,
      });
      expect(res.status).toBe(409);
      expect(codeOf(res)).toBe("CONFLICT");
      expect((await stateOf(second)).listingId).toBeNull();
    });

    it("validacion y 404: cuerpo vacio, usuario o publicacion ajenos (422 sin oraculo), lead ajeno (404)", async () => {
      const { leadId } = await seedLead();
      expect((await world.put("ownerA", `/api/v1/leads/${leadId}`, {})).status).toBe(422);
      for (const body of [
        { assignedUserId: userId("agentB") },
        { assignedUserId: userId("inactiveA") },
        { assignedUserId: UNKNOWN_ID },
      ]) {
        const res = await world.put("ownerA", `/api/v1/leads/${leadId}`, body);
        expect(res.status).toBe(422);
        expect(fieldsOf(res)).toEqual(["assignedUserId"]);
      }
      for (const listingId of [world.listingId.b, UNKNOWN_ID]) {
        const res = await world.put("ownerA", `/api/v1/leads/${leadId}`, { listingId });
        expect(res.status).toBe(422);
        expect(fieldsOf(res)).toEqual(["listingId"]);
      }
      const foreign = await seedLead({ tenant: "b" });
      const res = await world.put("ownerA", `/api/v1/leads/${foreign.leadId}`, {
        assignedUserId: userId("agentA"),
      });
      expect(res.status).toBe(404);
      expect((await stateOf(foreign.leadId)).assignedUserId).toBeNull();
    });
  });

  describe("POST /leads/:id/transition · L04 (cada arista)", () => {
    const targets = LEAD_TRANSITION_TARGETS;

    for (const from of LEAD_STATUSES) {
      for (const to of targets) {
        const allowed = EDGES[from].includes(to);
        it(`${from} -> ${to}: ${allowed ? "200" : "409 INVALID_TRANSITION"}`, async () => {
          const { leadId } = await seedLead({ status: from });
          const res = await world.post("agentA", `/api/v1/leads/${leadId}/transition`, {
            to,
            ...(to === "lost" ? { lostReason: "price" } : {}),
          });
          if (allowed) {
            expect(res.status, res.text).toBe(200);
            expect(detail(res).status).toBe(to);
            expect((await stateOf(leadId)).status).toBe(to);
          } else {
            expect(res.status).toBe(409);
            expect(codeOf(res)).toBe("INVALID_TRANSITION");
            expect((await stateOf(leadId)).status).toBe(from);
            expect(await activitiesOf(leadId)).toEqual([]);
          }
        });
      }
    }

    it("los tres roles del tenant pueden mover cualquier lead (D6, D10)", async () => {
      for (const user of ["agentA", "adminA", "ownerA"] as const) {
        const { leadId } = await seedLead({ assignedUserId: userId("ownerA") });
        const res = await world.post(user, `/api/v1/leads/${leadId}/transition`, {
          to: "contacted",
        });
        expect(res.status, user).toBe(200);
      }
    });

    it("crea la actividad `status_change` con quien y cuando, y el estado nuevo en la respuesta", async () => {
      const { leadId } = await seedLead();
      world.h.clock.advance(1000);
      const res = await world.post("agentA", `/api/v1/leads/${leadId}/transition`, {
        to: "contacted",
      });
      const dto = detail(res);
      expect(dto.activities).toHaveLength(1);
      expect(dto.activities[0]).toMatchObject({
        type: "status_change",
        data: { from: "new", to: "contacted", lostReason: null },
        user: { id: userId("agentA") },
        createdAt: world.h.clock.now().toISOString(),
      });
    });

    it("`firstResponseAt` se fija en la PRIMERA salida de `new` (a contactado o a perdido) y no se pisa despues", async () => {
      const a = await seedLead();
      const b = await seedLead();
      world.h.clock.advance(5 * 60_000);
      await world.post("agentA", `/api/v1/leads/${a.leadId}/transition`, { to: "contacted" });
      await world.post("agentA", `/api/v1/leads/${b.leadId}/transition`, {
        to: "lost",
        lostReason: "no_response",
      });
      const stamp = world.h.clock.now().toISOString();
      expect((await stateOf(a.leadId)).firstResponseAt?.toISOString()).toBe(stamp);
      expect((await stateOf(b.leadId)).firstResponseAt?.toISOString()).toBe(stamp);
      world.h.clock.advance(60 * 60_000);
      await world.post("agentA", `/api/v1/leads/${a.leadId}/transition`, { to: "negotiating" });
      await world.post("agentA", `/api/v1/leads/${b.leadId}/transition`, { to: "contacted" });
      expect((await stateOf(a.leadId)).firstResponseAt?.toISOString()).toBe(stamp);
      expect((await stateOf(b.leadId)).firstResponseAt?.toISOString()).toBe(stamp);
    });

    it("perder exige el motivo (422 desde el schema), que queda guardado y en la actividad; reabrir lo borra", async () => {
      const { leadId } = await seedLead({ status: "negotiating" });
      const missing = await world.post("agentA", `/api/v1/leads/${leadId}/transition`, {
        to: "lost",
      });
      expect(missing.status).toBe(422);
      expect(fieldsOf(missing)).toContain("lostReason");
      const extra = await world.post("agentA", `/api/v1/leads/${leadId}/transition`, {
        to: "won",
        lostReason: "price",
      });
      expect(extra.status).toBe(422);
      expect((await stateOf(leadId)).status).toBe("negotiating");
      const lost = detail(
        await world.post("agentA", `/api/v1/leads/${leadId}/transition`, {
          to: "lost",
          lostReason: "financing",
        }),
      );
      expect(lost).toMatchObject({ status: "lost", lostReason: "financing" });
      expect(lost.activities.at(-1)).toMatchObject({
        data: { from: "negotiating", to: "lost", lostReason: "financing" },
      });
      const reopened = detail(
        await world.post("agentA", `/api/v1/leads/${leadId}/transition`, { to: "contacted" }),
      );
      expect(reopened).toMatchObject({ status: "contacted", lostReason: null });
    });

    it("`new` no es un destino y un estado inventado es 422", async () => {
      const { leadId } = await seedLead({ status: "contacted" });
      for (const to of ["new", "raro", undefined]) {
        const res = await world.post("agentA", `/api/v1/leads/${leadId}/transition`, { to });
        expect(res.status, String(to)).toBe(422);
      }
    });

    it("reabrir un lead perdido cuando el contacto ya tiene otro lead abierto sobre la misma publicacion: 409 CONFLICT", async () => {
      const lost = await seedLead({ status: "lost", listingId: world.listingId.a });
      await world.q(
        `INSERT INTO "Lead" ("tenantId","contactId","listingId","source") VALUES ($1,$2,$3,'form')`,
        [world.tenantId.a, lost.contactId, world.listingId.a],
      );
      const res = await world.post("agentA", `/api/v1/leads/${lost.leadId}/transition`, {
        to: "contacted",
      });
      expect(res.status).toBe(409);
      expect(codeOf(res)).toBe("CONFLICT");
      expect((await stateOf(lost.leadId)).status).toBe("lost");
    });

    it("dos transiciones simultaneas al mismo destino: una gana (200) y la otra ve el estado nuevo (409); una sola actividad", async () => {
      const { leadId } = await seedLead();
      const results = await Promise.all([
        world.post("agentA", `/api/v1/leads/${leadId}/transition`, { to: "contacted" }),
        world.post("ownerA", `/api/v1/leads/${leadId}/transition`, { to: "contacted" }),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(await activitiesOf(leadId)).toHaveLength(1);
    });

    it("un lead de otro tenant es 404 y no cambia", async () => {
      const foreign = await seedLead({ tenant: "b" });
      const res = await world.post("ownerA", `/api/v1/leads/${foreign.leadId}/transition`, {
        to: "contacted",
      });
      expect(res.status).toBe(404);
      expect((await stateOf(foreign.leadId)).status).toBe("new");
    });
  });

  describe("POST /leads/:id/activities · notas y llamadas", () => {
    it("crea una nota o una llamada (201, contrato), la muestra el detalle y mueve el updatedAt del lead", async () => {
      const { leadId } = await seedLead();
      const before = (await stateOf(leadId)).updatedAt;
      world.h.clock.advance(1000);
      const note = await world.post("agentA", `/api/v1/leads/${leadId}/activities`, {
        type: "note",
        body: "Prefiere que lo llamen de tarde",
      });
      expect(note.status, note.text).toBe(201);
      expect(ActivityEnvelope.parse(note.body).data).toMatchObject({
        type: "note",
        body: "Prefiere que lo llamen de tarde",
        user: { id: userId("agentA") },
        data: null,
      });
      world.h.clock.advance(1000);
      const call = await world.post("ownerA", `/api/v1/leads/${leadId}/activities`, {
        type: "call",
        body: "No atendio",
      });
      expect(call.status).toBe(201);
      const dto = detail(await world.get("ownerA", `/api/v1/leads/${leadId}`));
      expect(dto.activities.map((a) => a.type)).toEqual(["note", "call"]);
      expect((await stateOf(leadId)).updatedAt.getTime()).toBeGreaterThanOrEqual(before.getTime());
    });

    it("solo `note` y `call` (el resto lo genera el sistema), con texto de 1 a 5.000 caracteres", async () => {
      const { leadId } = await seedLead();
      for (const [body, field] of [
        [{ type: "status_change", body: "x" }, "type"],
        [{ type: "inquiry", body: "x" }, "type"],
        [{ type: "email", body: "x" }, "type"],
        [{ type: "note", body: "" }, "body"],
        [{ type: "note" }, "body"],
        [{ type: "note", body: "x".repeat(5001) }, "body"],
      ] as const) {
        const res = await world.post("agentA", `/api/v1/leads/${leadId}/activities`, body);
        expect(res.status, JSON.stringify(body).slice(0, 60)).toBe(422);
        expect(fieldsOf(res)).toContain(field);
      }
      expect(
        (
          await world.post("agentA", `/api/v1/leads/${leadId}/activities`, {
            type: "note",
            body: "x".repeat(5000),
          })
        ).status,
      ).toBe(201);
    });

    it("un lead de otro tenant es 404 y no recibe la nota", async () => {
      const foreign = await seedLead({ tenant: "b" });
      const res = await world.post("ownerA", `/api/v1/leads/${foreign.leadId}/activities`, {
        type: "note",
        body: "intruso",
      });
      expect(res.status).toBe(404);
      expect(await activitiesOf(foreign.leadId)).toEqual([]);
    });
  });

  describe("visitas · /visits (agenda simple, D6)", () => {
    const future = (days = 3): string =>
      new Date(world.h.clock.now().getTime() + days * 86_400_000).toISOString();

    it("POST: agenda con la publicacion y el agente del lead por defecto; deja la actividad `visit`; NO cambia el estado del lead; 201 con el contrato", async () => {
      const { leadId } = await seedLead({
        status: "contacted",
        listingId: world.listingId.a,
        assignedUserId: userId("agentA"),
      });
      const res = await world.post("agentA", "/api/v1/visits", { leadId, scheduledAt: future() });
      expect(res.status, res.text).toBe(201);
      // Contrato de shared: el DTO de la visita y nada mas.
      const visit = VisitEnvelope.parse(res.body).data;
      expect(visit).toMatchObject({
        leadId,
        status: "scheduled",
        listing: { id: world.listingId.a },
        agent: { id: userId("agentA") },
        scheduledAt: future(),
      });
      expect(res.text).not.toContain("tenantId");
      expect((await stateOf(leadId)).status).toBe("contacted");
      expect(await activitiesOf(leadId)).toMatchObject([
        {
          type: "visit",
          body: null,
          data: { visitId: visit.id, event: "scheduled" },
          userId: userId("agentA"),
        },
      ]);
      // El detalle del lead muestra la visita.
      const dto = detail(await world.get("agentA", `/api/v1/leads/${leadId}`));
      expect(dto.visits).toHaveLength(1);
      expect(dto.visits[0]).toMatchObject({ id: visit.id, status: "scheduled" });
    });

    it("publicacion y agente explicitos, o `null`", async () => {
      const { leadId } = await seedLead({
        listingId: world.listingId.a,
        assignedUserId: userId("agentA"),
      });
      const res = await world.post("ownerA", "/api/v1/visits", {
        leadId,
        scheduledAt: future(),
        listingId: null,
        agentId: userId("adminA"),
      });
      expect(res.status).toBe(201);
      expect((res.body as { data: { listing: unknown; agent: unknown } }).data).toMatchObject({
        listing: null,
        agent: { id: userId("adminA") },
      });
    });

    it("la fecha tiene que ser futura (reloj inyectado): 422 en `scheduledAt`; sin zona o invalida tambien", async () => {
      const { leadId } = await seedLead();
      for (const scheduledAt of [
        new Date(world.h.clock.now().getTime() - 1000).toISOString(),
        world.h.clock.now().toISOString(),
        "2026-11-20T10:00:00", // sin zona
        "ayer",
      ]) {
        const res = await world.post("agentA", "/api/v1/visits", { leadId, scheduledAt });
        expect(res.status, scheduledAt).toBe(422);
        expect(fieldsOf(res)).toContain("scheduledAt");
      }
      expect(
        (
          await world.post("agentA", "/api/v1/visits", {
            leadId,
            scheduledAt: new Date(world.h.clock.now().getTime() + 1000).toISOString(),
          })
        ).status,
      ).toBe(201);
    });

    it("el lead viene en el body: uno de otro tenant o inexistente es 404 (no 422); publicacion o agente invalidos son 422 sin oraculo", async () => {
      const mine = await seedLead();
      const foreign = await seedLead({ tenant: "b" });
      const replies = await Promise.all(
        [foreign.leadId, UNKNOWN_ID].map((leadId) =>
          world.post("ownerA", "/api/v1/visits", { leadId, scheduledAt: future() }),
        ),
      );
      for (const res of replies) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual(replies[0]!.body);
      }
      const badListing = await world.post("ownerA", "/api/v1/visits", {
        leadId: mine.leadId,
        scheduledAt: future(),
        listingId: world.listingId.b,
      });
      expect(badListing.status).toBe(422);
      expect(fieldsOf(badListing)).toEqual(["listingId"]);
      for (const agentId of [userId("agentB"), userId("inactiveA"), UNKNOWN_ID]) {
        const res = await world.post("ownerA", "/api/v1/visits", {
          leadId: mine.leadId,
          scheduledAt: future(),
          agentId,
        });
        expect(res.status).toBe(422);
        expect(fieldsOf(res)).toEqual(["agentId"]);
      }
      expect(await activitiesOf(foreign.leadId)).toEqual([]);
      expect(
        Number((await world.q<{ n: string }>(`SELECT count(*)::text AS n FROM "Visit"`))[0]!.n),
      ).toBe(0);
    });

    it("GET: proximas visitas, las mas cercanas primero, con filtros por estado, lead, agente y dias del tenant", async () => {
      const one = await seedLead({ name: "Uno" });
      const two = await seedLead({ name: "Dos" });
      const insert = async (
        leadId: string,
        scheduledAt: string,
        status = "scheduled",
        agentId: string | null = null,
      ) =>
        (
          await world.q<{ id: string }>(
            `INSERT INTO "Visit" ("tenantId","leadId","status","scheduledAt","agentId") VALUES ($1,$2,$3,$4,$5) RETURNING "id"`,
            [world.tenantId.a, leadId, status, scheduledAt, agentId],
          )
        )[0]!.id;
      const v3 = await insert(one.leadId, "2026-11-30T15:00:00Z");
      const v1 = await insert(two.leadId, "2026-11-20T15:00:00Z", "scheduled", userId("agentA"));
      const v2 = await insert(one.leadId, "2026-11-25T02:30:00Z", "completed"); // 24/11 23:30 en Cordoba
      await world.q(
        `INSERT INTO "Visit" ("tenantId","leadId","status","scheduledAt") SELECT $1, $2, 'scheduled', '2026-11-21T10:00:00Z'`,
        [world.tenantId.b, (await seedLead({ tenant: "b" })).leadId],
      );
      const get = async (query: string) => {
        const res = await world.get("agentA", `/api/v1/visits${query}`);
        expect(res.status, res.text).toBe(200);
        return VisitListEnvelope.parse(res.body).data;
      };
      expect((await get("")).items.map((i) => i.id)).toEqual([v1, v2, v3]);
      expect((await get("?order=desc")).items.map((i) => i.id)).toEqual([v3, v2, v1]);
      expect((await get("?status=scheduled")).items.map((i) => i.id)).toEqual([v1, v3]);
      expect((await get(`?leadId=${one.leadId}`)).items.map((i) => i.id)).toEqual([v2, v3]);
      expect((await get(`?agentId=${userId("agentA")}`)).items.map((i) => i.id)).toEqual([v1]);
      expect((await get("?from=2026-11-24&to=2026-11-24")).items.map((i) => i.id)).toEqual([v2]);
      expect((await get("")).items[0]!.contact.name).toBe("Dos");
      expect((await get("?pageSize=2&page=2")).items.map((i) => i.id)).toEqual([v3]);
      expect((await get("")).total).toBe(3);
      expect((await world.get("agentA", "/api/v1/visits?status=otro")).status).toBe(422);
      // Las visitas de B no aparecen.
      expect((await world.get("ownerB", "/api/v1/visits")).text).not.toContain(v1);
    });

    it("PUT: completar, cancelar y reprogramar dejan su actividad; cada una solo desde `scheduled`; el lead no cambia de estado", async () => {
      const { leadId } = await seedLead({ status: "visit_scheduled" });
      const create = async () =>
        (
          (await world.post("agentA", "/api/v1/visits", { leadId, scheduledAt: future() }))
            .body as {
            data: { id: string };
          }
        ).data.id;
      const done = await create();
      const canceled = await create();
      const moved = await create();

      const completed = await world.put("agentA", `/api/v1/visits/${done}`, {
        status: "completed",
      });
      expect(completed.status, completed.text).toBe(200);
      expect((completed.body as { data: { status: string } }).data.status).toBe("completed");
      expect(
        (await world.put("agentA", `/api/v1/visits/${canceled}`, { status: "canceled" })).status,
      ).toBe(200);
      const newDate = future(10);
      const rescheduled = await world.put("agentA", `/api/v1/visits/${moved}`, {
        scheduledAt: newDate,
      });
      expect(rescheduled.status).toBe(200);
      expect((rescheduled.body as { data: { scheduledAt: string } }).data.scheduledAt).toBe(
        newDate,
      );

      const events = (await activitiesOf(leadId)).map((a) => (a.data as { event: string }).event);
      expect(events.filter((e) => e === "scheduled")).toHaveLength(3);
      expect(events).toEqual(expect.arrayContaining(["completed", "canceled", "rescheduled"]));
      expect((await stateOf(leadId)).status).toBe("visit_scheduled");

      // Una visita ya cerrada no se vuelve a tocar.
      for (const body of [
        { status: "completed" },
        { status: "canceled" },
        { scheduledAt: future(11) },
      ]) {
        for (const id of [done, canceled]) {
          const res = await world.put("agentA", `/api/v1/visits/${id}`, body);
          expect(res.status, `${id} ${JSON.stringify(body)}`).toBe(409);
          expect(codeOf(res)).toBe("CONFLICT");
        }
      }
    });

    it("PUT: reprogramar al pasado es 422; cambiar el agente (o dejarlo sin agente) no deja actividad; cuerpo vacio o status + fecha juntos es 422", async () => {
      const { leadId } = await seedLead();
      const id = (
        (await world.post("agentA", "/api/v1/visits", { leadId, scheduledAt: future() })).body as {
          data: { id: string };
        }
      ).data.id;
      const past = await world.put("agentA", `/api/v1/visits/${id}`, {
        scheduledAt: new Date(world.h.clock.now().getTime() - 1000).toISOString(),
      });
      expect(past.status).toBe(422);
      expect(fieldsOf(past)).toContain("scheduledAt");
      const before = (await activitiesOf(leadId)).length;
      const agent = await world.put("agentA", `/api/v1/visits/${id}`, {
        agentId: userId("adminA"),
      });
      expect(agent.status).toBe(200);
      expect((agent.body as { data: { agent: { id: string } } }).data.agent.id).toBe(
        userId("adminA"),
      );
      const none = await world.put("agentA", `/api/v1/visits/${id}`, { agentId: null });
      expect((none.body as { data: { agent: unknown } }).data.agent).toBeNull();
      expect((await activitiesOf(leadId)).length).toBe(before);
      expect(
        (await world.put("agentA", `/api/v1/visits/${id}`, { agentId: userId("agentB") })).status,
      ).toBe(422);
      expect((await world.put("agentA", `/api/v1/visits/${id}`, {})).status).toBe(422);
      expect(
        (
          await world.put("agentA", `/api/v1/visits/${id}`, {
            status: "completed",
            scheduledAt: future(),
          })
        ).status,
      ).toBe(422);
      expect(
        (await world.put("agentA", `/api/v1/visits/${id}`, { status: "scheduled" })).status,
      ).toBe(422);
    });

    it("una visita de otro tenant, inexistente o con id invalido responde el mismo 404 y no cambia", async () => {
      const foreignLead = await seedLead({ tenant: "b" });
      const foreignVisit = (
        await world.q<{ id: string }>(
          `INSERT INTO "Visit" ("tenantId","leadId","scheduledAt") VALUES ($1,$2,now() + interval '2 days') RETURNING "id"`,
          [world.tenantId.b, foreignLead.leadId],
        )
      )[0]!.id;
      const replies = await Promise.all(
        [foreignVisit, UNKNOWN_ID, "no-uuid"].map((id) =>
          world.put("ownerA", `/api/v1/visits/${id}`, { status: "canceled" }),
        ),
      );
      for (const res of replies) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual(replies[0]!.body);
      }
      expect(
        (
          await world.q<{ status: string }>(`SELECT "status" FROM "Visit" WHERE "id" = $1`, [
            foreignVisit,
          ])
        )[0]!.status,
      ).toBe("scheduled");
    });
  });
});
