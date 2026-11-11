const MAX_LENGTH = 300;

/**
 * Texto para `OutboxJob.lastError`: SIN datos personales ni secretos. Se guarda el tipo de error y su
 * mensaje depurado (emails, numeros largos, URLs y cadenas opacas largas se reemplazan) y truncado.
 * El detalle completo no se persiste: el handler que necesite diagnostico lo registra por su cuenta sin PII.
 */
export function sanitizeError(error: unknown): string {
  const name = error instanceof Error ? error.name : "NonError";
  const code =
    typeof (error as { code?: unknown } | null)?.code === "string"
      ? ` [${(error as { code: string }).code}]`
      : "";
  const raw = error instanceof Error ? error.message : "";
  const clean = raw
    .replace(/[^\s@]+@[^\s@]+\.[^\s@]+/g, "[email]")
    .replace(/https?:\/\/\S+/gi, "[url]")
    .replace(/\+?\d[\d\s().-]{6,}\d/g, "[numero]")
    .replace(/[A-Za-z0-9_+/=-]{24,}/g, "[opaco]")
    .replace(/\s+/g, " ")
    .trim();
  return `${name}${code}${clean ? `: ${clean}` : ""}`.slice(0, MAX_LENGTH);
}
