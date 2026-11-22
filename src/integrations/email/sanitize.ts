/**
 * Saneamiento de texto que va a un email (texto plano y HTML; el layout lo escapa de nuevo) (M5-03; SEC-06). Lo usan el contenido de los emails y el nombre
 * visible del remitente: sin caracteres de control ni de direccion de lectura, sin angulos y SIN ENLACES.
 */

export const LINK_PLACEHOLDER = "[enlace omitido]";

// Esquemas (`http://`, `javascript:`, `data:`...), `www.` y dominios con TLD de letras, con su ruta o consulta.
const URL_LIKE = new RegExp(
  [
    String.raw`\b(?:[a-z][a-z0-9+.-]{1,15}:\/\/|(?:mailto|tel|sms|javascript|vbscript|data|file|blob|whatsapp|callto):)\S*`,
    String.raw`\bwww\.\S*`,
    String.raw`\b(?:[a-z0-9-]+\.)+[a-z]{2,}(?:[/:?#]\S*)?`,
  ].join("|"),
  "giu",
);
// Controles (salvo \n y \t, tratados aparte), formato invisible y marcas de direccion de lectura (bidi).
/* eslint-disable no-control-regex, no-misleading-character-class */
const CONTROL =
  /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2060-\u2069\u00ad\u034f\u180e\ufeff\u{e0000}-\u{e007f}]/gu;
/* eslint-enable no-control-regex, no-misleading-character-class */

const SENTENCE_RUN = /^([A-Z][a-z]+)\.([A-Z][a-z]+)$/u;

export interface NeutralizeOptions {
  /** Conserva los saltos de linea (el mensaje); si no, todo queda en una sola linea (el nombre). */
  multiline?: boolean;
  max: number;
}

/** Texto del visitante (o del tenant) listo para un email de texto plano: ver la cabecera de este archivo. */
export function neutralizeVisitorText(input: string, options: NeutralizeOptions): string {
  let text = input.normalize("NFKC").replace(/\r\n?/g, "\n").replace(/\t/g, " ");
  text = text.replace(CONTROL, "");
  // El reemplazo de enlaces va ANTES de tocar los angulos: `<https://x>` no se disfraza de otra cosa.
  text = text.replace(URL_LIKE, (match) => {
    // "Hola.Me": falta el espacio tras un punto y sigue una palabra con mayuscula inicial. No es un enlace: se separa
    // ("Hola. Me") y deja de poder linkificarse, sin reemplazar texto legitimo por el marcador.
    const sentence = SENTENCE_RUN.exec(match);
    return sentence ? `${sentence[1]!}. ${sentence[2]!}` : LINK_PLACEHOLDER;
  });
  text = text.replace(/</g, "‹").replace(/>/g, "›");
  if (options.multiline) {
    text = text
      .split("\n")
      .map((line) => line.replace(/[ ]{2,}/g, " ").trimEnd())
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  } else {
    text = text
      .replace(/\n+/g, " ")
      .replace(/[ ]{2,}/g, " ")
      .trim();
  }
  if (text.length > options.max) text = `${text.slice(0, options.max - 1).trimEnd()}…`;
  return text;
}
