import { SLUG_MAX, slugifyTitle } from "@smartprop/shared";

/** Candidatos por consulta a la base: acota las filas leidas sin limitar cuantos choques se resuelven. */
const CHUNK = 25;

/**
 * Candidatos `n..n+count-1` del slug de un titulo: `n = 1` es el slug base; `n >= 2`, el base con sufijo
 * numerico (`-2`, `-3`...). El sufijo cabe siempre dentro de `SLUG_MAX`.
 */
export function slugCandidates(title: string, from: number, count: number): string[] {
  const base = slugifyTitle(title);
  if (base === "") throw new Error("El titulo no genera un slug");
  const out: string[] = [];
  for (let n = from; n < from + count; n += 1) {
    if (n === 1) {
      out.push(base);
      continue;
    }
    const suffix = `-${String(n)}`;
    out.push(`${base.slice(0, SLUG_MAX - suffix.length).replace(/-+$/g, "")}${suffix}`);
  }
  return out;
}

/**
 * Primer slug libre para un titulo. `findTaken` recibe candidatos y devuelve cuales ya usa el tenant en ese
 * idioma (menos el de la fila que se edita): una consulta por tanda, sin leer nunca "todos los slugs".
 */
export async function allocateSlug(
  title: string,
  findTaken: (candidates: string[]) => Promise<ReadonlySet<string>>,
): Promise<string> {
  for (let from = 1; ; from += CHUNK) {
    const candidates = slugCandidates(title, from, CHUNK);
    const taken = await findTaken(candidates);
    const free = candidates.find((candidate) => !taken.has(candidate));
    if (free !== undefined) return free;
  }
}
