import { randomBytes } from "node:crypto";
import { SLUG_MAX, slugifyTitle } from "@smartprop/shared";

/** Candidatos por consulta a la base: acota las filas leidas sin limitar cuantos choques se resuelven. */
const CHUNK = 25;
/** Tandas con sufijo numerico antes de pasar al sufijo aleatorio (acota las consultas ante un titulo muy repetido). */
const MAX_CHUNKS = 8;
/** Intentos con sufijo aleatorio antes de rendirse (cada uno con 24 bits: chocar varias veces seguidas es absurdo). */
const RANDOM_ATTEMPTS = 5;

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

/** Base con un sufijo aleatorio corto (`-a1b2c3`), siempre dentro de `SLUG_MAX`. */
export function randomSlugCandidate(title: string, random: () => string): string {
  const base = slugifyTitle(title);
  if (base === "") throw new Error("El titulo no genera un slug");
  const suffix = `-${random()}`;
  return `${base.slice(0, SLUG_MAX - suffix.length).replace(/-+$/g, "")}${suffix}`;
}

const defaultRandom = (): string => randomBytes(3).toString("hex");

/**
 * Primer slug libre para un titulo. `findTaken` recibe candidatos y devuelve cuales ya usa el tenant en ese
 * idioma (menos el de la fila que se edita): una consulta por tanda, sin leer nunca "todos los slugs". Tras
 * `MAX_CHUNKS` tandas con sufijo numerico (200 choques) pasa a un sufijo aleatorio corto: el costo de una alta
 * esta acotado aunque alguien repita el mismo titulo miles de veces.
 */
export async function allocateSlug(
  title: string,
  findTaken: (candidates: string[]) => Promise<ReadonlySet<string>>,
  random: () => string = defaultRandom,
): Promise<string> {
  for (let chunk = 0; chunk < MAX_CHUNKS; chunk += 1) {
    const candidates = slugCandidates(title, chunk * CHUNK + 1, CHUNK);
    const taken = await findTaken(candidates);
    const free = candidates.find((candidate) => !taken.has(candidate));
    if (free !== undefined) return free;
  }
  for (let attempt = 0; attempt < RANDOM_ATTEMPTS; attempt += 1) {
    const candidate = randomSlugCandidate(title, random);
    if (!(await findTaken([candidate])).has(candidate)) return candidate;
  }
  throw new Error("No se pudo asignar un slug libre");
}
