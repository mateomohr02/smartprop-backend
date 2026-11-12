/**
 * Nombre oficial de la fuente, sin traducir (D9): solo se normaliza a Unicode NFC y se recortan espacios
 * para que `Ñ`, `ç` o `ã` lleguen siempre como un unico codepoint (una fuente que enviara NFD
 * produciria duplicados invisibles al comparar).
 */
export function cleanName(name: string): string {
  return name.normalize("NFC").replace(/\s+/g, " ").trim();
}
