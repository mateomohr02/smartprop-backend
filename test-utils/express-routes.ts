import type { Express } from "express";
import type { RouteRegistry } from "../src/shared/http/route-registry.js";

interface LayerLike {
  route?: { path: unknown; methods: Record<string, boolean> };
  handle?: { stack?: LayerLike[] };
}

function collect(stack: readonly LayerLike[], out: string[]): void {
  for (const layer of stack) {
    if (layer.route) {
      for (const method of Object.keys(layer.route.methods)) {
        if (layer.route.methods[method]) {
          out.push(`${method.toUpperCase()} ${String(layer.route.path)}`);
        }
      }
    } else if (layer.handle?.stack) {
      collect(layer.handle.stack, out);
    }
  }
}

/** Rutas reales (metodo + path) que tiene montadas la app de Express, recorriendo todos los routers anidados. */
export function expressRoutes(app: Express): string[] {
  const out: string[] = [];
  const router = (app as unknown as { router?: { stack?: LayerLike[] } }).router;
  collect(router?.stack ?? [], out);
  return out.sort();
}

/**
 * Rutas montadas en Express que NO estan en el registro (`defineRoute`): se saltearon la cadena de L01,
 * el rate limit obligatorio y la suite de aislamiento. Tiene que dar vacio.
 */
export function unregisteredRoutes(app: Express, registry: RouteRegistry): string[] {
  const registered = new Set(registry.list().map((r) => `${r.method.toUpperCase()} ${r.path}`));
  return expressRoutes(app).filter((route) => !registered.has(route));
}

/** Rutas del registro que no llegaron a montarse en Express (el caso inverso). */
export function unmountedRoutes(app: Express, registry: RouteRegistry): string[] {
  const mounted = new Set(expressRoutes(app));
  return registry
    .list()
    .map((r) => `${r.method.toUpperCase()} ${r.path}`)
    .filter((route) => !mounted.has(route));
}
