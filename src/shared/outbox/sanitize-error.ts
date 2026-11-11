import { scrubText } from "../errorlog/scrubber.js";

const MAX_LENGTH = 300;

function token(value: unknown, max: number): string {
  return typeof value === "string" ? value.replace(/[^A-Za-z0-9_.$-]/g, "").slice(0, max) : "";
}

/**
 * Texto para `OutboxJob.lastError`: SIN datos personales ni secretos. Se guarda solo el `name` y el
 * `code` del error (sanitizados) y su mensaje depurado con el MISMO filtro que `ErrorLog` (`scrubText`),
 * que recorta la entrada a 300 caracteres antes de aplicar las expresiones (una entrada de 1 MB no
 * congela el worker). El detalle completo no se persiste: el handler que necesite diagnostico lo
 * registra por su cuenta sin PII.
 */
export function sanitizeError(error: unknown): string {
  const name = token(error instanceof Error ? error.name : "NonError", 64) || "Error";
  const rawCode = (error as { code?: unknown } | null)?.code;
  const code = token(rawCode, 32);
  const raw = error instanceof Error ? error.message : "";
  // Las URLs completas tampoco se guardan (el host y la ruta pueden llevar identificadores).
  const clean = scrubText(raw, MAX_LENGTH)
    .replace(/\b[a-z][a-z0-9+.-]{0,30}:\/\/\S{0,300}/gi, "[url]")
    .replace(/\s+/g, " ")
    .trim();
  return `${name}${code ? ` [${code}]` : ""}${clean ? `: ${clean}` : ""}`.slice(0, MAX_LENGTH);
}
