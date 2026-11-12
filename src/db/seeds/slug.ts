/** Largo maximo de un slug de catalogo (CHECK de la migracion 013). */
export const MAX_SLUG_LENGTH = 120;

const SLUG_FORMAT = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * Slug estable de un nombre: sin tildes ni diacriticos (ñ, ç, ã, ü...), en minusculas, solo `a-z0-9`
 * separados por un guion, y de no mas de `maxLength` caracteres. Devuelve "" si no queda ningun
 * caracter utilizable.
 */
export function slugify(name: string, maxLength: number = MAX_SLUG_LENGTH): string {
  const slug = name
    .normalize("NFD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.slice(0, maxLength).replace(/-+$/g, "");
}

export function isValidSlug(slug: string): boolean {
  return slug.length <= MAX_SLUG_LENGTH && SLUG_FORMAT.test(slug);
}

/**
 * Asigna slugs unicos DENTRO de un padre. Un slug ya asignado a una fila existente no se toca (una URL
 * no cambia porque la fuente corrija un nombre). Para una fila nueva: `slug-del-nombre`; si ya esta
 * tomado en el padre (dos localidades homonimas en un departamento), `slug-del-nombre-<externalId>`,
 * que es unico por construccion. Las filas nuevas se procesan en orden de `externalId`, asi el resultado
 * no depende del orden de insercion.
 */
export class SlugAllocator {
  private readonly taken = new Set<string>();

  constructor(existingSlugs: Iterable<string> = []) {
    for (const slug of existingSlugs) this.taken.add(slug);
  }

  allocate(name: string, externalId: string): string {
    const base = slugify(name) || slugify(externalId) || "sin-nombre";
    if (!this.taken.has(base)) return this.take(base);

    const suffix = slugify(externalId) || "x";
    // Se recorta la base para que base + "-" + sufijo entre en el maximo.
    const room = MAX_SLUG_LENGTH - suffix.length - 1;
    const withId = `${slugify(base, Math.max(1, room))}-${suffix}`;
    if (!this.taken.has(withId)) return this.take(withId);

    // Ultimo recurso (no ocurre con ids unicos): contador.
    for (let n = 2; ; n += 1) {
      const counter = `-${String(n)}`;
      const candidate = `${withId.slice(0, MAX_SLUG_LENGTH - counter.length)}${counter}`;
      if (!this.taken.has(candidate)) return this.take(candidate);
    }
  }

  private take(slug: string): string {
    this.taken.add(slug);
    return slug;
  }
}
