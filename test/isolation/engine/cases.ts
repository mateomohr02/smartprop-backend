import type { RouteMeta } from "../../../src/shared/http/route-registry.js";
import type { IsolationWorld } from "../../../test-utils/isolation-world.js";

/** Clave de una ruta en los registros de cobertura: `METODO /ruta/:param`. */
export function routeKey(route: Pick<RouteMeta, "method" | "path">): string {
  return `${route.method.toUpperCase()} ${route.path}`;
}

/** Ids de un recurso por parametro de la ruta: uno de A (propio) y uno de B (ajeno). */
export interface ParamIds {
  own: string;
  foreign: string;
}
export type ParamFixtures = Record<string, ParamIds>;

/**
 * Caso de una ruta de PANEL (SEC-01). La suite pide el recurso de B con un usuario de A (por cada rol
 * permitido) y exige 404 con el mismo cuerpo que un ID inexistente, sin datos de B y con B intacto.
 * Ademas hace una llamada de control con los ids propios (la ruta existe y funciona: un 404 de ruta
 * inexistente no puede pasar por exito).
 */
export interface PanelCase {
  kind: "panel";
  /** Ids propios y ajenos por cada `:param` declarado en `resource`. */
  params?: (world: IsolationWorld) => ParamFixtures | Promise<ParamFixtures>;
  /** Body valido para la ruta (escrituras). */
  body?: unknown;
  query?: Record<string, string>;
  /** Estados aceptables de la llamada de control propia. Por defecto 200, 201 o 204. */
  ownStatus?: readonly number[];
  /** Listados: textos de A que la respuesta de control DEBE contener (prueba que el listado no esta vacio). */
  expectOwnMarkers?: (world: IsolationWorld) => string[];
}

/** Ruta de superadmin: opera entre tenants, pero nunca debe devolver ni tocar datos personales ni de usuarios. */
export interface AdminCase {
  kind: "admin";
  /** Valores de los `:param` de la ruta. Puede sembrar datos antes (p. ej. barrios pendientes de A y de B). */
  params?: (world: IsolationWorld) => Record<string, string> | Promise<Record<string, string>>;
  body?: unknown;
  query?: Record<string, string>;
  ownStatus?: readonly number[];
  /** Textos que la respuesta del superadmin DEBE contener (prueba que la llamada de control no es vacua). */
  expectMarkers?: (world: IsolationWorld) => string[];
  /**
   * Textos que la respuesta NO puede contener, ademas de los datos de usuarios y tokens (siempre se
   * buscan): p. ej. el id, el email o la razon social de un tenant. El slug del creador SI puede salir.
   */
  forbidMarkers?: (world: IsolationWorld) => string[];
  /** Tablas que esta ruta SI puede modificar en un tenant (por defecto ninguna de usuarios ni tokens). */
  mayChange?: readonly string[];
}

/** Ruta publica (firma HMAC del sitio). SEC-02 es generico; con `:param` el caso aporta ids de A y B. */
export interface PublicCase {
  kind: "public";
  params?: (world: IsolationWorld) => ParamFixtures | Promise<ParamFixtures>;
  body?: unknown;
  query?: Record<string, string>;
  /** Estados aceptables de la llamada de control firmada por A. Por defecto: cualquiera salvo 401. */
  ownStatus?: readonly number[];
  /** IP del visitante firmada, si la ruta la exige (`POST /public/leads`). */
  clientIp?: string;
  /** Siembra (idempotente, como `migrator`) lo que la ruta devuelve, ANTES de tomar la foto de B. */
  prepare?: (world: IsolationWorld) => Promise<void>;
  /** Textos de A que la respuesta de control DEBE contener (prueba que el control no es vacuo). */
  expectOwnMarkers?: (world: IsolationWorld) => string[];
  /** Textos de B (ademas de los ids del mundo) que ninguna respuesta de A puede contener. */
  forbidMarkers?: (world: IsolationWorld) => string[];
  /** User-agent del visitante firmado, si la ruta lo exige (`POST /public/searches`). */
  userAgent?: string;
}

/** Webhook: la verificacion del origen es propia; el caso exige que un request sin credenciales se rechace. */
export interface WebhookCase {
  kind: "webhook";
  body?: unknown;
  headers?: Record<string, string>;
}

/**
 * Cobertura propia (rutas previas a la sesion: login, refresh, invitacion, recuperacion; SEC-14/SEC-15).
 * `run` devuelve la lista de violaciones (vacia = cumple). `covers` dice que SEC cubre, para la matriz.
 */
export interface CustomCase {
  kind: "custom";
  covers: readonly string[];
  run: (world: IsolationWorld, route: RouteMeta) => Promise<string[]>;
}

export type RouteCase = PanelCase | AdminCase | PublicCase | WebhookCase | CustomCase;

/** Ruta que NO maneja datos de tenant. Revisada por un humano: el motivo es obligatorio. */
export interface RouteExemption {
  reason: string;
}

export interface CoverageProblem {
  key: string;
  message: string;
}
