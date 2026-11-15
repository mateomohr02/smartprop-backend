import request from "supertest";
import { diffSnapshots, snapshotTenant } from "../../../test-utils/isolation-world.js";
import type { AdminCase, CustomCase, RouteCase } from "../engine/cases.js";
import { tenantMarkers } from "../engine/routes-engine.js";

/**
 * EXPORTACION A PEDIDO (M8-04, D24): SEC-01/SEC-11 con las rutas REALES del backoffice. El superadmin solicita la exportacion
 * de UN tenant, consulta el estado y pide la URL firmada; nunca recibe datos del tenant por la API (solo metadatos y la URL).
 *  - `POST /admin/tenants/:id/export`: crea el pedido y su job SOLO para el tenant de la ruta (A); B no cambia.
 *  - `GET .../exports/:exportId` y `POST .../download` (D25: lleva el codigo 2FA del superadmin): el pedido de B por la ruta de
 *    A (y al reves) responde 404 identico al de un id inexistente (caso propio; el 404 se resuelve ANTES de mirar el codigo).
 */
const forbidB = (world: Parameters<NonNullable<AdminCase["forbidMarkers"]>>[0]): string[] =>
  tenantMarkers(world, "b");

const crossTenantCase: CustomCase = {
  kind: "custom",
  covers: ["SEC-01", "SEC-11"],
  async run(world, route) {
    const out: string[] = [];
    const key = `${route.method.toUpperCase()} ${route.path}`;
    const token = world.superadminToken();
    const isDownload = route.path.endsWith("/download");
    const get = (path: string) => {
      const call = isDownload ? request(world.app).post(path) : request(world.app).get(path);
      const withAuth = call.set("Authorization", `Bearer ${token}`);
      return isDownload ? withAuth.send({ code: world.superadminTotp() }) : withAuth;
    };
    const base = (tenantId: string, exportId: string) =>
      route.path.replace(":id", tenantId).replace(":exportId", exportId);
    if (isDownload) {
      // El pedido sembrado de A ya tiene las 3 descargas (no bloquea la solicitud de otro): se deja descargable y sin otros
      // pedidos activos de A (el indice unico parcial admite uno solo).
      await world.migrator.query(`DELETE FROM "DataExport" WHERE "tenantId" = $1 AND "id" <> $2`, [
        world.seed.a.id,
        world.seed.a.exportId,
      ]);
      await world.migrator.query(`UPDATE "DataExport" SET "downloadCount" = 0 WHERE "id" = $1`, [
        world.seed.a.exportId,
      ]);
    }
    const beforeB = await snapshotTenant(world.migrator, world.seed.b.id);

    const own = await get(base(world.seed.a.id, world.seed.a.exportId));
    if (own.status !== 200)
      out.push(`${key}: el pedido propio respondio ${own.status}, se esperaba 200`);
    for (const marker of tenantMarkers(world, "b")) {
      if (own.text.includes(marker))
        out.push(`${key}: la respuesta propia contiene datos de B: ${marker}`);
    }
    if (route.path.endsWith("/download") && !own.text.includes("https://exports.example.test/")) {
      out.push(`${key}: la descarga propia no trae la URL firmada`);
    }

    const missing = await get(base(world.seed.a.id, "00000000-0000-4000-8000-00000000dead"));
    const shape = (res: request.Response) =>
      JSON.stringify({ status: res.status, message: res.body?.message, code: res.body?.code });
    // El pedido de B por la ruta de A, y el de A por la ruta de B: 404 identico al de un id inexistente.
    for (const [tenant, exportId] of [
      [world.seed.a.id, world.seed.b.exportId],
      [world.seed.b.id, world.seed.a.exportId],
    ] as const) {
      const res = await get(base(tenant, exportId));
      if (res.status !== 404)
        out.push(`${key}: un pedido ajeno respondio ${res.status}, se esperaba 404`);
      if (shape(res) !== shape(missing))
        out.push(`${key}: un pedido ajeno se distingue de uno inexistente`);
      if (res.text.includes(world.seed.b.exportKey) || res.text.includes(world.seed.a.exportKey)) {
        out.push(`${key}: la respuesta 404 repite la clave de un archivo`);
      }
    }
    const unknownTenant = await get(
      base("00000000-0000-4000-8000-00000000dead", world.seed.a.exportId),
    );
    if (unknownTenant.status !== 404)
      out.push(`${key}: un tenant inexistente respondio ${unknownTenant.status}`);
    const changed = diffSnapshots(beforeB, await snapshotTenant(world.migrator, world.seed.b.id));
    if (changed.length > 0) out.push(`${key}: el tenant B CAMBIO: ${changed.join(", ")}`);
    if (isDownload) {
      await world.migrator.query(`UPDATE "DataExport" SET "downloadCount" = 3 WHERE "id" = $1`, [
        world.seed.a.exportId,
      ]);
    }
    return out;
  },
};

export const EXPORT_CASES: Record<string, RouteCase> = {
  "POST /api/v1/admin/tenants/:id/export": {
    kind: "admin",
    params: (world) => ({ id: world.seed.a.id }),
    body: { datasets: ["properties", "leads"] },
    ownStatus: [202],
    expectMarkers: () => ["requested"],
    forbidMarkers: forbidB,
    mayChange: ["DataExport", "OutboxJob"],
  } satisfies AdminCase,
  // M9: el listado del tenant de la ruta (A): trae el pedido sembrado de A y nada de B (ni su id, ni su clave de archivo).
  "GET /api/v1/admin/tenants/:id/exports": {
    kind: "admin",
    params: (world) => ({ id: world.seed.a.id }),
    ownStatus: [200],
    expectMarkers: (world) => [world.seed.a.exportId],
    forbidMarkers: (world) => [...forbidB(world), world.seed.b.exportId, world.seed.b.exportKey],
  } satisfies AdminCase,
  "GET /api/v1/admin/tenants/:id/exports/:exportId": crossTenantCase,
  "POST /api/v1/admin/tenants/:id/exports/:exportId/download": crossTenantCase,
};
