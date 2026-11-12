import { slugify, MAX_SLUG_LENGTH } from "../../db/seeds/slug.js";
import { CodedError } from "../../shared/http/errors.js";

/** Slug de respaldo cuando el nombre no tiene ningun caracter utilizable (p. ej. solo simbolos). */
const FALLBACK_SLUG = "barrio";

/** Slug base de un nombre (sin sufijo de desambiguacion). */
export function baseSlug(name: string): string {
  return slugify(name) || FALLBACK_SLUG;
}

/**
 * Primer slug libre: `base`, `base-2`, `base-3`... `taken` son los slugs que la localidad ya tiene entre
 * los aprobados y los pendientes propios (los pendientes ajenos no se ven, y por eso no se consideran).
 */
export function pickFreeSlug(base: string, taken: Iterable<string>): string {
  const used = new Set(taken);
  if (!used.has(base)) return base;
  for (let n = 2; ; n += 1) {
    const suffix = `-${String(n)}`;
    const candidate = `${base.slice(0, MAX_SLUG_LENGTH - suffix.length).replace(/-+$/g, "")}${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
}

/** Cuota de pendientes propios: 409 `CONFLICT` al llegar al tope (no es un limite de velocidad). */
export function assertWithinPendingQuota(pending: number, max: number): void {
  if (pending >= max) {
    throw new CodedError(
      "Hay demasiados barrios pendientes de revisión. Espere a que se revisen para proponer otros.",
      409,
      "CONFLICT",
    );
  }
}
