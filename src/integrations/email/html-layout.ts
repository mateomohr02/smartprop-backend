import { HEX_COLOR_REGEX } from "@smartprop/shared";
import type { EmailTheme } from "./email-theme.js";

/**
 * Layout HTML comun de los emails (tablas, estilos en linea, ancho maximo 600 px). Sin CSS externo, sin fuentes remotas,
 * sin JavaScript y sin imagenes que no sean el logo del tenant. Pensado para Gmail (web y movil), Outlook y modo oscuro:
 *  - Estructura de tablas con atributos `bgcolor`/`width` ademas del estilo (Outlook de escritorio ignora parte del CSS).
 *  - Un unico `<style>` ESTATICO (sin interpolar nada) con `@media (prefers-color-scheme: dark)` y el ajuste movil; los
 *    colores de marca van siempre en linea y el modo oscuro solo cambia los neutros.
 *  - Boton "a prueba de Outlook": la celda de la tabla lleva el fondo y el relleno; el enlace solo el texto.
 *
 * SEGURIDAD: TODO texto pasa por `escapeHtml` (las plantillas ya lo neutralizaron antes: `neutralizeVisitorText`; esta es la
 * segunda barrera). Los colores solo entran si cumplen `HEX_COLOR_REGEX`; la URL del boton, solo si es `http(s)` valida; la URL
 * del logo la valida `resolveEmailTheme`/`buildEmailLogoUrl`. Nunca se interpola texto libre en un atributo `style`.
 */

const HTML_ESCAPES: Readonly<Record<string, string>> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

export function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => HTML_ESCAPES[char]!);
}

/** Texto escapado con los saltos de linea como `<br>`. */
const multiline = (value: string): string => escapeHtml(value).replace(/\r?\n/g, "<br>");

export type EmailBlock =
  /** Parrafo de texto. */
  | { kind: "paragraph"; text: string }
  /** Pares etiqueta/valor (los datos de una consulta). */
  | { kind: "fields"; rows: ReadonlyArray<{ label: string; value: string }> }
  /** Texto largo escrito por un tercero (el mensaje del visitante), en un recuadro con borde. */
  | { kind: "quote"; label: string; text: string }
  /** Texto chico y apagado. */
  | { kind: "note"; text: string };

export interface EmailAction {
  label: string;
  /** `http(s)` absoluta (en produccion, `https`). */
  url: string;
}

export interface EmailLayoutInput {
  theme: EmailTheme;
  /** Idioma del contenido (`lang` del documento). */
  lang?: string;
  /** Titulo del documento (el asunto). */
  title: string;
  /** Saludo o titulo visible dentro de la tarjeta. */
  heading?: string;
  /** Texto de vista previa de la bandeja de entrada (oculto en el cuerpo). */
  preheader?: string;
  blocks: readonly EmailBlock[];
  action?: EmailAction;
  /** Linea del pie, despues del nombre ("Este aviso es automatico."). */
  footerNote?: string;
}

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";
const INK = "#1F2328";
const MUTED = "#57606A";
const LINE = "#D8DEE4";
const PAGE = "#F4F5F7";

function assertHex(value: string): string {
  if (!HEX_COLOR_REGEX.test(value)) throw new RangeError("color de email invalido");
  return value.toUpperCase();
}

/** Acepta solo URLs absolutas `http(s)` sin credenciales: el boton nunca apunta a `javascript:` ni `data:`. */
export function safeActionUrl(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new RangeError("URL de accion invalida");
  }
  if (
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password
  ) {
    throw new RangeError("URL de accion invalida");
  }
  return parsed.toString();
}

// `<style>` estatico: nada de lo que entra al email se interpola aca.
const STYLE = `
    body,table,td,a{-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%}
    table,td{mso-table-lspace:0;mso-table-rspace:0}
    img{-ms-interpolation-mode:bicubic;border:0;outline:none;text-decoration:none}
    @media only screen and (max-width:620px){
      .sp-container{width:100%!important}
      .sp-pad{padding-left:20px!important;padding-right:20px!important}
      .sp-stack{display:block!important;width:100%!important}
    }
    @media (prefers-color-scheme:dark){
      .sp-page{background-color:#0F1216!important}
      .sp-card{background-color:#1A1E24!important}
      .sp-ink{color:#E8EAED!important}
      .sp-muted{color:#A4ABB5!important}
      .sp-line{border-color:#323A44!important}
      .sp-quote{background-color:#232932!important}
    }`;

function renderBlock(block: EmailBlock): string {
  switch (block.kind) {
    case "paragraph":
      return `<tr><td class="sp-ink" style="padding:0 0 16px 0;font-family:${FONT};font-size:16px;line-height:24px;color:${INK};">${multiline(block.text)}</td></tr>`;
    case "note":
      return `<tr><td class="sp-muted" style="padding:0 0 16px 0;font-family:${FONT};font-size:13px;line-height:20px;color:${MUTED};">${multiline(block.text)}</td></tr>`;
    case "fields": {
      const rows = block.rows
        .map(
          (row) =>
            `<tr><td class="sp-muted sp-line" valign="top" width="120" style="padding:8px 12px 8px 0;border-bottom:1px solid ${LINE};font-family:${FONT};font-size:14px;line-height:20px;color:${MUTED};">${escapeHtml(row.label)}</td><td class="sp-ink sp-line" valign="top" style="padding:8px 0;border-bottom:1px solid ${LINE};font-family:${FONT};font-size:15px;line-height:22px;color:${INK};">${multiline(row.value)}</td></tr>`,
        )
        .join("");
      return `<tr><td style="padding:0 0 16px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${rows}</table></td></tr>`;
    }
    case "quote":
      return `<tr><td style="padding:0 0 16px 0;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td class="sp-muted" style="padding:0 0 6px 0;font-family:${FONT};font-size:13px;line-height:18px;color:${MUTED};">${escapeHtml(block.label)}</td></tr><tr><td class="sp-quote sp-ink sp-line" bgcolor="#F6F8FA" style="padding:12px 14px;background-color:#F6F8FA;border:1px solid ${LINE};border-radius:6px;font-family:${FONT};font-size:15px;line-height:22px;color:${INK};">${multiline(block.text)}</td></tr></table></td></tr>`;
  }
}

function renderHeader(theme: EmailTheme, primary: string, onPrimary: string): string {
  const name = `<td class="sp-stack" valign="middle" style="font-family:${FONT};font-size:20px;line-height:28px;font-weight:700;color:${onPrimary};">${escapeHtml(theme.brandName)}</td>`;
  const logo = theme.logoUrl
    ? `<td class="sp-stack" valign="middle" style="padding:0 14px 0 0;"><img src="${escapeHtml(theme.logoUrl)}" alt="${escapeHtml(theme.brandName)}" height="48" style="display:block;height:48px;width:auto;max-width:200px;background-color:#FFFFFF;border-radius:6px;padding:4px;"></td>`
    : "";
  // Con logo, el nombre queda como texto al lado (y como `alt` si el cliente bloquea imagenes).
  return `<tr><td class="sp-pad" bgcolor="${primary}" style="padding:20px 32px;background-color:${primary};border-radius:8px 8px 0 0;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr>${logo}${name}</tr></table></td></tr>`;
}

function renderAction(action: EmailAction, primary: string, onPrimary: string): string {
  const url = escapeHtml(safeActionUrl(action.url));
  // `url` ya esta escapada: se muestra igual debajo del boton para quien no pueda tocarlo.
  return `<tr><td style="padding:8px 0 20px 0;"><table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="${primary}" style="background-color:${primary};border-radius:6px;"><a href="${url}" target="_blank" rel="noopener noreferrer" style="display:inline-block;padding:13px 26px;font-family:${FONT};font-size:16px;line-height:20px;font-weight:700;color:${onPrimary};text-decoration:none;border-radius:6px;">${escapeHtml(action.label)}</a></td></tr></table></td></tr><tr><td class="sp-muted" style="padding:0 0 16px 0;font-family:${FONT};font-size:12px;line-height:18px;color:${MUTED};word-break:break-all;">${url}</td></tr>`;
}

/** Documento HTML completo del email. Lanza `RangeError` si el tema o la URL no son validos (nunca se renderiza a medias). */
export function renderEmailHtml(input: EmailLayoutInput): string {
  const primary = assertHex(input.theme.primary);
  const onPrimary = assertHex(input.theme.onPrimary);
  const lang = /^[a-z]{2}(?:-[A-Za-z]{2})?$/.test(input.lang ?? "") ? input.lang! : "es";
  const preheader = input.preheader
    ? `<div style="display:none;max-height:0;overflow:hidden;opacity:0;mso-hide:all;font-size:1px;line-height:1px;color:#FFFFFF;">${escapeHtml(input.preheader)}</div>`
    : "";
  const heading = input.heading
    ? `<tr><td class="sp-ink" style="padding:0 0 16px 0;font-family:${FONT};font-size:22px;line-height:30px;font-weight:700;color:${INK};">${escapeHtml(input.heading)}</td></tr>`
    : "";
  const blocks = input.blocks.map(renderBlock).join("");
  const action = input.action ? renderAction(input.action, primary, onPrimary) : "";
  const footer = `<tr><td class="sp-pad sp-muted" align="center" style="padding:20px 32px 0 32px;font-family:${FONT};font-size:12px;line-height:18px;color:${MUTED};">${escapeHtml(input.theme.brandName)}${input.footerNote ? `<br>${escapeHtml(input.footerNote)}` : ""}</td></tr>`;

  return `<!doctype html>
<html lang="${lang}" xmlns:v="urn:schemas-microsoft-com:vml" xmlns:o="urn:schemas-microsoft-com:office:office">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta http-equiv="X-UA-Compatible" content="IE=edge">
<meta name="color-scheme" content="light dark">
<meta name="supported-color-schemes" content="light dark">
<title>${escapeHtml(input.title)}</title>
<!--[if mso]><xml><o:OfficeDocumentSettings><o:PixelsPerInch>96</o:PixelsPerInch></o:OfficeDocumentSettings></xml><![endif]-->
<style>${STYLE}
</style>
</head>
<body class="sp-page" style="margin:0;padding:0;width:100%;background-color:${PAGE};">
${preheader}
<table role="presentation" class="sp-page" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="${PAGE}" style="background-color:${PAGE};">
<tr><td align="center" style="padding:24px 12px;">
<!--[if mso]><table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0"><tr><td><![endif]-->
<table role="presentation" class="sp-container" width="600" cellpadding="0" cellspacing="0" border="0" style="width:100%;max-width:600px;">
${renderHeader(input.theme, primary, onPrimary)}
<tr><td class="sp-card sp-pad" bgcolor="#FFFFFF" style="padding:28px 32px 12px 32px;background-color:#FFFFFF;border:1px solid ${LINE};border-top:0;border-radius:0 0 8px 8px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">
${heading}${blocks}${action}
</table></td></tr>
${footer}
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr>
</table>
</body>
</html>`;
}
