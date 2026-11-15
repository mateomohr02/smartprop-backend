import { randomUUID } from "node:crypto";
import type { Express } from "express";
import request from "supertest";
import {
  PANEL_ROLES,
  type HttpMethod,
  type RouteMeta,
} from "../../../src/shared/http/route-registry.js";
import {
  diffSnapshots,
  snapshotTenant,
  type IsolationWorld,
  type TenantKey,
} from "../../../test-utils/isolation-world.js";
import {
  routeKey,
  type AdminCase,
  type CoverageProblem,
  type CustomCase,
  type PanelCase,
  type ParamFixtures,
  type PublicCase,
  type RouteCase,
  type RouteExemption,
  type WebhookCase,
} from "./cases.js";

/* ------------------------------------------------------------------------------------------------
 * Cobertura: una ruta sin caso ni exencion hace fallar la suite
 * ---------------------------------------------------------------------------------------------- */

const KINDS_BY_SURFACE: Record<RouteMeta["surface"], readonly RouteCase["kind"][]> = {
  panel: ["panel", "custom"],
  admin: ["admin", "custom"],
  public: ["public", "custom"],
  auth: ["custom"],
  webhook: ["webhook", "custom"],
  commercial: ["custom"],
  internal: ["custom"],
};

const COVERAGE_FILES =
  "test/isolation/cases/route-cases.ts (caso) o test/isolation/cases/route-exemptions.ts (exencion con motivo, revisada por un humano)";

/** Problemas de cobertura entre las rutas registradas y los registros de casos y exenciones. */
export function auditCoverage(
  routes: readonly RouteMeta[],
  cases: Readonly<Record<string, RouteCase>>,
  exemptions: Readonly<Record<string, RouteExemption>>,
): CoverageProblem[] {
  const problems: CoverageProblem[] = [];
  const keys = new Set(routes.map(routeKey));

  for (const route of routes) {
    const key = routeKey(route);
    const entryCase = cases[key];
    const exemption = exemptions[key];
    if (!entryCase && !exemption) {
      const hint =
        route.surface === "panel" && route.resources.length > 0
          ? `Es una ruta de panel con recurso(s) ${route.resources.map((r) => `:${r.param} (${r.model})`).join(", ")}: agregue un caso 'panel' con los ids de A y de B.`
          : route.surface === "public"
            ? "Es una ruta publica: agregue un caso 'public' (SEC-02 se prueba solo, pero el caso fija el body y los ids)."
            : "Agregue el caso que corresponda a su superficie.";
      problems.push({
        key,
        message: `Ruta SIN cobertura de aislamiento: ${key} [${route.surface}]. ${hint} Edite ${COVERAGE_FILES}.`,
      });
      continue;
    }
    if (entryCase && exemption) {
      problems.push({ key, message: `${key} esta a la vez en los casos y en las exenciones.` });
    }
    if (exemption) {
      if (exemption.reason.trim().length < 20) {
        problems.push({
          key,
          message: `La exencion de ${key} necesita un motivo de al menos 20 caracteres.`,
        });
      }
      if (route.resources.length > 0 || route.lists) {
        problems.push({
          key,
          message: `${key} maneja recursos de tenant (resource/lists): no se puede eximir, necesita un caso.`,
        });
      }
    }
    if (entryCase && !KINDS_BY_SURFACE[route.surface].includes(entryCase.kind)) {
      problems.push({
        key,
        message: `El caso de ${key} es '${entryCase.kind}' pero la ruta es de superficie '${route.surface}' (admite: ${KINDS_BY_SURFACE[route.surface].join(", ")}).`,
      });
    }
  }
  for (const key of [...Object.keys(cases), ...Object.keys(exemptions)]) {
    if (!keys.has(key)) {
      problems.push({
        key,
        message: `Entrada huerfana: '${key}' ya no existe en el registro de rutas. Eliminela de ${COVERAGE_FILES}.`,
      });
    }
  }
  return problems;
}

/* ------------------------------------------------------------------------------------------------
 * HTTP y marcadores
 * ---------------------------------------------------------------------------------------------- */

export interface Reply {
  status: number;
  text: string;
  message: unknown;
  code: unknown;
}

const BODY_METHODS: readonly HttpMethod[] = ["post", "put", "patch", "delete"];

export function fillPath(path: string, values: Record<string, string>): string {
  return path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, (_all, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`falta el valor del parametro :${name} en ${path}`);
    return value;
  });
}

function withQuery(path: string, query?: Record<string, string>): string {
  if (!query || Object.keys(query).length === 0) return path;
  return `${path}?${new URLSearchParams(query).toString()}`;
}

export async function call(
  app: Express,
  method: HttpMethod,
  url: string,
  options: { headers?: Record<string, string>; body?: string } = {},
): Promise<Reply> {
  let req = request(app)[method](url);
  for (const [name, value] of Object.entries(options.headers ?? {})) req = req.set(name, value);
  if (options.body !== undefined) req = req.set("Content-Type", "application/json");
  const res = options.body !== undefined ? await req.send(options.body) : await req;
  const json = res.body as { message?: unknown; code?: unknown } | undefined;
  return {
    status: res.status,
    text: res.text ?? "",
    message: json?.message,
    code: json?.code,
  };
}

const bearer = (token: string): Record<string, string> => ({ Authorization: `Bearer ${token}` });

/** Textos que identifican los datos de un tenant (ids, emails, nombres, hashes, slug). Largos: sin falsos positivos. */
export function tenantMarkers(world: IsolationWorld, key: TenantKey): string[] {
  const tenant = world.seed[key];
  // Claves del tenant sembrado cuyo valor A y B comparten A PROPOSITO (el slug de la traduccion sembrada es
  // unico por tenant + idioma, no global): no identifican a ninguno y serian falsos positivos en las
  // respuestas propias. Se excluyen SOLO estas claves, por nombre: un valor repetido por error en otra clave
  // (un id, un email) sigue detectandose como fuga.
  // Idem el plan y la clave de feature sembrados (M8-02): son del CATALOGO publico de planes (`GET /billing/plans` los lista
  // para todos), no un dato del tenant; los ids de la suscripcion y del proveedor SI lo son y se siguen buscando.
  const sharedByDesign: ReadonlySet<string> = new Set([
    "translationSlug",
    "planSlug",
    "tenantFeatureKey",
  ]);
  const values = [
    ...Object.entries(tenant)
      .filter(([name]) => !sharedByDesign.has(name))
      .map(([, value]) => value),
    world.adminIds[key],
    world.adminEmails[key],
    `Usuario owner ${key}`,
    `Usuario agent ${key}`,
    `Usuario admin ${key}`,
    `invitado-${key}@example.com`,
    `Invitado ${key}`,
  ];
  return [...new Set(values.filter((value) => value.length >= 8))];
}

/** Datos de usuarios y tokens de AMBOS tenants: el backoffice no debe devolverlos (SEC-11/SEC-15). */
export function userDataMarkers(world: IsolationWorld): string[] {
  const markers: string[] = [];
  for (const key of ["a", "b"] as const) {
    const t = world.seed[key];
    markers.push(
      t.ownerEmail,
      t.agentEmail,
      world.adminEmails[key],
      t.refreshTokenHash,
      t.invitationHash,
      t.resetHash,
      `Usuario owner ${key}`,
      `Usuario agent ${key}`,
      `invitado-${key}@example.com`,
    );
  }
  return markers;
}

export function scan(label: string, text: string, markers: readonly string[], out: string[]): void {
  const leaked = markers.filter((marker) => text.includes(marker));
  if (leaked.length > 0) {
    out.push(`${label}: la respuesta contiene datos que no le corresponden: ${leaked.join(", ")}`);
  }
}

export const shape = (reply: Reply): string =>
  JSON.stringify({ status: reply.status, message: reply.message, code: reply.code });

const fmt = (statuses: readonly number[]): string => statuses.join(" o ");
const DEFAULT_OWN_STATUS: readonly number[] = [200, 201, 204];

function randomIds(route: RouteMeta): Record<string, string> {
  const values: Record<string, string> = {};
  for (const match of route.path.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)) {
    values[match[1]!] = randomUUID();
  }
  return values;
}

/* ------------------------------------------------------------------------------------------------
 * Comprobaciones genericas (sin fixtures) de panel y admin
 * ---------------------------------------------------------------------------------------------- */

async function authChecks(
  world: IsolationWorld,
  app: Express,
  route: RouteMeta,
  out: string[],
): Promise<void> {
  const key = routeKey(route);
  const url = fillPath(route.path, randomIds(route));
  const body = BODY_METHODS.includes(route.method) ? "{}" : undefined;
  const expect401 = async (label: string, headers: Record<string, string>) => {
    const reply = await call(app, route.method, url, { headers, ...(body ? { body } : {}) });
    if (reply.status !== 401)
      out.push(`${key} · ${label}: respondio ${reply.status}, se esperaba 401`);
  };
  await expect401("sin token", {});
  await expect401("token invalido", bearer("aaaa.bbbb.cccc"));

  if (route.surface === "panel") {
    // El token de superadmin no sirve en el panel (audiencia equivocada).
    const wrong = await call(app, route.method, url, {
      headers: bearer(world.superadminToken()),
      ...(body ? { body } : {}),
    });
    if (wrong.status !== 403) {
      out.push(
        `${key} · token de superadmin en el panel: respondio ${wrong.status}, se esperaba 403`,
      );
    }
    // Token de un usuario de A con el tenant de B en el claim: la revalidacion lo rechaza (401).
    const before = await snapshotTenant(world.migrator, world.seed.b.id);
    const forged = await call(app, route.method, url, {
      headers: bearer(world.forgedTenantToken("a", "b")),
      ...(body ? { body } : {}),
    });
    if (forged.status !== 401) {
      out.push(`${key} · token de A con tid de B: respondio ${forged.status}, se esperaba 401`);
    }
    scan(`${key} · token de A con tid de B`, forged.text, tenantMarkers(world, "b"), out);
    const changed = diffSnapshots(before, await snapshotTenant(world.migrator, world.seed.b.id));
    if (changed.length > 0) out.push(`${key} · token manipulado: B cambio: ${changed.join(", ")}`);
    // SEC-04: un rol que la ruta no permite recibe 403.
    for (const role of PANEL_ROLES.filter((r) => !route.roles.includes(r)) as (
      "owner" | "admin" | "agent"
    )[]) {
      const denied = await call(app, route.method, url, {
        headers: bearer(world.panelToken("a", role)),
        ...(body ? { body } : {}),
      });
      if (denied.status !== 403) {
        out.push(`${key} · rol ${role} no permitido: respondio ${denied.status}, se esperaba 403`);
      }
    }
  } else {
    const wrong = await call(app, route.method, url, {
      headers: bearer(world.panelToken("a", "owner")),
      ...(body ? { body } : {}),
    });
    if (wrong.status !== 403) {
      out.push(`${key} · token de un tenant en /admin: respondio ${wrong.status}, se esperaba 403`);
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * SEC-01 · panel
 * ---------------------------------------------------------------------------------------------- */

export async function runPanelCase(
  world: IsolationWorld,
  app: Express,
  route: RouteMeta,
  entry: PanelCase,
): Promise<string[]> {
  const out: string[] = [];
  const key = routeKey(route);
  const fixtures: ParamFixtures = (await entry.params?.(world)) ?? {};
  for (const resource of route.resources) {
    if (!fixtures[resource.param]) {
      return [`${key}: el caso no define ids para :${resource.param} (${resource.model})`];
    }
  }
  const ownValues = Object.fromEntries(
    Object.entries(fixtures).map(([name, ids]) => [name, ids.own]),
  );
  const markersB = [
    ...tenantMarkers(world, "b"),
    ...Object.values(fixtures).map((ids) => ids.foreign),
  ];
  const bodyText = entry.body === undefined ? undefined : JSON.stringify(entry.body);
  const sendBody = BODY_METHODS.includes(route.method) ? (bodyText ?? "{}") : undefined;
  const bodyOption = sendBody === undefined ? {} : { body: sendBody };
  const beforeB = await snapshotTenant(world.migrator, world.seed.b.id);

  await authChecks(world, app, route, out);

  for (const role of route.roles as ("owner" | "admin" | "agent")[]) {
    const headers = bearer(world.panelToken("a", role));
    const label = `${key} [${role} de A]`;

    // 1. Cada recurso de B, uno por vez, con ids propios en los demas parametros.
    for (const resource of route.resources) {
      const foreignUrl = withQuery(
        fillPath(route.path, { ...ownValues, [resource.param]: fixtures[resource.param]!.foreign }),
        entry.query,
      );
      const foreign = await call(app, route.method, foreignUrl, { headers, ...bodyOption });
      if (foreign.status !== 404) {
        out.push(
          `${label} :${resource.param}=${resource.model} de B: respondio ${foreign.status}, se esperaba 404 (nunca 403: revelaria que existe)`,
        );
      }
      scan(`${label} :${resource.param} de B`, foreign.text, markersB, out);

      // Indistinguible de un ID que no existe.
      const missingUrl = withQuery(
        fillPath(route.path, { ...ownValues, [resource.param]: randomUUID() }),
        entry.query,
      );
      const missing = await call(app, route.method, missingUrl, { headers, ...bodyOption });
      if (shape(foreign) !== shape(missing)) {
        out.push(
          `${label} :${resource.param}: el recurso ajeno se distingue de uno inexistente (${shape(foreign)} vs ${shape(missing)})`,
        );
      }
    }

    // 2. Llamada de control con ids propios (y tenant de B inyectado por header y query: se ignora).
    if (route.resources.length > 0 || route.method !== "get" || route.lists) {
      const ownUrl = withQuery(fillPath(route.path, ownValues), {
        ...entry.query,
        tenantId: world.seed.b.id,
      });
      const own = await call(app, route.method, ownUrl, {
        headers: {
          ...headers,
          "x-tenant-id": world.seed.b.id,
          "x-sp-tenant-id": world.seed.b.id,
        },
        ...bodyOption,
      });
      const accepted = entry.ownStatus ?? DEFAULT_OWN_STATUS;
      if (!accepted.includes(own.status)) {
        out.push(
          `${label} control con ids propios: respondio ${own.status}, se esperaba ${fmt(accepted)} (la ruta no funciona o el caso esta mal armado)`,
        );
      }
      scan(`${label} control propio`, own.text, markersB, out);
      for (const marker of entry.expectOwnMarkers?.(world) ?? []) {
        if (!own.text.includes(marker)) {
          out.push(
            `${label} listado: no devolvio ${marker} (una fila propia); el control es vacuo`,
          );
        }
      }
    }

    // 3. tenantId en el body: se ignora o se rechaza, nunca se obedece.
    if (sendBody !== undefined && entry.body && typeof entry.body === "object") {
      const injected = await call(
        app,
        route.method,
        withQuery(fillPath(route.path, ownValues), entry.query),
        { headers, body: JSON.stringify({ ...entry.body, tenantId: world.seed.b.id }) },
      );
      scan(`${label} tenantId de B en el body`, injected.text, markersB, out);
    }
  }

  const changed = diffSnapshots(beforeB, await snapshotTenant(world.migrator, world.seed.b.id));
  if (changed.length > 0) {
    out.push(`${key}: el tenant B CAMBIO tras los requests de A: ${changed.join(", ")}`);
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Admin (superadmin): SEC-11 / SEC-15 a nivel endpoint
 * ---------------------------------------------------------------------------------------------- */

export async function runAdminCase(
  world: IsolationWorld,
  app: Express,
  route: RouteMeta,
  entry: AdminCase,
): Promise<string[]> {
  const out: string[] = [];
  const key = routeKey(route);
  await authChecks(world, app, route, out);

  const values = { ...randomIds(route), ...((await entry.params?.(world)) ?? {}) };
  const bodyText = entry.body === undefined ? undefined : JSON.stringify(entry.body);
  const sendBody = BODY_METHODS.includes(route.method) ? (bodyText ?? "{}") : undefined;
  const before = {
    a: await snapshotTenant(world.migrator, world.seed.a.id),
    b: await snapshotTenant(world.migrator, world.seed.b.id),
  };
  const reply = await call(
    app,
    route.method,
    withQuery(fillPath(route.path, values), entry.query),
    {
      headers: bearer(world.superadminToken()),
      ...(sendBody === undefined ? {} : { body: sendBody }),
    },
  );
  const accepted = entry.ownStatus ?? DEFAULT_OWN_STATUS;
  if (!accepted.includes(reply.status)) {
    out.push(`${key} [superadmin]: respondio ${reply.status}, se esperaba ${fmt(accepted)}`);
  }
  scan(
    `${key} [superadmin]`,
    reply.text,
    [...userDataMarkers(world), ...(entry.forbidMarkers?.(world) ?? [])],
    out,
  );
  for (const marker of entry.expectMarkers?.(world) ?? []) {
    if (!reply.text.includes(marker)) {
      out.push(`${key} [superadmin]: la respuesta no contiene ${marker}; el control es vacuo`);
    }
  }
  // `mayChange` vale solo para el tenant OBJETIVO; el otro no puede cambiar nada.
  const target =
    entry.target ??
    (["a", "b"] as const).find((tenant) => Object.values(values).includes(world.seed[tenant].id)) ??
    null;
  const mayChange = new Set(entry.mayChange ?? []);
  for (const tenant of ["a", "b"] as const) {
    const allowed = tenant === target ? mayChange : new Set<string>();
    const after = await snapshotTenant(world.migrator, world.seed[tenant].id);
    const changed = diffSnapshots(before[tenant], after).filter(
      (item) => !allowed.has(item.split(" ")[0]!),
    );
    if (changed.length > 0) {
      out.push(
        `${key} [superadmin]: modifico datos del tenant ${tenant.toUpperCase()}: ${changed.join(", ")}`,
      );
    }
  }
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * SEC-02 · rutas publicas
 * ---------------------------------------------------------------------------------------------- */

export async function runPublicCase(
  world: IsolationWorld,
  app: Express,
  route: RouteMeta,
  entry: PublicCase,
): Promise<string[]> {
  const out: string[] = [];
  const key = routeKey(route);
  await entry.prepare?.(world);
  const fixtures: ParamFixtures = (await entry.params?.(world)) ?? {};
  const paramNames = [...route.path.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]!);
  for (const name of paramNames) {
    if (!fixtures[name]) return [`${key}: el caso 'public' no define ids para :${name}`];
  }
  const ownValues = Object.fromEntries(Object.entries(fixtures).map(([n, ids]) => [n, ids.own]));
  const a = world.seed.a.id;
  const b = world.seed.b.id;
  const bodyText = BODY_METHODS.includes(route.method)
    ? JSON.stringify(entry.body ?? {})
    : undefined;
  const bodyOption = bodyText === undefined ? {} : { body: bodyText };
  const ownUrl = withQuery(fillPath(route.path, ownValues), entry.query);
  const sign = (
    declared: string,
    signWith: "a" | "b" | "none",
    url = ownUrl,
    extra: { timestamp?: number } = {},
  ) =>
    world.signedHeaders({
      method: route.method,
      url,
      declaredTenantId: declared,
      signWith,
      body: bodyText ?? "",
      clientIp: entry.clientIp,
      userAgent: entry.userAgent,
      ...extra,
    });
  const beforeB = await snapshotTenant(world.migrator, b);

  const mustBe401 = async (label: string, headers: Record<string, string>) => {
    const reply = await call(app, route.method, ownUrl, { headers, ...bodyOption });
    if (reply.status !== 401)
      out.push(`${key} · ${label}: respondio ${reply.status}, se esperaba 401`);
    scan(
      `${key} · ${label}`,
      reply.text,
      [...tenantMarkers(world, "a"), ...tenantMarkers(world, "b")],
      out,
    );
  };
  await mustBe401("sin firma", {});
  // SEC-02: firmado con la clave de A pero declarando el TENANT_ID de B.
  await mustBe401("firma de A declarando el tenant B (SEC-02)", sign(b, "a"));
  await mustBe401("firma de B declarando el tenant A", sign(a, "b"));
  await mustBe401("clave inventada", sign(a, "none"));
  await mustBe401(
    "firma vencida",
    sign(a, "a", ownUrl, { timestamp: Math.floor(world.clock.now().getTime() / 1000) - 3600 }),
  );

  // Recurso de B con la firma valida de A.
  for (const name of paramNames) {
    const foreignUrl = withQuery(
      fillPath(route.path, { ...ownValues, [name]: fixtures[name]!.foreign }),
      entry.query,
    );
    const missingUrl = withQuery(
      fillPath(route.path, { ...ownValues, [name]: randomUUID() }),
      entry.query,
    );
    const foreign = await call(app, route.method, foreignUrl, {
      headers: sign(a, "a", foreignUrl),
      ...bodyOption,
    });
    const missing = await call(app, route.method, missingUrl, {
      headers: sign(a, "a", missingUrl),
      ...bodyOption,
    });
    if (foreign.status !== 404) {
      out.push(`${key} :${name} de B con firma de A: respondio ${foreign.status}, se esperaba 404`);
    }
    if (shape(foreign) !== shape(missing)) {
      out.push(`${key} :${name}: el recurso ajeno se distingue de uno inexistente`);
    }
    scan(`${key} :${name} de B`, foreign.text, tenantMarkers(world, "b"), out);
  }

  // Control: la firma correcta de A pasa la autenticacion (no es 401) y no trae datos de B.
  const control = await call(app, route.method, ownUrl, { headers: sign(a, "a"), ...bodyOption });
  if (control.status === 401) {
    out.push(`${key} · control firmado por A: respondio 401 (la prueba no llega al handler)`);
  }
  if (entry.ownStatus && !entry.ownStatus.includes(control.status)) {
    out.push(
      `${key} · control firmado por A: respondio ${control.status}, se esperaba ${fmt(entry.ownStatus)}`,
    );
  }
  scan(
    `${key} · control firmado por A`,
    control.text,
    [...tenantMarkers(world, "b"), ...(entry.forbidMarkers?.(world) ?? [])],
    out,
  );
  for (const marker of entry.expectOwnMarkers?.(world) ?? []) {
    if (!control.text.includes(marker)) {
      out.push(
        `${key} · control firmado por A: no devolvio ${marker} (un dato propio); el control es vacuo`,
      );
    }
  }

  const changedB = diffSnapshots(beforeB, await snapshotTenant(world.migrator, b));
  if (changedB.length > 0) out.push(`${key}: el tenant B CAMBIO: ${changedB.join(", ")}`);
  return out;
}

/* ------------------------------------------------------------------------------------------------
 * Webhooks y casos propios
 * ---------------------------------------------------------------------------------------------- */

export async function runWebhookCase(
  _world: IsolationWorld,
  app: Express,
  route: RouteMeta,
  entry: WebhookCase,
): Promise<string[]> {
  const key = routeKey(route);
  const body = BODY_METHODS.includes(route.method) ? JSON.stringify(entry.body ?? {}) : undefined;
  const reply = await call(app, route.method, route.path, {
    headers: entry.headers ?? {},
    ...(body === undefined ? {} : { body }),
  });
  // Sin credenciales/firma del origen: 4xx de autenticacion. 2xx = acepta cualquiera; 404 = ruta no montada.
  return reply.status >= 400 && reply.status < 500 && reply.status !== 404 && reply.status !== 405
    ? []
    : [
        `${key} · sin firma del origen: respondio ${reply.status}, se esperaba un rechazo 4xx (400/401/403/422)`,
      ];
}

export async function runCustomCase(
  world: IsolationWorld,
  route: RouteMeta,
  entry: CustomCase,
): Promise<string[]> {
  return entry.run(world, route);
}

export async function runRouteCase(
  world: IsolationWorld,
  app: Express,
  route: RouteMeta,
  entry: RouteCase,
): Promise<string[]> {
  switch (entry.kind) {
    case "panel":
      return runPanelCase(world, app, route, entry);
    case "admin":
      return runAdminCase(world, app, route, entry);
    case "public":
      return runPublicCase(world, app, route, entry);
    case "webhook":
      return runWebhookCase(world, app, route, entry);
    case "custom":
      return runCustomCase(world, route, entry);
  }
}
