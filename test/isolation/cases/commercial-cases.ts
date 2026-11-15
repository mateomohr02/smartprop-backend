import { randomInt, randomUUID } from "node:crypto";
import { FAKE_TURNSTILE_TOKENS } from "../../../src/integrations/turnstile/index.js";
import { CLIENT_IP_HEADERS, signClientIp } from "../../../src/shared/http/client-ip.js";
import {
  diffSnapshots,
  ISO_SERVER_SECRET,
  snapshotTenant,
  type IsolationWorld,
} from "../../../test-utils/isolation-world.js";
import type { AdminCase, CustomCase, RouteCase } from "../engine/cases.js";
import { call, scan, tenantMarkers } from "../engine/routes-engine.js";

/**
 * CONTACTO COMERCIAL (M10-02): la tabla `CommercialInquiry` es GLOBAL (sin tenant) y la manejan solo el sitio comercial (ruta
 * `commercial`) y el superadmin (rutas `admin`). Casos de la suite generada desde el registro:
 *  - admin: el superadmin con 2FA ve y gestiona las consultas (control no vacuo) sin tocar ningun dato de un tenant, y NINGUN dato
 *    personal de usuarios o tokens de un tenant aparece en las respuestas; un usuario de tenant no entra (lo prueba el motor);
 *  - comercial: sin la IP firmada por el servidor de SmartProp es 401, la firma HMAC de UN SITIO DE TENANT no la reemplaza, un
 *    `tenantId` en el cuerpo se rechaza y un envio valido no cambia nada de A ni de B.
 * Que ninguna ruta de tenant lea la tabla lo prueba `commercial.iso.test.ts` (escaneo del codigo).
 */

const PII = {
  name: "Persona Comercial Iso",
  email: "persona-comercial-iso@example.com",
  message: "Mensaje reservado de una consulta comercial de aislamiento.",
} as const;

/** Siembra una consulta como `system` (el unico rol que inserta) y la deja en el estado pedido. */
export async function seedInquiry(
  world: IsolationWorld,
  state: "unread" | "archived" = "unread",
): Promise<string> {
  const id = randomUUID();
  const m = world.migrator;
  await m.query("BEGIN");
  try {
    await m.query(`SELECT set_config('app.role', 'system', true)`);
    await m.query(
      `INSERT INTO "CommercialInquiry" ("id","name","email","message","consentTextVersion") VALUES ($1,$2,$3,$4,1)`,
      [id, PII.name, PII.email, PII.message],
    );
    await m.query("COMMIT");
    if (state === "archived") {
      await m.query("BEGIN");
      await m.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await m.query(
        `UPDATE "CommercialInquiry" SET "readAt" = now(), "archivedAt" = now() WHERE "id" = $1`,
        [id],
      );
      await m.query("COMMIT");
    }
  } catch (error) {
    await m.query("ROLLBACK");
    throw error;
  }
  return id;
}

const adminCase = (extra: Partial<AdminCase> = {}): AdminCase => ({
  kind: "admin",
  ownStatus: [200],
  ...extra,
});

const withInquiry =
  (state: "unread" | "archived" = "unread") =>
  async (world: IsolationWorld): Promise<Record<string, string>> => ({
    id: await seedInquiry(world, state),
  });

const PATH = "/api/v1/public/commercial-inquiries";

const publicCase: CustomCase = {
  kind: "custom",
  covers: ["SEC-02", "SEC-11"],
  async run(world, route) {
    const out: string[] = [];
    const key = `${route.method.toUpperCase()} ${route.path}`;
    const ip = `198.51.100.${String(randomInt(1, 250))}`;
    const body = {
      name: "Visitante comercial",
      email: `visitante-${randomUUID().slice(0, 8)}@example.com`,
      message: "Quiero conocer SmartProp para mi inmobiliaria.",
      consent: true,
      consentTextVersion: 1,
      turnstileToken: FAKE_TURNSTILE_TOKENS.valid,
    };
    const send = (payload: object, headers: Record<string, string>) =>
      call(world.app, "post", PATH, { headers, body: JSON.stringify(payload) });
    const ts = Math.floor(world.clock.now().getTime() / 1000);
    const signedIp = (secret: string): Record<string, string> => ({
      [CLIENT_IP_HEADERS.ip]: ip,
      [CLIENT_IP_HEADERS.ts]: String(ts),
      [CLIENT_IP_HEADERS.sig]: signClientIp(secret, ip, ts),
    });
    const forbidden = [...tenantMarkers(world, "a"), ...tenantMarkers(world, "b")];
    const before = {
      a: await snapshotTenant(world.migrator, world.seed.a.id),
      b: await snapshotTenant(world.migrator, world.seed.b.id),
    };

    // Sin firma del servidor, con una clave ajena, y con la firma HMAC de un SITIO DE TENANT (no autentica este endpoint).
    const siteHeaders = world.signedHeaders({
      method: "POST",
      url: PATH,
      declaredTenantId: world.seed.a.id,
      signWith: "a",
      body: JSON.stringify(body),
      clientIp: ip,
    });
    for (const [label, headers] of [
      ["sin firma", {}],
      ["clave ajena", signedIp("otra-clave-otra-clave-otra-clave-xx")],
      ["firma HMAC de un sitio de tenant", siteHeaders],
    ] as const) {
      const reply = await send(body, { ...headers });
      if (reply.status !== 401)
        out.push(`${key} · ${label}: respondio ${reply.status}, se esperaba 401`);
      scan(`${key} · ${label}`, reply.text, forbidden, out);
    }

    // Con la firma del servidor: un tenantId en el cuerpo se rechaza (la tabla no tiene tenant).
    const injected = await send(
      { ...body, tenantId: world.seed.b.id },
      signedIp(ISO_SERVER_SECRET),
    );
    if (injected.status !== 422)
      out.push(`${key} · tenantId en el body: respondio ${injected.status}, se esperaba 422`);

    // Un envio valido se guarda SIN tenant y no cambia nada de ningun tenant.
    const ok = await send(body, signedIp(ISO_SERVER_SECRET));
    if (ok.status !== 201)
      out.push(`${key} · envio valido: respondio ${ok.status}, se esperaba 201`);
    scan(`${key} · envio valido`, ok.text, forbidden, out);
    const { rows } = await world.migrator.query<{ n: string }>(
      `SELECT count(*)::text AS n FROM "CommercialInquiry" WHERE "email" = $1`,
      [body.email],
    );
    if (rows[0]?.n !== "1") out.push(`${key}: la consulta valida no se guardo exactamente una vez`);
    for (const tenant of ["a", "b"] as const) {
      const changed = diffSnapshots(
        before[tenant],
        await snapshotTenant(world.migrator, world.seed[tenant].id),
      );
      if (changed.length > 0) {
        out.push(`${key}: el tenant ${tenant.toUpperCase()} CAMBIO: ${changed.join(", ")}`);
      }
    }
    return out;
  },
};

export const COMMERCIAL_CASES: Record<string, RouteCase> = {
  "POST /api/v1/public/commercial-inquiries": publicCase,
  "GET /api/v1/admin/commercial-inquiries": adminCase({
    params: async (world) => {
      await seedInquiry(world);
      return {};
    },
    forbidMarkers: () => [PII.name, PII.email, PII.message],
  }),
  "GET /api/v1/admin/commercial-inquiries/:id": adminCase({
    params: withInquiry(),
    expectMarkers: () => [PII.name, PII.email],
  }),
  "POST /api/v1/admin/commercial-inquiries/:id/read": adminCase({
    params: withInquiry(),
    body: {},
  }),
  "POST /api/v1/admin/commercial-inquiries/:id/archive": adminCase({
    params: withInquiry(),
    body: { note: "Archivada por la suite de aislamiento" },
  }),
  "POST /api/v1/admin/commercial-inquiries/:id/unarchive": adminCase({
    params: withInquiry("archived"),
    body: {},
  }),
};
