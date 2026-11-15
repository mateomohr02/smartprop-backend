import { randomUUID } from "node:crypto";
import request from "supertest";
import { diffSnapshots, snapshotTenant } from "../../../test-utils/isolation-world.js";
import type { CustomCase, PanelCase } from "../engine/cases.js";
import { tenantMarkers } from "../engine/routes-engine.js";

/**
 * Cierre de la API del panel (M5-05/M6-05): `GET /session`, `GET /users/lookup` y `POST /utm-links` (SEC-01).
 * - `/session` devuelve solo lo de la sesion (ids propios y zona horaria): ningun dato de B.
 * - `/users/lookup` lista a los usuarios ACTIVOS de A por nombre; los nombres de B no aparecen.
 * - `/utm-links` lleva el id de la publicacion en el BODY (no en la ruta): caso propio. La publicacion de B responde
 *   404 identico al de un id inexistente, el link propio usa el dominio de A, y un `tenantId` de B en el body se ignora.
 */
const utmLinkCase: CustomCase = {
  kind: "custom",
  covers: ["SEC-01"],
  async run(world, route) {
    const out: string[] = [];
    const key = `${route.method.toUpperCase()} ${route.path}`;
    const token = world.panelToken("a", "agent");
    const post = (body: object, auth = true) => {
      const req = request(world.app).post(route.path);
      return (auth ? req.set("Authorization", `Bearer ${token}`) : req).send(body);
    };
    const own = { destination: { kind: "listing", listingId: world.seed.a.listingId } };
    const base = { ...own, placement: "instagram_bio" };

    if ((await post(base, false)).status !== 401) out.push(`${key}: sin token no respondio 401`);
    const beforeB = await snapshotTenant(world.migrator, world.seed.b.id);

    const ok = await post(base);
    if (ok.status !== 200)
      out.push(`${key}: la publicacion propia respondio ${ok.status}, se esperaba 200`);
    const url = String(ok.body?.data?.url ?? "");
    if (!url.startsWith(`https://${world.seed.a.domain}/`)) {
      out.push(`${key}: el link propio no usa el dominio de A: ${url}`);
    }
    const leaked = tenantMarkers(world, "b").filter((marker) => ok.text.includes(marker));
    if (leaked.length > 0)
      out.push(`${key}: la respuesta propia contiene datos de B: ${leaked.join(", ")}`);

    const foreign = await post({
      ...base,
      destination: { kind: "listing", listingId: world.seed.b.listingId },
    });
    const missing = await post({
      ...base,
      destination: { kind: "listing", listingId: randomUUID() },
    });
    const shape = (res: request.Response) =>
      JSON.stringify({ status: res.status, message: res.body?.message, code: res.body?.code });
    if (foreign.status !== 404) {
      out.push(
        `${key}: la publicacion de B respondio ${foreign.status}, se esperaba 404 (nunca 403)`,
      );
    }
    if (shape(foreign) !== shape(missing)) {
      out.push(`${key}: la publicacion de B se distingue de una inexistente`);
    }
    if (
      foreign.text.includes(world.seed.b.listingId) ||
      foreign.text.includes(world.seed.b.domain)
    ) {
      out.push(`${key}: la respuesta del 404 repite datos de B`);
    }

    // Un tenantId de B en el body no cambia el dominio ni la publicacion.
    const injected = await post({ ...base, tenantId: world.seed.b.id });
    if (!String(injected.body?.data?.url ?? "").startsWith(`https://${world.seed.a.domain}/`)) {
      out.push(`${key}: el body pudo fijar el tenant del link`);
    }

    const changed = diffSnapshots(beforeB, await snapshotTenant(world.migrator, world.seed.b.id));
    if (changed.length > 0)
      out.push(`${key}: el tenant B CAMBIO tras los requests de A: ${changed.join(", ")}`);
    return out;
  },
};

export const PANEL_CLOSURE_CASES: Record<string, PanelCase | CustomCase> = {
  "GET /api/v1/session": { kind: "panel", ownStatus: [200] },
  "GET /api/v1/users/lookup": {
    kind: "panel",
    ownStatus: [200],
    expectOwnMarkers: () => ["Usuario owner a"],
  },
  "POST /api/v1/utm-links": utmLinkCase,
};
