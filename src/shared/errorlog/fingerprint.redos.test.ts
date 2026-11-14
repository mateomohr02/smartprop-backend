import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createErrorHandler } from "../middlewares/errorHandler.js";
import {
  MAX_FINGERPRINT_STACK,
  MAX_FRAME_LINE,
  cleanFrame,
  clipStackForFingerprint,
  computeFingerprint,
} from "./fingerprint.js";
import type { ErrorRecorder, RecordErrorInput } from "./errorlog.service.js";

/**
 * Costo de una tarea: el MEJOR de 5 corridas (el tope no cambia: un retroceso catastrofico tarda mucho mas en todas; un
 * corte de CPU por otro proceso, como `pnpm test` con todos los workspaces a la vez, solo encarece algunas).
 */
function ms(task: () => void): number {
  let best = Number.POSITIVE_INFINITY;
  for (let run = 0; run < 5; run += 1) {
    const started = performance.now();
    task();
    best = Math.min(best, performance.now() - started);
  }
  return best;
}

/** Implementacion ANTERIOR de `cleanFrame` (regex cuadratica): referencia para probar que el resultado no cambia. */
function legacyCleanFrame(stack: string): string {
  const baseName = (location: string): string => {
    const withoutPosition = location.replace(/:\d+(?::\d+)?\)?$/, "").replace(/\)$/, "");
    const name = withoutPosition.split(/[\\/]/).pop() ?? "";
    return name.replace(/[-._][A-Za-z0-9]{8,}(?=\.\w+$)/, "");
  };
  for (const line of stack.split("\n").slice(1)) {
    const v8 = /^\s*at\s+(.*)$/.exec(line);
    if (v8) {
      const body = (v8[1] ?? "").trim();
      if (body.includes("node:internal") || body.includes("node_modules")) continue;
      const withFn = /^(?:async\s+)?(.+?)\s+\((.*)\)$/.exec(body);
      const fn = withFn ? (withFn[1] ?? "").replace(/^new\s+/, "") : "";
      const location = withFn ? (withFn[2] ?? "") : body;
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

/** Stacks reales (Node 22, Windows y Linux, async, constructores, navegador). */
const REAL_STACKS: readonly string[] = [
  [
    "TypeError: Cannot read properties of undefined (reading 'id')",
    "    at LeadService.create (C:\\Users\\ana\\smartprop\\apps\\api\\src\\modules\\lead\\lead.service.ts:120:15)",
    "    at async Layer.handle [as handle_request] (/app/node_modules/express/lib/router/layer.js:95:5)",
  ].join("\n"),
  [
    "Error: boom",
    "    at node:internal/process/task_queues:95:5",
    "    at wrap (/repo/node_modules/express/lib/router.js:1:1)",
    "    at new PropertyService (file:///app/dist/modules/property/property.service.js:14:9)",
  ].join("\n"),
  [
    "SequelizeDatabaseError",
    "    at async Promise.all (index 0)",
    "    at async run (/app/src/worker/job.ts:3:4)",
  ].join("\n"),
  "Error\n    at file:///app/src/a.ts:3:4",
  "Error\n    at Object.<anonymous> (/app/dist/server.js:10:3)\n    at Module._compile (node:internal/modules/cjs/loader:1554:14)",
  "Error\n    at handler (C:\\Program Files (x86)\\app\\src\\h.ts:1:2)",
  "Error\n    at Array.map (<anonymous>)\n    at run (/app/src/x.ts:9:9)",
  "Error\nrender@https://site.test/_next/static/chunk-1a2b3c4d5e.js:1:2\nother@https://site.test/b.js:3:4",
  "Error: sin frames utiles",
  "Error\n    at async (/app/src/anon.ts:5:5)",
  "Error\n    at Foo.bar [as baz] (/app/src/foo.ts:7:7)",
];

describe("cleanFrame · estabilidad del fingerprint (MEDIO-1)", () => {
  it.each(REAL_STACKS.map((stack, index) => [index, stack] as const))(
    "el frame de los stacks reales no cambia respecto de la implementacion anterior (#%i)",
    (_index, stack) => {
      expect(cleanFrame(stack)).toBe(legacyCleanFrame(stack));
    },
  );

  it("valores concretos conocidos", () => {
    expect(cleanFrame(REAL_STACKS[0])).toBe("LeadService.create@lead.service.ts");
    expect(cleanFrame(REAL_STACKS[1])).toBe("PropertyService@property.service.js");
    expect(cleanFrame(REAL_STACKS[5])).toBe("handler@h.ts");
  });

  it("el fingerprint de los stacks reales es el mismo que con la implementacion anterior", () => {
    for (const stack of REAL_STACKS) {
      const legacy = createHash("sha256")
        .update(["TypeError", legacyCleanFrame(stack), "/leads/:id"].join("\u0000"))
        .digest("hex");
      expect(computeFingerprint({ errorType: "TypeError", stack, route: "/leads/42" })).toBe(
        legacy,
      );
    }
  });
});

describe("fingerprint · costo con stacks hostiles (MEDIO-1)", () => {
  const hostile = (size: number): Array<[string, string]> => [
    ["at a (a (a (", `Error\n    ${"at a (".repeat(Math.ceil(size / 5))}`.slice(0, size + 10)],
    ["at x ( ... )", `Error\n    at x ${"(".repeat(size)})`],
    ["espacios", `Error\n    at ${" ".repeat(size)}x`],
    ["arrobas", `Error\n${"a@".repeat(size / 2)}`],
    ["multilinea", `Error\n${"    at f (/a.ts:1:1)\n".repeat(size / 20)}`],
  ];

  it.each([50_000, 200_000])("stacks de %i caracteres se procesan en menos de 50 ms", (size) => {
    for (const [label, stack] of hostile(size)) {
      cleanFrame(stack); // calentamiento
      expect(
        ms(() => cleanFrame(stack)),
        `cleanFrame ${label}`,
      ).toBeLessThan(50);
      expect(
        ms(() => computeFingerprint({ errorType: "Error", stack, route: "/x" })),
        `computeFingerprint ${label}`,
      ).toBeLessThan(50);
    }
  });

  it("el stack se recorta: 8.000 caracteres y lineas de a lo sumo 300", () => {
    const clipped = clipStackForFingerprint(`Error\n${"x".repeat(200_000)}`);
    expect(clipped.length).toBeLessThanOrEqual(MAX_FINGERPRINT_STACK);
    for (const line of clipStackForFingerprint(`Error\n    at ${"y".repeat(1_000)}\nz`).split(
      "\n",
    )) {
      expect(line.length).toBeLessThanOrEqual(MAX_FRAME_LINE);
    }
    expect(clipStackForFingerprint(null)).toBe("");
  });

  it("el errorHandler procesa un stack hostil de 200.000 caracteres en menos de 50 ms", () => {
    const calls: RecordErrorInput[] = [];
    const errorLog: ErrorRecorder = {
      recordError(input) {
        calls.push(input);
        return Promise.resolve({ recorded: true, shouldAlert: false });
      },
    };
    const handler = createErrorHandler({ errorLog, recordDedupeMs: 0 });
    const error = Object.assign(new Error("x"), {
      stack: `Error: x\n    ${"at a (".repeat(40_000)}`,
    });
    const res = {
      headersSent: false,
      setHeader: () => undefined,
      status() {
        return this;
      },
      json: () => undefined,
    };
    const req = { originalUrl: "/boom", method: "GET" };
    const run = (): void => {
      handler(error, req as never, res as never, (() => undefined) as never);
    };
    run(); // calentamiento
    expect(ms(run)).toBeLessThan(50);
    expect(calls.length).toBeGreaterThan(0);
  });
});
