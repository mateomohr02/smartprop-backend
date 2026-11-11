import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Descubre, leyendo el codigo de `src/`, los jobs que la aplicacion REGISTRA: handlers del outbox
 * (`registry.register("tipo", ...)`) y crons (`cronTask("nombre", ...)` / `runCron("nombre", ...)`).
 * Hoy el worker arma su registro dentro de `main()` y no lo expone, asi que la forma de enumerar lo
 * registrado sin tocar codigo de la app es leer las llamadas. Si una llamada no usa un literal (no se
 * puede saber que registra), el escaneo lo informa como problema: no se acepta registrar "a ciegas".
 */
export interface SourceFile {
  file: string;
  text: string;
}

export interface Registrations {
  handlerTypes: Map<string, string>;
  cronNames: Map<string, string>;
  problems: string[];
}

const SRC_ROOT = fileURLToPath(new URL("../../../src/", import.meta.url));

export function readProductionSources(root = SRC_ROOT): SourceFile[] {
  const files: SourceFile[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) {
        files.push({
          file: full.slice(root.length).replaceAll("\\", "/"),
          text: readFileSync(full, "utf8"),
        });
      }
    }
  };
  walk(root);
  return files;
}

/** Quita comentarios (de bloque y de linea) para no confundir ejemplos de la documentacion con llamadas. */
function stripComments(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");
}

// Definiciones de la infraestructura: no son registros de jobs.
const INFRA_FILES = new Set(["shared/outbox/handlers.ts", "worker/cron.ts", "worker/scheduler.ts"]);

export function scanRegistrations(sources: readonly SourceFile[]): Registrations {
  const result: Registrations = { handlerTypes: new Map(), cronNames: new Map(), problems: [] };
  for (const { file, text } of sources) {
    if (INFRA_FILES.has(file)) continue;
    const code = stripComments(text);

    const registerCalls = [...code.matchAll(/\.register\(/g)].length;
    const registerLiterals = [...code.matchAll(/\.register\(\s*["'`]([A-Za-z_]+)["'`]/g)];
    for (const match of registerLiterals) result.handlerTypes.set(match[1]!, file);
    if (registerCalls !== registerLiterals.length) {
      result.problems.push(
        `${file}: ${registerCalls - registerLiterals.length} llamada(s) a .register(...) sin tipo literal; la suite no puede saber que job registran. Use un literal ("email").`,
      );
    }

    const cronCalls = [...code.matchAll(/(?<!function\s)\b(?:cronTask|runCron)\(/g)].length;
    const cronLiterals = [
      ...code.matchAll(/(?<!function\s)\b(?:cronTask|runCron)\(\s*["'`]([\w:.-]+)["'`]/g),
    ];
    for (const match of cronLiterals) result.cronNames.set(match[1]!, file);
    if (cronCalls !== cronLiterals.length) {
      result.problems.push(
        `${file}: ${cronCalls - cronLiterals.length} cron(s) sin nombre literal; la suite no puede saber que cron registran.`,
      );
    }
  }
  return result;
}
