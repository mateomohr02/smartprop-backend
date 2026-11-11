import type { Reporter, TestModule } from "vitest/node";

/**
 * Reporter de las suites bloqueantes (integracion y aislamiento): ademas del resultado normal,
 * hace fallar la corrida (exit code 1) si
 *  - no se ejecuto ninguna prueba (0 pruebas = suite vacia = falsa seguridad), o
 *  - alguna prueba quedo saltada (`skip`, `todo`, o un `beforeAll` que fallo y arrastro a las demas).
 * Una prueba saltada en una compuerta de seguridad es un hueco, no un exito.
 */
export default class StrictReporter implements Reporter {
  onTestRunEnd(testModules: ReadonlyArray<TestModule>): void {
    let total = 0;
    const skipped: string[] = [];
    for (const module of testModules) {
      for (const test of module.children.allTests()) {
        total += 1;
        if (test.result().state === "skipped")
          skipped.push(`${module.moduleId} > ${test.fullName}`);
      }
    }

    const problems: string[] = [];
    if (total === 0)
      problems.push("0 pruebas ejecutadas: una suite bloqueante no puede estar vacia.");
    if (skipped.length > 0) {
      problems.push(
        `${skipped.length} prueba(s) saltada(s) o no ejecutadas (si vienen de un beforeAll que fallo, ` +
          `revise Docker y el error de arranque):`,
        ...skipped.slice(0, 20).map((name) => `  - ${name}`),
      );
      if (skipped.length > 20) problems.push(`  ... y ${skipped.length - 20} mas`);
    }
    if (problems.length > 0) {
      console.error(`\n[strict-reporter] LA SUITE FALLA:\n${problems.join("\n")}\n`);
      process.exitCode = 1;
    }
  }
}
