import type { UserRole } from "@smartprop/shared";
import { Router, type Express, type Request, type RequestHandler } from "express";
import type { z } from "zod";
import { MODEL_REGISTRY } from "../../db/tenant-models.js";
import type { ClientIpResolver } from "./client-ip.js";
import type { RateLimiter } from "../ratelimit/rate-limiter.js";
import { normalizeEmailKey } from "../ratelimit/rate-limiter.js";
import { ipKey, rateLimit, type RateLimitKey } from "../ratelimit/rateLimit.middleware.js";
import { requireUuidParam } from "../middlewares/requireUuidParam.js";
import { restrictTo } from "../middlewares/restrictTo.js";
import { validateBody } from "../middlewares/validateBody.js";
import {
  requireFeature,
  validateSubscription,
  type FeatureGate,
} from "../middlewares/validateSubscription.js";
import { validateTenant } from "../middlewares/validateTenant.js";

/**
 * Registro de rutas con metadatos. TODA ruta de la API se declara con `registry.defineRoute(...)`: el
 * registro arma la cadena de middlewares de L01 segun la superficie (nadie la arma a mano, asi el orden
 * no se puede equivocar) y expone `list()` con los metadatos que enumera la suite de aislamiento
 * (M1-09): una ruta de panel con recurso por ID sin caso de prueba hace fallar la suite.
 *
 * Superficies y prefijos (arquitectura.md, "Contratos de la API"):
 * - `public`:  `/api/v1/public/**`   firma HMAC del sitio -> tenant operativo -> transaccion de tenant.
 * - `auth`:    `/api/v1/auth/**`     previo a la sesion (login, refresh, invitacion, recuperacion): sin
 *                                    `authenticate`; la identidad la prueban credenciales o tokens de un
 *                                    solo uso. Rate limit obligatorio.
 * - `panel`:   `/api/v1/**`          JWT -> rol -> suscripcion -> feature -> body.
 * - `admin`:   `/api/v1/admin/**`    JWT de superadmin (2FA); sin suscripcion.
 * - `webhook`: `/api/v1/webhooks/**` verificacion propia del origen (obligatoria); sin tenant.
 * - `commercial`: `/api/v1/public/commercial-*` formulario del sitio comercial de SmartProp (M10-02): sin tenant. Solo lo llama
 *                                    el SERVIDOR de `apps/smartprop`: exige la IP del visitante firmada con
 *                                    `SMARTPROP_SERVER_SECRET` (401 si falta o es invalida). Rate limit obligatorio por esa IP.
 * - `internal`: el resto (`/health`): infraestructura sin tenant ni sesion.
 */
export const SURFACES = [
  "public",
  "auth",
  "panel",
  "admin",
  "webhook",
  "commercial",
  "internal",
] as const;
export type Surface = (typeof SURFACES)[number];

export type HttpMethod = "get" | "post" | "put" | "patch" | "delete";

export const PANEL_ROLES: readonly UserRole[] = ["owner", "admin", "agent"];

const PREFIX = {
  public: "/api/v1/public/",
  auth: "/api/v1/auth/",
  admin: "/api/v1/admin/",
  webhook: "/api/v1/webhooks/",
  commercial: "/api/v1/public/commercial-",
  panel: "/api/v1/",
} as const;

export interface RouteResource {
  /** Nombre del parametro de la ruta que lleva el ID (`id` en `/listings/:id`). */
  param: string;
  /** Tabla/modelo de `MODEL_REGISTRY` al que pertenece (`Lead`, `Tenant`...). */
  model: string;
}

export interface RouteRateLimit {
  scope: string;
  limit: number;
  windowMs: number;
  /** Ver `RateLimitOptions.failOpen`. Por defecto falla cerrado. */
  failOpen?: boolean;
  /**
   * Clave del contador: `ip` (por defecto) o `body-email` (email normalizado del cuerpo; solo en la
   * superficie `auth`). Se evalua ANTES de cualquier busqueda de usuario, exista o no la cuenta.
   */
  by?: "ip" | "body-email";
}

/** Limite por tenant de las rutas publicas, aplicado DESPUES de verificar la firma del sitio. */
export interface TenantRateLimit {
  limit: number;
  windowMs: number;
}

/** Por defecto: generoso (un sitio con trafico legitimo no lo alcanza), pero acotado por tenant. */
export const DEFAULT_TENANT_RATE_LIMIT: TenantRateLimit = { limit: 1200, windowMs: 60_000 };

export interface RouteSpec {
  method: HttpMethod;
  /** Ruta completa tal como se sirve (`/api/v1/leads/:id`). */
  path: string;
  surface: Surface;
  /** Panel: roles permitidos (por defecto todos los del tenant). Admin: siempre `superadmin`. */
  roles?: readonly UserRole[];
  /** Panel: recurso(s) por ID de tenant que la ruta lee o escribe. Cada `:param` de la ruta debe declararse. */
  resource?: RouteResource | readonly RouteResource[];
  /** Panel: modelo cuyos registros lista la ruta (la suite verifica que no aparezcan filas ajenas). */
  lists?: string;
  /** Panel: `exempt` salta `validateSubscription` (solo facturacion: el panel bloqueado llega a pagar). */
  subscription?: "required" | "exempt";
  /** Panel: clave de feature del plan (`requireFeature`). */
  feature?: string;
  /** Schema Zod de `packages/shared` del body (`validateBody`). */
  body?: z.ZodType;
  /**
   * OBLIGATORIO en `public`, `auth` y `webhook` (el registro lo rechaza al declarar la ruta). En `public`
   * es la capa generosa por IP, previa a la firma; la capa por tenant va en `tenantRateLimit`. Admite
   * varias claves (p. ej. IP y email en el login).
   */
  rateLimit?: RouteRateLimit | readonly RouteRateLimit[];
  /** Solo `public`: limite por tenant tras la firma. Por defecto `DEFAULT_TENANT_RATE_LIMIT`. */
  tenantRateLimit?: TenantRateLimit;
  /** Webhook: verificacion de la firma/origen. Obligatoria. */
  verify?: RequestHandler;
  /** Middlewares propios de la ruta; corren DESPUES de los de L01 y antes del handler. */
  middlewares?: readonly RequestHandler[];
  handler: RequestHandler;
}

/** Lo que ve la suite de aislamiento (sin handlers ni schemas). */
export interface RouteMeta {
  method: HttpMethod;
  path: string;
  surface: Surface;
  roles: readonly UserRole[];
  resources: readonly RouteResource[];
  lists: string | null;
  subscription: "required" | "exempt" | "none";
  feature: string | null;
  hasBody: boolean;
  rateLimited: boolean;
  /** Solo `public`: tiene la capa de rate limit por tenant (siempre, tras la firma). */
  tenantRateLimited: boolean;
}

export class RouteDefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RouteDefinitionError";
  }
}

function pathParams(path: string): string[] {
  return [...path.matchAll(/:([A-Za-z_][A-Za-z0-9_]*)/g)].map((match) => match[1]!);
}

function normalizeLimits(spec: RouteSpec): RouteRateLimit[] {
  if (!spec.rateLimit) return [];
  return Array.isArray(spec.rateLimit)
    ? [...(spec.rateLimit as readonly RouteRateLimit[])]
    : [spec.rateLimit as RouteRateLimit];
}

function normalizeResources(spec: RouteSpec): RouteResource[] {
  if (!spec.resource) return [];
  return Array.isArray(spec.resource)
    ? [...(spec.resource as readonly RouteResource[])]
    : [spec.resource as RouteResource];
}

/** Valida la declaracion y devuelve sus metadatos. Lanza `RouteDefinitionError` si es incoherente. */
function describeRoute(spec: RouteSpec): RouteMeta {
  const where = `${spec.method.toUpperCase()} ${spec.path}`;
  const fail = (message: string): never => {
    throw new RouteDefinitionError(`${where}: ${message}`);
  };
  if (!spec.path.startsWith("/")) fail("la ruta debe empezar con /");
  // Solo segmentos literales (`a-z0-9-`) o `:parametro`. El PRIMER segmento es siempre literal: una ruta
  // como `/:x/...` o `/*` capturaria rutas ajenas antes que ellas. Comodines, grupos, opcionales y
  // expresiones regulares quedan fuera.
  spec.path
    .split("/")
    .slice(1)
    .forEach((segment, index) => {
      const isLiteral = /^[a-z0-9][a-z0-9-]*$/.test(segment);
      const isParam = /^:[A-Za-z_][A-Za-z0-9_]*$/.test(segment);
      if (!isLiteral && !(isParam && index > 0)) {
        fail(
          index === 0
            ? "el primer segmento de la ruta debe ser un literal (sin comodines ni parametros)"
            : `segmento de ruta no permitido: "${segment}" (solo literales a-z0-9- o :parametro)`,
        );
      }
    });

  // El prefijo debe coincidir con la superficie: una ruta de panel no puede quedar bajo /public.
  const isPublicPath = spec.path.startsWith(PREFIX.public);
  const isAuthPath = spec.path.startsWith(PREFIX.auth);
  const isAdminPath = spec.path.startsWith(PREFIX.admin);
  const isWebhookPath = spec.path.startsWith(PREFIX.webhook);
  const isCommercialPath = spec.path.startsWith(PREFIX.commercial);
  const isApiPath = spec.path.startsWith(PREFIX.panel);
  switch (spec.surface) {
    case "public":
      if (!isPublicPath) fail(`una ruta publica debe estar bajo ${PREFIX.public}`);
      break;
    case "auth":
      if (!isAuthPath) fail(`una ruta de auth debe estar bajo ${PREFIX.auth}`);
      break;
    case "admin":
      if (!isAdminPath) fail(`una ruta de admin debe estar bajo ${PREFIX.admin}`);
      break;
    case "webhook":
      if (!isWebhookPath) fail(`un webhook debe estar bajo ${PREFIX.webhook}`);
      break;
    case "commercial":
      if (!isCommercialPath) fail(`una ruta comercial debe estar bajo ${PREFIX.commercial}`);
      break;
    case "panel":
      if (!isApiPath || isPublicPath || isAuthPath || isAdminPath || isWebhookPath) {
        fail(
          `una ruta de panel debe estar bajo ${PREFIX.panel} (y fuera de public, auth, admin y webhooks)`,
        );
      }
      break;
    case "internal":
      if (isApiPath) fail("una ruta interna no puede estar bajo /api/v1/");
      break;
  }

  const resources = normalizeResources(spec);
  if (spec.surface !== "panel") {
    if (resources.length > 0 || spec.lists) fail("resource/lists son solo de rutas de panel");
    if (spec.subscription) fail("subscription es solo de rutas de panel");
    if (spec.feature) fail("feature es solo de rutas de panel");
  }
  if (spec.surface === "webhook" && !spec.verify)
    fail("un webhook exige `verify` (firma del origen)");
  if (spec.surface !== "webhook" && spec.verify) fail("verify es solo de webhooks");
  // Las superficies expuestas sin sesion NO pueden quedar sin rate limit: se rechaza al declararlas
  // (es decir, al arrancar), no al primer abuso.
  const limits = normalizeLimits(spec);
  if (
    (spec.surface === "public" ||
      spec.surface === "auth" ||
      spec.surface === "webhook" ||
      spec.surface === "commercial") &&
    limits.length === 0
  ) {
    fail(`una ruta ${spec.surface} exige rateLimit`);
  }
  if (spec.surface !== "public" && spec.tenantRateLimit) {
    fail("tenantRateLimit es solo de rutas public");
  }
  for (const limit of limits) {
    if (
      !Number.isInteger(limit.limit) ||
      limit.limit < 1 ||
      !Number.isInteger(limit.windowMs) ||
      limit.windowMs < 1
    ) {
      fail("rateLimit: limit y windowMs deben ser enteros positivos");
    }
    if (limit.by === "body-email" && spec.surface !== "auth") {
      fail("rateLimit por body-email es solo de auth");
    }
  }

  let roles: readonly UserRole[] = [];
  if (spec.surface === "panel") {
    roles = spec.roles ?? PANEL_ROLES;
    if (roles.length === 0 || roles.some((role) => !PANEL_ROLES.includes(role))) {
      fail("las rutas de panel admiten solo roles de tenant (owner, admin, agent)");
    }
  } else if (spec.surface === "admin") {
    if (spec.roles && (spec.roles.length !== 1 || spec.roles[0] !== "superadmin")) {
      fail("las rutas de admin son solo de superadmin");
    }
    roles = ["superadmin"];
  } else if (spec.roles && spec.roles.length > 0) {
    fail("roles solo aplica a panel y admin");
  }

  const registry: Record<string, unknown> = MODEL_REGISTRY;
  for (const { param, model } of resources) {
    if (!pathParams(spec.path).includes(param)) fail(`el parametro :${param} no esta en la ruta`);
    if (!(model in registry)) fail(`el modelo ${model} no esta en MODEL_REGISTRY`);
  }
  if (spec.lists && !(spec.lists in registry))
    fail(`el modelo ${spec.lists} no esta en MODEL_REGISTRY`);
  if (spec.surface === "panel") {
    const declared = new Set(resources.map((resource) => resource.param));
    for (const param of pathParams(spec.path)) {
      if (!declared.has(param)) {
        fail(
          `el parametro :${param} no declara su recurso: agregue \`resource: { param, model }\``,
        );
      }
    }
  }

  return {
    method: spec.method,
    path: spec.path,
    surface: spec.surface,
    roles,
    resources,
    lists: spec.lists ?? null,
    subscription: spec.surface === "panel" ? (spec.subscription ?? "required") : "none",
    feature: spec.feature ?? null,
    hasBody: spec.body !== undefined,
    rateLimited: limits.length > 0,
    tenantRateLimited: spec.surface === "public",
  };
}

/** Middlewares ya construidos (con sus dependencias) que el registro monta segun la superficie. */
export interface MountContext {
  /** Cadena publica: firma HMAC (`validateSiteSignature`) y apertura de la transaccion de tenant. */
  validateSiteSignature?: RequestHandler;
  tenantTransaction?: RequestHandler;
  /** Comercial (M10-02): exige la IP del visitante firmada por el servidor de SmartProp y la deja en `res.locals.verifiedClientIp`. */
  verifySmartpropServer?: RequestHandler;
  /** Panel y admin: JWT + transaccion + revalidacion. */
  authenticatePanel?: RequestHandler;
  authenticateAdmin?: RequestHandler;
  rateLimiter?: RateLimiter;
  featureGate: FeatureGate;
  /**
   * IP firmada por el servidor de SmartProp (`X-SP-Client-*`). SOLO se usa en las superficies que llama ese
   * servidor (`auth`, `panel`, `admin`); `public` y `webhook` siguen con `req.ip`.
   */
  clientIp?: ClientIpResolver;
}

const noStore: RequestHandler = (_req, res, next) => {
  // Respuestas con datos de sesion o de tenant: nunca en cache compartida ni del navegador.
  res.setHeader("Cache-Control", "private, no-store");
  next();
};

const MAX_EMAIL_KEY_LENGTH = 320;

/** Email del cuerpo para el contador por cuenta; el cuerpo aun no esta validado, asi que se acota. */
function bodyEmailKey(scope: string): (req: Request) => RateLimitKey[] {
  return (req) => {
    const body: unknown = req.body;
    const email =
      typeof body === "object" && body !== null ? (body as { email?: unknown }).email : undefined;
    return [
      {
        scope,
        value:
          typeof email === "string" && email.length > 0 && email.length <= MAX_EMAIL_KEY_LENGTH
            ? normalizeEmailKey(email)
            : undefined,
      },
    ];
  };
}

function need<T>(value: T | undefined, what: string, where: string): T {
  if (value === undefined) {
    throw new RouteDefinitionError(`${where}: falta ${what} en el contexto de montaje`);
  }
  return value;
}

/**
 * Cadena de middlewares de L01 para una ruta. Es el UNICO lugar donde se fija el orden:
 *  - rate limit (antes de cualquier busqueda y de la transaccion, T7)
 *  - public:  validateSiteSignature -> rate limit por tenant -> validateTenant -> transaccion de tenant
 *  - auth:    (sin sesion) solo rate limit, noStore y validacion del cuerpo
 *  - panel:   authenticate (JWT + transaccion + revalidacion) -> restrictTo -> validateSubscription -> requireFeature
 *  - admin:   authenticate (superadmin) -> restrictTo
 *  - webhook: verify
 *  luego: ID de recurso valido -> validateBody -> middlewares propios -> handler.
 */
function buildChain(spec: RouteSpec, meta: RouteMeta, context: MountContext): RequestHandler[] {
  const where = `${spec.method.toUpperCase()} ${spec.path}`;
  const chain: RequestHandler[] = [];

  // Comercial: primero se autentica al servidor de SmartProp (sin eso no hay IP verificada que limitar).
  if (spec.surface === "commercial") {
    chain.push(noStore, need(context.verifySmartpropServer, "verifySmartpropServer", where));
  }
  const limits = normalizeLimits(spec);
  if (limits.length > 0) {
    const limiter = need(context.rateLimiter, "el rate limiter", where);
    const fromSmartpropServer =
      spec.surface === "auth" || spec.surface === "panel" || spec.surface === "admin";
    const resolveIp =
      spec.surface === "commercial"
        ? (req: Request) => req.res?.locals.verifiedClientIp
        : fromSmartpropServer
          ? context.clientIp
          : undefined;
    for (const limit of limits) {
      chain.push(
        rateLimit({
          limiter,
          limit: limit.limit,
          windowMs: limit.windowMs,
          keys:
            limit.by === "body-email" ? bodyEmailKey(limit.scope) : ipKey(limit.scope, resolveIp),
          failOpen: limit.failOpen ?? false,
        }),
      );
    }
  }

  switch (spec.surface) {
    case "public": {
      // Dos capas: la de arriba (por IP, generosa) corre ANTES de la firma para frenar el barrido; esta,
      // por tenant, corre DESPUES de verificarla (el tenant ya es el del sitio autentico) para que un
      // sitio comprometido o desbocado no agote la capacidad de los demas.
      const limiter = need(context.rateLimiter, "el rate limiter", where);
      const tenantLimit = spec.tenantRateLimit ?? DEFAULT_TENANT_RATE_LIMIT;
      const tenantScope = `${limits[0]?.scope ?? "public"}:tenant`;
      chain.push(
        noStore,
        need(context.validateSiteSignature, "validateSiteSignature", where),
        rateLimit({
          limiter,
          limit: tenantLimit.limit,
          windowMs: tenantLimit.windowMs,
          keys: (req) => [{ scope: tenantScope, value: req.res?.locals.site?.tenantId }],
          failOpen: limits[0]?.failOpen ?? false,
        }),
        validateTenant(),
        need(context.tenantTransaction, "la transaccion de tenant", where),
      );
      break;
    }
    case "auth":
      // Sin sesion: ningun middleware de tenant. El modulo abre su propio contexto cuando conoce el tenant.
      chain.push(noStore);
      break;
    case "panel":
      chain.push(
        noStore,
        need(context.authenticatePanel, "authenticate (panel)", where),
        restrictTo(...meta.roles),
      );
      if (meta.subscription === "required") chain.push(validateSubscription());
      if (spec.feature) chain.push(requireFeature(spec.feature, context.featureGate));
      break;
    case "admin":
      chain.push(
        noStore,
        need(context.authenticateAdmin, "authenticate (admin)", where),
        restrictTo("superadmin"),
      );
      break;
    case "webhook":
      chain.push(spec.verify as RequestHandler);
      break;
    case "commercial":
    case "internal":
      break;
  }

  const params = meta.resources.map((resource) => resource.param);
  if (params.length > 0) chain.push(requireUuidParam(...params));
  if (spec.body) chain.push(validateBody(spec.body));
  chain.push(...(spec.middlewares ?? []), spec.handler);
  return chain;
}

function routeKey(method: string, path: string): string {
  return `${method} ${path.replace(/:[A-Za-z_][A-Za-z0-9_]*/g, ":p")}`;
}

export class RouteRegistry {
  private readonly routes = new Map<string, { spec: RouteSpec; meta: RouteMeta }>();

  /** Declara una ruta. Lanza `RouteDefinitionError` si es incoherente o esta duplicada. */
  defineRoute(spec: RouteSpec): this {
    const meta = describeRoute(spec);
    const key = routeKey(spec.method, spec.path);
    if (this.routes.has(key)) {
      throw new RouteDefinitionError(`${spec.method.toUpperCase()} ${spec.path}: ruta duplicada`);
    }
    this.routes.set(key, { spec, meta });
    return this;
  }

  /** Metadatos de todas las rutas registradas, ordenados (los enumera la suite de aislamiento). */
  list(): RouteMeta[] {
    return [...this.routes.values()]
      .map(({ meta }) => meta)
      .sort((a, b) => `${a.path} ${a.method}`.localeCompare(`${b.path} ${b.method}`));
  }

  /** Arma el router con la cadena de cada ruta. Falla al arrancar si falta una dependencia. */
  buildRouter(context: MountContext): Router {
    const router = Router();
    for (const { spec, meta } of this.routes.values()) {
      router[spec.method](spec.path, ...buildChain(spec, meta, context));
    }
    return router;
  }

  mount(app: Express, context: MountContext): void {
    app.use(this.buildRouter(context));
  }
}

export function createRouteRegistry(): RouteRegistry {
  return new RouteRegistry();
}

/** Metadatos de todas las rutas de un registro (atajo para la suite de aislamiento). */
export function listRoutes(registry: RouteRegistry): RouteMeta[] {
  return registry.list();
}
