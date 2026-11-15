import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * El `DELETE` sobre `MetricEvent` (migracion 023, PENDIENTE DE APROBACION DEL HUMANO) es solo para la retencion del
 * crudo con resumen. Esta prueba falla si otro archivo de `src/` borra eventos crudos: el unico lugar permitido es
 * `metric-summary.repository.ts` (`deleteSummarizedRaw`), que solo corre desde el job `metrics-summary`.
 */
const SRC = join(import.meta.dirname, "..");
const ALLOWED = new Set(["db/repositories/metric-summary.repository.ts"]);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return name.endsWith(".ts") && !name.endsWith(".test.ts") ? [path] : [];
  });
}

describe("alcance del DELETE sobre MetricEvent", () => {
  const files = sourceFiles(SRC).map((path) => ({
    path: relative(SRC, path).replaceAll("\\", "/"),
    text: readFileSync(path, "utf8"),
  }));

  it("solo el repositorio del resumen borra eventos crudos", () => {
    const offenders = files
      .filter(({ path }) => !ALLOWED.has(path))
      .filter(
        ({ path, text }) =>
          !path.startsWith("db/migrations/") &&
          (/DELETE\s+FROM\s+"?MetricEvent/i.test(text) ||
            /MetricEventModel\s*\.\s*(destroy|truncate)/.test(text) ||
            /TRUNCATE\s+"?MetricEvent/i.test(text)),
      )
      .map(({ path }) => path);
    expect(offenders).toEqual([]);
  });

  it("el repositorio permitido lo usa una sola vez y bajo el filtro de resumen (ventana de un dia resumido)", () => {
    const repository = files.find(({ path }) => ALLOWED.has(path))!;
    expect(repository.text.match(/DELETE\s+FROM\s+"MetricEvent"/g)).toHaveLength(1);
    expect(repository.text).toMatch(/"MetricSummaryDay"/);
  });

  it("solo el job del resumen llama a la retencion (`retainRaw`)", () => {
    const callers = files.filter(({ text }) => /\.retainRaw\(/.test(text)).map(({ path }) => path);
    expect(callers).toEqual(["worker/jobs/summarize-metrics.ts"]);
  });
});
