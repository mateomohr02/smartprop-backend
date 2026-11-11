/**
 * Filtro de datos personales y secretos (CLAUDE.md, privacidad; SEC-08). Funcion pura: se aplica a todo
 * mensaje, stack y ruta ANTES de guardarlos en `ErrorLog` o de loguearlos. Es idempotente.
 *
 * Es deliberadamente agresivo: prefiere perder un dato de depuracion a filtrar un dato personal.
 * Limitacion conocida: no puede reconocer nombres propios ni direcciones en texto libre.
 *
 * Costo acotado: la entrada se RECORTA al largo maximo de salida ANTES de aplicar las expresiones, y todos
 * los cuantificadores de las reglas tienen tope. Asi ninguna entrada hostil (miles de `a`, `a-`, `%`...)
 * produce un costo cuadratico.
 */

/** Techo duro del texto que se procesa, aunque el llamador pida un maximo mayor. */
export const MAX_SCRUB_INPUT = 20_000;
export const MAX_MESSAGE_LENGTH = 2_000;
export const MAX_STACK_LENGTH = 8_000;

/** Al recortar, se retrocede hasta el ultimo separador si esta cerca, para no dejar medio secreto al final. */
const BOUNDARY_WINDOW = 100;

const SECRET_KEY =
  "[\\w-]{0,64}(?:password|passwd|pwd|contrase[nñ]a|secret|token|api[_-]?key|authorization|cookie|otp|signature|credential)[\\w-]{0,64}" +
  "|pass|clave|code|auth|session|sid|jwt|sig";

/** Claves de contrasena, secreto o token: su valor sin comillas se redacta hasta el fin de la linea o `&`, `;`, `,`. */
const STRONG_SECRET_KEY =
  "[\\w-]{0,64}(?:password|passwd|pwd|contrase[nñ]a|secret|token|api[_-]?key|credential)[\\w-]{0,64}";

const QUOTED_OR_BARE_VALUE = `\\[redacted[^\\]]{0,40}\\]|"(?:[^"\\\\]|\\\\.){0,500}"|'(?:[^'\\\\]|\\\\.){0,500}'|[^\\s&,;}\\])"']{1,500}`;

interface Rule {
  readonly pattern: RegExp;
  readonly replace: string | ((substring: string, ...groups: string[]) => string);
}

const RULES: readonly Rule[] = [
  // Carpetas personales en rutas de archivo (el nombre de usuario del SO es un dato personal).
  { pattern: /[A-Za-z]:[\\/]{1,4}Users[\\/]{1,4}[^\\/\s)]{1,100}/g, replace: "<home>" },
  { pattern: /(?<![\w.])\/(?:Users|home)\/[^/\s)]{1,100}/g, replace: "<home>" },
  // Credenciales dentro de una URL: desde `://` hasta el ULTIMO `@` de ese tramo sin espacios, de modo que
  // una clave con `/` o `@` (https://u:p/a@b@host) tampoco quede a la vista.
  {
    pattern: /([a-z][a-z0-9+.-]{0,30}:\/\/)\S{0,300}@(?!\S{0,300}@)/gi,
    replace: "$1[redacted:credentials]@",
  },
  // Tokens con forma propia.
  { pattern: /\beyJ[\w-]{0,2000}\.[\w-]{1,2000}\.[\w-]{0,2000}/g, replace: "[redacted:jwt]" },
  // Claves con prefijo propio de proveedores: Stripe (sk_live_), Mercado Pago (APP_USR-), Resend (re_),
  // webhooks firmados (whsec_), GitHub (ghp_, github_pat_) y AWS (AKIA/ASIA).
  {
    pattern:
      /\b(?:sk|pk|rk)_(?:live|test)_[A-Za-z0-9]{8,200}|\b(?:APP_USR|TEST|APP_TEST)-[A-Za-z0-9-]{8,200}|\bre_(?=[A-Za-z0-9_]{0,200}\d)[A-Za-z0-9_]{16,200}|\bwhsec_[A-Za-z0-9+/=_-]{16,200}|\bgh[pousr]_[A-Za-z0-9]{20,200}|\bgithub_pat_[A-Za-z0-9_]{20,200}|\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: "[redacted:token]",
  },
  // Cabecera Authorization (cualquier esquema: Bearer, Basic, Digest, Token...): hasta fin de linea.
  {
    pattern: /\b(proxy-authorization|authorization)\b\s{0,4}[:=][^\n\r]{0,1000}/gi,
    replace: "$1: [redacted:authorization]",
  },
  {
    pattern: /\b(Bearer|Basic)\s{1,4}[A-Za-z0-9._~+/=-]{1,2000}/gi,
    replace: "$1 [redacted:token]",
  },
  // Cabeceras de cookies: toda la linea.
  {
    pattern: /\b(set-cookie|cookie)\s{0,4}[:=][^\n\r]{0,1000}/gi,
    replace: "$1: [redacted:cookie]",
  },
  // Clave de contrasena/secreto/token con valor SIN comillas: `password=a b c` redacta todo el valor (no solo
  // la primera palabra), hasta el fin de la linea o hasta `&`, `;`, `,`.
  {
    pattern: new RegExp(
      `(["']?\\b(?:${STRONG_SECRET_KEY})["']?\\s{0,4}[:=]\\s{0,4})(?!\\s|["']|\\[redacted)[^\\n\\r&;,]{1,500}`,
      "gi",
    ),
    replace: "$1[redacted:secret]",
  },
  // Pares clave/valor secretos en JSON, query o texto: password=..., "token":"...".
  {
    pattern: new RegExp(
      `(["']?\\b(?:${SECRET_KEY})["']?\\s{0,4}[:=]\\s{0,4})(?:${QUOTED_OR_BARE_VALUE})`,
      "gi",
    ),
    replace: "$1[redacted:secret]",
  },
  // Frases con el secreto en lenguaje natural: "password is hunter2", "contrasena es x".
  {
    pattern:
      /\b(password|passwd|pwd|contrase[nñ]a|clave|secret|token)(\s{1,4}(?:is|es|was|fue|:)\s{1,4})[^\s,;]{1,200}/gi,
    replace: "$1$2[redacted:secret]",
  },
  // Valores de query string de cualquier clave.
  { pattern: /([?&][^=&\s#"']{1,100})=[^&\s#"']{0,500}/g, replace: "$1=[redacted]" },
  // Mensajes de Postgres que repiten el valor.
  { pattern: /\bKey \(([^)]{0,200})\)=\([^)]{0,500}\)/g, replace: "Key ($1)=([redacted])" },
  {
    pattern: /\b(Failing row contains) \([^\n]{0,500}\)/gi,
    replace: "$1 ([redacted])",
  },
  {
    pattern:
      /\b(invalid input syntax for (?:type )?[\w ]{1,60}:\s{0,3})(?:"[^"]{0,300}"|'[^']{0,300}')/gi,
    replace: '$1"[redacted]"',
  },
  {
    pattern:
      /\b(invalid input value for enum [\w."]{1,100}:\s{0,3})(?:"[^"]{0,300}"|'[^']{0,300}')/gi,
    replace: '$1"[redacted]"',
  },
  {
    pattern:
      /\b((?:date\/time|time|interval) field value out of range:\s{0,3})(?:"[^"]{0,300}"|'[^']{0,300}')/gi,
    replace: '$1"[redacted]"',
  },
  {
    pattern: /\bvalue (?:"[^"]{0,300}"|'[^']{0,300}') (is out of range\b)/gi,
    replace: 'value "[redacted]" $1',
  },
  { pattern: /\b(invalid byte sequence)[^\n]{0,200}/gi, replace: "$1 [redacted]" },
  {
    pattern:
      /\b(malformed (?:array|record|range|multirange) literal:\s{0,3})(?:"[^"\n]{0,300}"|'[^'\n]{0,300}')/gi,
    replace: '$1"[redacted]"',
  },
  {
    pattern: /\b(time zone )(?:"[^"\n]{0,300}"|'[^'\n]{0,300}')( not recognized)/gi,
    replace: '$1"[redacted]"$2',
  },
  {
    pattern: /\b(invalid hexadecimal digit:\s{0,3})(?:"[^"\n]{0,40}"|'[^'\n]{0,40}'|\S{1,40})/gi,
    replace: '$1"[redacted]"',
  },
  // Errores de JSON.parse de V8: repiten el dato que no se pudo parsear. (Los que dicen `"..." is not valid JSON`
  // se tratan antes, en `redactJsonParseValues`.)
  {
    pattern: /\b(Unexpected token )(?:'[^'\n]{0,20}'|"[^"\n]{0,20}")/gi,
    replace: "$1[redacted]",
  },
  { pattern: /\b(Unexpected token )([^\s'"[]{1,20})(?= in JSON)/gi, replace: "$1[redacted]" },
  {
    pattern: /\b(Token )(?:"[^"\n]{0,300}"|'[^'\n]{0,300}')( is invalid)/gi,
    replace: '$1"[redacted]"$2',
  },
  {
    pattern:
      /\b(Unexpected non-whitespace character after JSON at position )\d{1,10}(?: \(line \d{1,10} column \d{1,10}\))?/gi,
    replace: "$1[n]",
  },
  // Emails (incluye Unicode y la forma codificada `%40`).
  {
    pattern:
      /[\p{L}\p{N}._%+-]{1,64}(?:@|%40)[\p{L}\p{N}-]{1,63}(?:\.[\p{L}\p{N}-]{1,63}){0,8}\.\p{L}{2,24}/giu,
    replace: "[redacted:email]",
  },
  // Documentos: CUIT/CUIL (20-12345678-9) y DNI con puntos (12.345.678).
  { pattern: /(?<!\d)\d{2}-\d{7,8}-\d(?!\d)/g, replace: "[redacted:id-number]" },
  { pattern: /(?<![\d.])\d{1,3}(?:\.\d{3}){2}(?![\d.])/g, replace: "[redacted:id-number]" },
  // Telefonos y cualquier numero con separadores de 7 o mas digitos.
  {
    pattern: /(?<![\w])\+?\(?\d[\d\s().-]{5,30}\d(?!\w|-[A-Za-z])/g,
    replace: (match) => {
      const digits = match.replace(/\D/g, "").length;
      if (digits < 7) return match;
      if (/^\d{4}-\d{2}-\d{2}(?:[ T]\d{1,2})?$/.test(match)) return match; // fecha ISO (con hora opcional)
      if (/^\d{1,6}\.\d{3,9}$/.test(match)) return match; // decimal (duracion, version)
      return "[redacted:phone]";
    },
  },
  // Numeros largos sin separadores (DNI, CUIT, telefonos, tarjetas).
  // (`20261111120000-create-x.ts`: marca de tiempo de un nombre de archivo, no un dato personal.)
  { pattern: /(?<![\w-])\d{7,}(?!\w|-[A-Za-z])/g, replace: "[redacted:number]" },
  // Secretos aleatorios sueltos: hex largo y base64/base64url con mayusculas, minusculas y digitos.
  { pattern: /\b[0-9a-f]{32,}\b/gi, replace: "[redacted:token]" },
  {
    pattern:
      /(?<![\w-])(?=[A-Za-z0-9_-]{0,512}[a-z])(?=[A-Za-z0-9_-]{0,512}[A-Z])(?=[A-Za-z0-9_-]{0,512}\d)[A-Za-z0-9_-]{32,}(?![\w-])/g,
    replace: "[redacted:token]",
  },
];

const JSON_NOT_VALID = " is not valid JSON";
/** Cuanto se mira hacia atras desde `is not valid JSON` para encontrar donde empieza el dato repetido. */
const JSON_LOOKBACK = 200;

/**
 * `JSON.parse` de V8 repite el dato: `Unexpected token 'J', "Juan Perez" is not valid JSON`, `"Juan" is not
 * valid JSON`. El dato puede contener comillas, asi que una regex que lo delimite seria cuadratica: se
 * busca el sufijo con `indexOf` y se mira una ventana fija hacia atras (costo lineal). Idempotente.
 */
function redactJsonParseValues(text: string): string {
  let hit = text.indexOf(JSON_NOT_VALID);
  if (hit < 0) return text;
  let out = "";
  let cursor = 0;
  while (hit >= 0) {
    const windowStart = Math.max(cursor, hit - JSON_LOOKBACK);
    const before = text.slice(windowStart, hit);
    const unexpected = before.lastIndexOf("Unexpected ");
    const quote = before.indexOf('"');
    if (unexpected >= 0) {
      out += `${text.slice(cursor, windowStart + unexpected)}Unexpected token [redacted], "[redacted]"`;
      cursor = hit;
    } else if (quote >= 0) {
      out += `${text.slice(cursor, windowStart + quote)}"[redacted]"`;
      cursor = hit;
    }
    hit = text.indexOf(JSON_NOT_VALID, hit + JSON_NOT_VALID.length);
  }
  return out + text.slice(cursor);
}

/** Recorta a `max` caracteres, retrocediendo al ultimo separador cercano para no cortar un secreto a la mitad. */
function clipInput(input: string, max: number): string {
  if (input.length <= max) return input;
  const cut = input.slice(0, max);
  const boundary = cut.search(/[\s,;&?"'()[\]{}<>|=:/]\S{0,100}$/);
  return boundary >= max - BOUNDARY_WINDOW && boundary > 0 ? cut.slice(0, boundary) : cut;
}

/** Quita datos personales y secretos de un texto libre (mensaje, stack, ruta, user agent). */
export function scrubText(input: string, maxLength = MAX_MESSAGE_LENGTH): string {
  const limit = Math.min(maxLength, MAX_SCRUB_INPUT);
  const clipped = input.length > limit;
  // El recorte va ANTES de las regexes: acota el costo sin depender de que cada regla sea lineal.
  let text = redactJsonParseValues(clipInput(input, limit));
  for (const rule of RULES) {
    text = text.replace(rule.pattern, rule.replace as string);
  }
  if (text.length > limit) return `${text.slice(0, limit)}...`;
  return clipped ? `${text}...` : text;
}

export function scrubStack(stack: string): string {
  return scrubText(stack, MAX_STACK_LENGTH);
}
