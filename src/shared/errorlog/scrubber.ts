/**
 * Filtro de datos personales y secretos (CLAUDE.md, privacidad; SEC-08). Funcion pura: se aplica a todo
 * mensaje, stack y ruta ANTES de guardarlos en `ErrorLog` o de loguearlos. Es idempotente.
 *
 * Es deliberadamente agresivo: prefiere perder un dato de depuracion a filtrar un dato personal.
 * Limitacion conocida: no puede reconocer nombres propios ni direcciones en texto libre.
 */

/** Largo maximo del texto que se procesa (acota el costo de las expresiones regulares). */
export const MAX_SCRUB_INPUT = 20_000;
export const MAX_MESSAGE_LENGTH = 2_000;
export const MAX_STACK_LENGTH = 8_000;

const SECRET_KEY =
  "[\\w-]*(?:password|passwd|pwd|contrase[nñ]a|secret|token|api[_-]?key|authorization|cookie|otp|signature|credential)[\\w-]*" +
  "|pass|clave|code|auth|session|sid|jwt|sig";

const QUOTED_OR_BARE_VALUE = `\\[redacted[^\\]]*\\]|"(?:[^"\\\\]|\\\\.)*"|'(?:[^'\\\\]|\\\\.)*'|[^\\s&,;}\\])"']+`;

interface Rule {
  readonly pattern: RegExp;
  readonly replace: string | ((substring: string, ...groups: string[]) => string);
}

const RULES: readonly Rule[] = [
  // Carpetas personales en rutas de archivo (el nombre de usuario del SO es un dato personal).
  { pattern: /[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s)]+/g, replace: "<home>" },
  { pattern: /(?<![\w.])\/(?:Users|home)\/[^/\s)]+/g, replace: "<home>" },
  // Credenciales dentro de una URL: https://usuario:clave@host
  {
    pattern: /([a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+(?::[^/\s@]*)?@/gi,
    replace: "$1[redacted:credentials]@",
  },
  // Tokens con forma propia.
  { pattern: /\beyJ[\w-]*\.[\w-]+\.[\w-]*/g, replace: "[redacted:jwt]" },
  {
    pattern: /\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi,
    replace: "$1 [redacted:token]",
  },
  // Cabeceras de cookies: toda la linea.
  { pattern: /\b(set-cookie|cookie)\s*[:=][^\n\r]*/gi, replace: "$1: [redacted:cookie]" },
  // Pares clave/valor secretos en JSON, query o texto: password=..., "token":"...".
  {
    pattern: new RegExp(
      `(["']?\\b(?:${SECRET_KEY})["']?\\s*[:=]\\s*)(?:${QUOTED_OR_BARE_VALUE})`,
      "gi",
    ),
    replace: "$1[redacted:secret]",
  },
  // Valores de query string de cualquier clave.
  { pattern: /([?&][^=&\s#"']+)=[^&\s#"']*/g, replace: "$1=[redacted]" },
  // Mensajes de Postgres que repiten el valor: Key (email)=(x) already exists.
  { pattern: /\bKey \(([^)]*)\)=\([^)]*\)/g, replace: "Key ($1)=([redacted])" },
  {
    pattern: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g,
    replace: "[redacted:email]",
  },
  // Documentos: CUIT/CUIL (20-12345678-9) y DNI con puntos (12.345.678).
  { pattern: /(?<!\d)\d{2}-\d{7,8}-\d(?!\d)/g, replace: "[redacted:id-number]" },
  { pattern: /(?<![\d.])\d{1,3}(?:\.\d{3}){2}(?![\d.])/g, replace: "[redacted:id-number]" },
  // Telefonos y cualquier numero con separadores de 7 o mas digitos.
  {
    pattern: /(?<![\w])\+?\(?\d[\d\s().-]{5,}\d(?!\w)/g,
    replace: (match) => {
      const digits = match.replace(/\D/g, "").length;
      if (digits < 7) return match;
      if (/^\d{4}-\d{2}-\d{2}$/.test(match)) return match; // fecha ISO
      return "[redacted:phone]";
    },
  },
  // Numeros largos sin separadores (DNI, CUIT, telefonos, tarjetas).
  { pattern: /(?<![\w-])\d{7,}(?!\w)/g, replace: "[redacted:number]" },
  // Secretos aleatorios sueltos: hex largo y base64/base64url con mayusculas, minusculas y digitos.
  { pattern: /\b[0-9a-f]{32,}\b/gi, replace: "[redacted:token]" },
  {
    pattern:
      /(?<![\w-])(?=[A-Za-z0-9_-]*[a-z])(?=[A-Za-z0-9_-]*[A-Z])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{32,}(?![\w-])/g,
    replace: "[redacted:token]",
  },
];

/** Quita datos personales y secretos de un texto libre (mensaje, stack, ruta, user agent). */
export function scrubText(input: string, maxLength = MAX_MESSAGE_LENGTH): string {
  let text = input.length > MAX_SCRUB_INPUT ? input.slice(0, MAX_SCRUB_INPUT) : input;
  for (const rule of RULES) {
    text = text.replace(rule.pattern, rule.replace as string);
  }
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text;
}

export function scrubStack(stack: string): string {
  return scrubText(stack, MAX_STACK_LENGTH);
}
