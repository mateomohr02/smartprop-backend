import { randomUUID } from "node:crypto";
import request from "supertest";
import { mediaFolder } from "../../../src/modules/media/media.rules.js";
import {
  diffSnapshots,
  snapshotTenant,
  type IsolationWorld,
} from "../../../test-utils/isolation-world.js";
import type { CustomCase, PanelCase, RouteCase } from "../engine/cases.js";
import { tenantMarkers } from "../engine/routes-engine.js";

/**
 * Casos de aislamiento del modulo `media` (M3-04, SEC-01, F04): los medios de un inmueble, la firma de
 * subida restringida a la carpeta del tenant y el borrado en Cloudinary.
 *
 * - `sign` y `PUT :mediaId` son idempotentes: los cubre el caso `panel` generico (cada rol de A pide el
 *   recurso de B -> 404 igual al de un id inexistente, B intacto).
 * - `register`, `order` y `delete` no se pueden repetir con los mismos ids (duplicado, orden, borrado):
 *   usan un caso `custom` que arma los fixtures de cada llamada y verifica ademas lo propio de Cloudinary:
 *   no se consulta ni se destruye NADA que no sea de la carpeta del tenant de la sesion.
 */

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });
const base = (propertyId: string) => `/api/v1/properties/${propertyId}/media`;

const SIGN_BODY = { type: "image", contentType: "image/jpeg", sizeBytes: 5000 };

/** Inmueble y medio de A (propios) y de B (ajenos) para los parametros `:id` y `:mediaId`. */
const fixtures = (world: IsolationWorld) => ({
  id: { own: world.seed.a.propertyId, foreign: world.seed.b.propertyId },
  mediaId: { own: world.seed.a.mediaId, foreign: world.seed.b.mediaId },
});

export const MEDIA_SIGN_CASE: PanelCase = {
  kind: "panel",
  params: fixtures,
  body: SIGN_BODY,
  ownStatus: [200],
};

export const MEDIA_UPDATE_CASE: PanelCase = {
  kind: "panel",
  params: fixtures,
  body: { altByLocale: { es: "Texto alternativo de aislamiento" } },
  ownStatus: [200],
};

interface Reply {
  status: number;
  body: { message?: unknown; code?: unknown };
  text: string;
}

const shape = (reply: Reply): string =>
  JSON.stringify({ status: reply.status, message: reply.body.message, code: reply.body.code });

async function send(
  world: IsolationWorld,
  method: "post" | "put" | "delete",
  url: string,
  token: string,
  body?: object,
): Promise<Reply> {
  const req = request(world.app)[method](url).set(bearer(token));
  const res = body === undefined ? await req : await req.send(body);
  return { status: res.status, body: res.body as Reply["body"], text: res.text };
}

/** Archivo ya subido en Cloudinary (falso) dentro de la carpeta de un inmueble. */
function uploadTo(world: IsolationWorld, tenant: "a" | "b", propertyId: string): string {
  const publicId = `${mediaFolder(world.seed[tenant].id, propertyId)}/${randomUUID().replaceAll("-", "")}`;
  world.harness.mediaStorage.addResource({
    publicId,
    resourceType: "image",
    format: "jpg",
    bytes: 1000,
  });
  return publicId;
}

/** Medio extra de un inmueble (como `migrator`) para que el caso pueda borrarlo/reordenarlo. */
async function seedExtraMedia(
  world: IsolationWorld,
  tenant: "a" | "b",
  propertyId: string,
  position: number,
): Promise<string> {
  const cloudinaryId = `${mediaFolder(world.seed[tenant].id, propertyId)}/extra${String(position)}x${randomUUID().slice(0, 8)}`;
  const { rows } = await world.migrator.query<{ id: string }>(
    `INSERT INTO "PropertyMedia" ("tenantId","propertyId","type","cloudinaryId","position","altByLocale")
     VALUES ($1,$2,'image',$3,$4,'{"es":"Extra"}'::jsonb) RETURNING "id"`,
    [world.seed[tenant].id, propertyId, cloudinaryId, position],
  );
  return rows[0]!.id;
}

/** Cuerpo de A que contiene datos de B (ids o carpeta de B). */
function leaks(world: IsolationWorld, text: string): string[] {
  return tenantMarkers(world, "b").filter((marker) => text.includes(marker));
}

/** Comprobaciones comunes: lo propio funciona y nada de B cambio ni aparecio en lo que A recibio. */
async function finish(
  world: IsolationWorld,
  out: string[],
  beforeB: Awaited<ReturnType<typeof snapshotTenant>>,
  label: string,
): Promise<string[]> {
  const changed = diffSnapshots(beforeB, await snapshotTenant(world.migrator, world.seed.b.id));
  if (changed.length > 0) out.push(`${label}: el tenant B CAMBIO: ${changed.join(", ")}`);
  const storage = world.harness.mediaStorage;
  const foreignDestroyed = storage.destroyed.filter((d) => d.publicId.includes(world.seed.b.id));
  if (foreignDestroyed.length > 0) out.push(`${label}: se pidio destroy de un archivo de B`);
  return out;
}

const register: CustomCase = {
  kind: "custom",
  covers: ["SEC-01", "F04", "L02"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const storage = world.harness.mediaStorage;
    const token = world.panelToken("a", "owner");
    const a = world.seed.a;
    const b = world.seed.b;
    const beforeB = await snapshotTenant(world.migrator, b.id);

    // 1. Inmueble de B con el archivo de A: 404 igual al de un inmueble inexistente.
    const aFile = uploadTo(world, "a", a.propertyId);
    const bFile = uploadTo(world, "b", b.propertyId);
    const foreign = await send(world, "post", base(b.propertyId), token, {
      type: "image",
      cloudinaryId: bFile,
    });
    const missing = await send(world, "post", base(randomUUID()), token, {
      type: "image",
      cloudinaryId: bFile,
    });
    if (foreign.status !== 404)
      out.push(`registrar en un inmueble de B: respondio ${foreign.status}, se esperaba 404`);
    if (shape(foreign) !== shape(missing))
      out.push("registrar: el inmueble ajeno se distingue de uno inexistente");
    if (leaks(world, foreign.text).length > 0)
      out.push("registrar: la respuesta del 404 contiene datos de B");

    // 2. Inmueble PROPIO con un archivo de la carpeta de B (que existe en Cloudinary): rechazado sin consultar.
    for (const cloudinaryId of [bFile, `${mediaFolder(b.id, b.propertyId)}/../${a.propertyId}/x`]) {
      const stolen = await send(world, "post", base(a.propertyId), token, {
        type: "image",
        cloudinaryId,
      });
      if (stolen.status !== 422 && stolen.status !== 404) {
        out.push(
          `registrar un id de la carpeta de B en un inmueble de A: respondio ${stolen.status}, se esperaba 422`,
        );
      }
      if (leaks(world, stolen.text).length > 0)
        out.push("registrar: la respuesta del rechazo contiene datos de B");
    }
    if (storage.verified.some((v) => v.publicId.includes(b.id))) {
      out.push("registrar: se consulto a Cloudinary un archivo de la carpeta de B");
    }

    // 3. Control: lo propio funciona.
    const own = await send(world, "post", base(a.propertyId), token, {
      type: "image",
      cloudinaryId: aFile,
    });
    if (own.status !== 201)
      out.push(`registrar lo propio: respondio ${own.status}, se esperaba 201`);
    if (leaks(world, own.text).length > 0)
      out.push("registrar lo propio: la respuesta contiene datos de B");
    return finish(world, out, beforeB, "POST /properties/:id/media");
  },
};

const order: CustomCase = {
  kind: "custom",
  covers: ["SEC-01", "L02"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const token = world.panelToken("a", "agent");
    const a = world.seed.a;
    const b = world.seed.b;
    const extraA = await seedExtraMedia(world, "a", a.propertyId, 1);
    const beforeB = await snapshotTenant(world.migrator, b.id);

    const foreign = await send(world, "put", `${base(b.propertyId)}/order`, token, {
      mediaIds: [b.mediaId],
    });
    const missing = await send(world, "put", `${base(randomUUID())}/order`, token, {
      mediaIds: [b.mediaId],
    });
    if (foreign.status !== 404)
      out.push(`ordenar un inmueble de B: respondio ${foreign.status}, se esperaba 404`);
    if (shape(foreign) !== shape(missing))
      out.push("ordenar: el inmueble ajeno se distingue de uno inexistente");
    if (leaks(world, foreign.text).length > 0) out.push("ordenar: el 404 contiene datos de B");

    // Un medio de B en la lista de un inmueble de A: no se acepta (422) ni se toca.
    const mixed = await send(world, "put", `${base(a.propertyId)}/order`, token, {
      mediaIds: [extraA, b.mediaId],
    });
    if (mixed.status !== 422)
      out.push(`ordenar con un medio de B: respondio ${mixed.status}, se esperaba 422`);
    if (leaks(world, mixed.text).length > 0)
      out.push("ordenar con un medio de B: la respuesta contiene datos de B");

    const own = await send(world, "put", `${base(a.propertyId)}/order`, token, {
      mediaIds: [extraA, a.mediaId],
    });
    if (own.status !== 200) out.push(`ordenar lo propio: respondio ${own.status}, se esperaba 200`);
    if (leaks(world, own.text).length > 0)
      out.push("ordenar lo propio: la respuesta contiene datos de B");
    return finish(world, out, beforeB, "PUT /properties/:id/media/order");
  },
};

const remove: CustomCase = {
  kind: "custom",
  covers: ["SEC-01", "F04", "L02"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const storage = world.harness.mediaStorage;
    const token = world.panelToken("a", "owner");
    const a = world.seed.a;
    const b = world.seed.b;
    const extraA = await seedExtraMedia(world, "a", a.propertyId, 1);
    const beforeB = await snapshotTenant(world.migrator, b.id);

    const replies: Array<[string, Reply]> = [
      [
        "inmueble y medio de B",
        await send(world, "delete", `${base(b.propertyId)}/${b.mediaId}`, token),
      ],
      [
        "inmueble propio con medio de B",
        await send(world, "delete", `${base(a.propertyId)}/${b.mediaId}`, token),
      ],
      [
        "inmueble de B con medio propio",
        await send(world, "delete", `${base(b.propertyId)}/${extraA}`, token),
      ],
    ];
    const missing = await send(world, "delete", `${base(a.propertyId)}/${randomUUID()}`, token);
    for (const [label, reply] of replies) {
      if (reply.status !== 404)
        out.push(`borrar (${label}): respondio ${reply.status}, se esperaba 404`);
      if (shape(reply) !== shape(missing))
        out.push(`borrar (${label}): se distingue de un id inexistente`);
      if (leaks(world, reply.text).length > 0)
        out.push(`borrar (${label}): el 404 contiene datos de B`);
    }
    if (storage.destroyed.length > 0)
      out.push("borrar: se llamo a destroy ante un pedido que dio 404");

    const own = await send(world, "delete", `${base(a.propertyId)}/${extraA}`, token);
    if (own.status !== 200) out.push(`borrar lo propio: respondio ${own.status}, se esperaba 200`);
    if (leaks(world, own.text).length > 0)
      out.push("borrar lo propio: la respuesta contiene datos de B");
    return finish(world, out, beforeB, "DELETE /properties/:id/media/:mediaId");
  },
};

export const MEDIA_CASES: Record<string, RouteCase> = {
  "POST /api/v1/properties/:id/media/sign": MEDIA_SIGN_CASE,
  "POST /api/v1/properties/:id/media": register,
  "PUT /api/v1/properties/:id/media/order": order,
  "PUT /api/v1/properties/:id/media/:mediaId": MEDIA_UPDATE_CASE,
  "DELETE /api/v1/properties/:id/media/:mediaId": remove,
};
