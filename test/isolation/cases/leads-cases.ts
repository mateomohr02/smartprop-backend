import { randomUUID } from "node:crypto";
import request from "supertest";
import { FAKE_TURNSTILE_TOKENS } from "../../../src/integrations/turnstile/index.js";
import {
  diffSnapshots,
  snapshotTenant,
  type IsolationWorld,
  type TenantKey,
} from "../../../test-utils/isolation-world.js";
import type {
  CustomCase,
  PanelCase,
  ParamFixtures,
  PublicCase,
  RouteCase,
} from "../engine/cases.js";
import { tenantMarkers } from "../engine/routes-engine.js";

/**
 * CASOS DE AISLAMIENTO DEL CRM DE LEADS (M5-02): SEC-01 (panel), SEC-02 (formulario publico firmado), SEC-11 y SEC-14
 * por el motor generico. Contacto, lead, actividad, consentimiento y visita son datos personales de tenant: un usuario
 * de A que pide el recurso de B recibe 404 identico al de un id inexistente (nunca 403), los listados no traen filas
 * de B, las escrituras sobre recursos de B responden 404 y dejan a B intacto. La siembra (`seed.ts`) da a cada tenant un
 * contacto, un lead, una consulta y una visita con textos unicos, que `tenantMarkers` busca como marcadores de fuga.
 *
 * Notas del motor: la llamada de control corre UNA VEZ POR ROL con los mismos ids propios, asi que una ruta que consume el
 * recurso (la transicion) acepta tambien 409 en los roles siguientes.
 */

type Row = { id: string };

/** Lead nuevo (con su contacto) de un tenant, creado como `migrator`: el caso lo consume. */
async function freshLead(world: IsolationWorld, tenant: TenantKey): Promise<string> {
  const tenantId = world.seed[tenant].id;
  const unique = randomUUID().slice(0, 8);
  const { rows: contact } = await world.migrator.query<Row>(
    `INSERT INTO "Contact" ("tenantId","name","emailNorm") VALUES ($1,$2,$3) RETURNING "id"`,
    [tenantId, `Persona fresca ${unique}`, `fresca-${unique}@example.com`],
  );
  const { rows: lead } = await world.migrator.query<Row>(
    `INSERT INTO "Lead" ("tenantId","contactId","source") VALUES ($1,$2,'form') RETURNING "id"`,
    [tenantId, contact[0]!.id],
  );
  return lead[0]!.id;
}

const seededLeads = (world: IsolationWorld): ParamFixtures => ({
  id: { own: world.seed.a.leadId, foreign: world.seed.b.leadId },
});

const freshLeads = async (world: IsolationWorld): Promise<ParamFixtures> => ({
  id: { own: await freshLead(world, "a"), foreign: await freshLead(world, "b") },
});

/** Fecha futura respecto del reloj de la suite (la API compara contra el reloj inyectado). */
const futureIso = (world: IsolationWorld, days = 5): string =>
  new Date(world.clock.now().getTime() + days * 86_400_000).toISOString();

/**
 * `POST /visits` no tiene el recurso en la URL sino en el body (`leadId`): caso propio. Con el token de A: (1) el lead
 * propio se acepta; (2) el lead de B responde 404 identico al de un id inexistente y B no cambia; (3) una publicacion o un
 * agente de B responden 422 y no se agenda nada; (4) `tenantId`, `id` y `status` del body se ignoran.
 */
const createVisitCase: CustomCase = {
  kind: "custom",
  covers: ["SEC-01"],
  async run(world, route) {
    const out: string[] = [];
    const key = `${route.method.toUpperCase()} ${route.path}`;
    const token = world.panelToken("a", "owner");
    const post = (body: object, auth = true) => {
      const req = request(world.app).post(route.path);
      return (auth ? req.set("Authorization", `Bearer ${token}`) : req).send(body);
    };
    const base = { scheduledAt: futureIso(world) };

    if ((await post({ ...base, leadId: world.seed.a.leadId }, false)).status !== 401) {
      out.push(`${key}: sin token no respondio 401`);
    }
    const beforeB = await snapshotTenant(world.migrator, world.seed.b.id);

    const ok = await post({ ...base, leadId: world.seed.a.leadId });
    if (ok.status !== 201)
      out.push(`${key}: el lead propio respondio ${ok.status}, se esperaba 201`);
    const leaked = tenantMarkers(world, "b").filter((marker) => ok.text.includes(marker));
    if (leaked.length > 0)
      out.push(`${key}: la respuesta propia contiene datos de B: ${leaked.join(", ")}`);

    const foreign = await post({ ...base, leadId: world.seed.b.leadId });
    const missing = await post({ ...base, leadId: randomUUID() });
    const shape = (res: request.Response) =>
      JSON.stringify({ status: res.status, message: res.body?.message, code: res.body?.code });
    if (foreign.status !== 404) {
      out.push(`${key}: lead de B respondio ${foreign.status}, se esperaba 404 (nunca 403)`);
    }
    if (shape(foreign) !== shape(missing)) {
      out.push(`${key}: el lead de B se distingue de uno inexistente`);
    }
    if (foreign.text.includes(world.seed.b.leadId)) {
      out.push(`${key}: la respuesta repite el id del lead de B`);
    }

    // Publicacion o agente de B sobre un lead propio: 422 igual al de un id inexistente (sin oraculo) y no se agenda nada.
    for (const [field, foreignId] of [
      ["listingId", world.seed.b.listingId],
      ["agentId", world.seed.b.agentId],
    ] as const) {
      const crossed = await post({ ...base, leadId: world.seed.a.leadId, [field]: foreignId });
      const unknown = await post({ ...base, leadId: world.seed.a.leadId, [field]: randomUUID() });
      if (crossed.status !== 422) {
        out.push(`${key}: ${field} de B respondio ${crossed.status}, se esperaba 422`);
      }
      if (shape(crossed) !== shape(unknown)) {
        out.push(`${key}: ${field} de B se distingue de uno inexistente`);
      }
      if (crossed.text.includes(foreignId))
        out.push(`${key}: la respuesta repite el ${field} de B`);
    }

    // Un tenantId de B en el body no mueve el recurso a B.
    const injected = await post({
      ...base,
      leadId: world.seed.a.leadId,
      tenantId: world.seed.b.id,
      id: randomUUID(),
      status: "completed",
    });
    if (injected.status === 201) {
      const { rows } = await world.migrator.query<{ tenantId: string; status: string }>(
        `SELECT "tenantId","status" FROM "Visit" WHERE "id" = $1`,
        [injected.body?.data?.id],
      );
      if (rows[0]?.tenantId !== world.seed.a.id || rows[0]?.status !== "scheduled") {
        out.push(`${key}: el body pudo fijar el tenant o el estado de la visita`);
      }
    }

    const changed = diffSnapshots(beforeB, await snapshotTenant(world.migrator, world.seed.b.id));
    if (changed.length > 0)
      out.push(`${key}: el tenant B CAMBIO tras los requests de A: ${changed.join(", ")}`);
    return out;
  },
};

/** Cuerpo valido del formulario del sitio (`PublicLeadRequestSchema`); el token es el valido del Turnstile FALSO. */
const PUBLIC_LEAD_BODY = {
  name: "Visitante de Aislamiento",
  email: "visitante-aislamiento@example.com",
  message: "Consulta de aislamiento",
  locale: "es",
  consent: true,
  consentTextVersion: 1,
  turnstileToken: FAKE_TURNSTILE_TOKENS.valid,
};

const publicLeadCase: PublicCase = {
  kind: "public",
  body: PUBLIC_LEAD_BODY,
  // El formulario exige la IP del visitante firmada.
  clientIp: "203.0.113.9",
  ownStatus: [201],
  // Lo que A manda no debe devolver nada de B (la respuesta del formulario ni siquiera trae datos propios).
  forbidMarkers: (world) => [
    world.seed.b.contactName,
    world.seed.b.contactEmail,
    world.seed.b.leadMessage,
  ],
};

const panel = (extra: Omit<PanelCase, "kind">): PanelCase => ({ kind: "panel", ...extra });

export const LEADS_CASES: Record<string, RouteCase> = {
  // Listados: la fila propia aparece (control no vacuo) y ninguna de B (sus nombres y mensajes son marcadores).
  "GET /api/v1/leads": panel({ expectOwnMarkers: (world) => [world.seed.a.contactName] }),
  "GET /api/v1/visits": panel({ expectOwnMarkers: (world) => [world.seed.a.visitId] }),
  "POST /api/v1/leads": panel({
    body: { name: "Pedro Aislamiento", phone: "0343 15 777 8899", source: "manual_phone" },
    ownStatus: [201],
  }),
  "GET /api/v1/leads/:id": panel({ params: (world) => seededLeads(world) }),
  "PUT /api/v1/leads/:id": panel({
    params: (world) => seededLeads(world),
    body: { listingId: null },
    ownStatus: [200],
  }),
  // new -> contacted: el primer rol lo logra; los siguientes reciben 409 (ya esta contactado).
  "POST /api/v1/leads/:id/transition": panel({
    params: freshLeads,
    body: { to: "contacted" },
    ownStatus: [200, 409],
  }),
  "POST /api/v1/leads/:id/activities": panel({
    params: (world) => seededLeads(world),
    body: { type: "note", body: "Nota de aislamiento" },
    ownStatus: [201],
  }),
  "POST /api/v1/visits": createVisitCase,
  "PUT /api/v1/visits/:id": panel({
    params: (world) => ({ id: { own: world.seed.a.visitId, foreign: world.seed.b.visitId } }),
    body: { agentId: null },
    ownStatus: [200],
  }),
  "POST /api/v1/public/leads": publicLeadCase,
};
