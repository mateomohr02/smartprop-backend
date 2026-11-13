import { CATALOG_SLUG_REGEX } from "@smartprop/shared";

/**
 * Slug PUBLICO de las localidades de un tenant (decision de contrato de M4): unico entre las localidades
 * activas del tenant, garantizado por el backend. El slug del catalogo solo es unico dentro de su
 * departamento (`Locality.slug`), asi que dos localidades homonimas de departamentos distintos pueden estar
 * activas a la vez y el filtro `?localidad=<slug>` seria ambiguo.
 *
 * Regla: si el slug del catalogo es unico entre las localidades activas, se usa tal cual. Si dos o mas lo
 * comparten, cada una agrega su provincia (`concordia-entre-rios`); si aun asi chocaran, tambien el
 * departamento; y como ultimo recurso, el comienzo de su id. El resultado no depende del orden de entrada
 * ni de los datos de otros tenants. Cambia solo cuando aparece o desaparece una homonima activa (un caso raro).
 */
export interface LocalityForSlug {
  localityId: string;
  slug: string;
  provinceSlug: string;
  departmentSlug: string;
}

const MAX_SLUG = 120;

function fit(slug: string): string {
  return slug.slice(0, MAX_SLUG).replace(/-+$/g, "");
}

export function assignPublicLocalitySlugs(
  localities: readonly LocalityForSlug[],
): Map<string, string> {
  const result = new Map<string, string>();
  const taken = new Set<string>();
  const byBase = new Map<string, LocalityForSlug[]>();
  for (const locality of localities) {
    byBase.set(locality.slug, [...(byBase.get(locality.slug) ?? []), locality]);
  }
  // Primero los que no chocan: conservan su slug del catalogo.
  for (const [slug, group] of byBase) {
    if (group.length === 1) {
      result.set(group[0]!.localityId, slug);
      taken.add(slug);
    }
  }
  // Los homonimos, en orden estable (por id), con el primer candidato libre.
  const colliding = [...byBase.values()]
    .filter((group) => group.length > 1)
    .flat()
    .sort((a, b) => a.localityId.localeCompare(b.localityId));
  for (const locality of colliding) {
    const candidates = [
      fit(`${locality.slug}-${locality.provinceSlug}`),
      fit(`${locality.slug}-${locality.provinceSlug}-${locality.departmentSlug}`),
    ];
    let chosen = candidates.find((candidate) => !taken.has(candidate));
    for (let length = 8; chosen === undefined; length += 4) {
      const candidate = fit(
        `${locality.slug}-${locality.localityId.replace(/-/g, "").slice(0, length)}`,
      );
      if (!taken.has(candidate)) chosen = candidate;
    }
    result.set(locality.localityId, chosen);
    taken.add(chosen);
  }
  for (const slug of result.values()) {
    if (!CATALOG_SLUG_REGEX.test(slug)) {
      throw new Error("El slug publico de una localidad no cumple el formato de slug");
    }
  }
  return result;
}
