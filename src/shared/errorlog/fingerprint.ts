import { createHash } from "node:crypto";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Ruta sin IDs ni parametros: descarta query y fragmento, y reemplaza por `:id` los segmentos que
 * parecen identificadores (UUID, numeros, hex o tokens largos, emails). Asi la ruta no lleva datos
 * personales y los errores de un mismo endpoint se agrupan.
 */
export function normalizeRoute(rawPath: string): string {
  const path = (rawPath.split(/[?#]/, 1)[0] ?? "").slice(0, 300);
  const segments = path.split("/").map((segment) => {
    if (segment === "" || segment.startsWith(":")) return segment;
    if (
      UUID.test(segment) ||
      /^\d+$/.test(segment) ||
      /^[0-9a-f]{12,}$/i.test(segment) ||
      /[@%]/.test(segment) ||
      (segment.length >= 20 && /\d/.test(segment))
    ) {
      return ":id";
    }
    return segment;
  });
  const joined = segments.join("/");
  return joined.startsWith("/") ? joined : `/${joined}`;
}

const FRAME_LINE = /^\s*at\s+(.*)$/;

/** Largo maximo del stack que se analiza para el fingerprint (el resto no cambia el primer frame propio). */
export const MAX_FINGERPRINT_STACK = 8_000;
/** Largo maximo de cada linea del stack que se analiza. */
export const MAX_FRAME_LINE = 300;

/**
 * Recorta el stack ANTES de analizarlo: primeros 8.000 caracteres y lineas de a lo sumo 300. Acota el costo
 * del fingerprint aunque el stack sea hostil (una sola linea de 200.000 caracteres).
 */
export function clipStackForFingerprint(stack: string | null | undefined): string {
  if (!stack) return "";
  return stack
    .slice(0, MAX_FINGERPRINT_STACK)
    .split("\n")
    .map((line) => (line.length > MAX_FRAME_LINE ? line.slice(0, MAX_FRAME_LINE) : line))
    .join("\n");
}

function baseName(location: string): string {
  const withoutPosition = location.replace(/:\d+(?::\d+)?\)?$/, "").replace(/\)$/, "");
  const name = withoutPosition.split(/[\\/]/).pop() ?? "";
  // Quita el hash de contenido de los bundles (chunk-1a2b3c4d.js).
  return name.replace(/[-._][A-Za-z0-9]{8,}(?=\.\w+$)/, "");
}

/**
 * Separa `funcion (ubicacion)` de un frame de V8 con busqueda lineal (sin regex con retroceso): la funcion
 * llega hasta el primer espacio seguido de `(` y la ubicacion es lo que sigue, sin el `)` final.
 */
function splitV8Body(body: string): { fn: string; location: string } {
  const open = body.search(/\s\(/);
  if (open <= 0 || !body.endsWith(")")) return { fn: "", location: body };
  const fn = body
    .slice(0, open)
    .replace(/^async\s+/, "")
    .replace(/^new\s+/, "");
  return {
    fn,
    location: body
      .slice(open)
      .replace(/^\s+\(/, "")
      .slice(0, -1),
  };
}

/**
 * Primer frame propio del stack, normalizado a `funcion@archivo` sin linea, columna ni rutas
 * absolutas (estable entre despliegues). Acepta el formato de V8 (`at fn (file:1:2)`) y el de los
 * navegadores (`fn@https://host/file.js:1:2`). Devuelve "" si no hay un frame utilizable.
 */
export function cleanFrame(stack: string | null | undefined): string {
  if (!stack) return "";
  for (const line of clipStackForFingerprint(stack).split("\n").slice(1)) {
    const v8 = FRAME_LINE.exec(line);
    if (v8) {
      const body = (v8[1] ?? "").trim();
      if (body.includes("node:internal") || body.includes("node_modules")) continue;
      const { fn, location } = splitV8Body(body);
      return `${fn}@${baseName(location)}`;
    }
    const browser = /^\s*([^@\s]*)@(.+)$/.exec(line);
    if (browser) {
      if (browser[2]?.includes("node_modules")) continue;
      return `${browser[1] ?? ""}@${baseName(browser[2] ?? "")}`;
    }
  }
  return "";
}

/**
 * Agrupa errores iguales: hash de tipo de error + primer frame limpio + ruta normalizada. No incluye
 * el mensaje (puede llevar datos) ni el tenant (la unicidad es por `(tenantId, fingerprint)`).
 */
export function computeFingerprint(input: {
  errorType: string;
  stack?: string | null;
  route?: string | null;
}): string {
  const parts = [
    input.errorType,
    cleanFrame(clipStackForFingerprint(input.stack)),
    input.route ? normalizeRoute(input.route) : "",
  ];
  return createHash("sha256").update(parts.join("\u0000")).digest("hex");
}
