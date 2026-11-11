import { describe, expect, it } from "vitest";
import { cleanFrame, computeFingerprint, normalizeRoute } from "./fingerprint.js";
import { decideAlert } from "./errorlog.service.js";

const UUID = "0f8fad5b-d9cb-469f-a165-70867728950e";

describe("normalizeRoute", () => {
  it("reemplaza UUID, numeros, hex largo y tokens por :id", () => {
    expect(normalizeRoute(`/properties/${UUID}/photos/42`)).toBe("/properties/:id/photos/:id");
    expect(normalizeRoute("/reset/9f86d081884c7d659a2feaa0c55ad015")).toBe("/reset/:id");
    expect(normalizeRoute("/x/AbCdEfGhIjKlMnOpQrSt1234")).toBe("/x/:id");
  });

  it("descarta query y fragmento y no deja emails", () => {
    expect(normalizeRoute("/leads?email=a@example.com&page=2#top")).toBe("/leads");
    expect(normalizeRoute("/users/ana@example.com")).toBe("/users/:id");
    expect(normalizeRoute("/users/ana%40example.com")).toBe("/users/:id");
  });

  it("conserva patrones de Express y segmentos normales", () => {
    expect(normalizeRoute("/properties/:id/publish")).toBe("/properties/:id/publish");
    expect(normalizeRoute("health")).toBe("/health");
    expect(normalizeRoute("")).toBe("/");
  });
});

describe("cleanFrame", () => {
  const v8 = [
    "Error: x",
    "    at node:internal/process/task_queues:95:5",
    "    at wrap (/repo/node_modules/express/lib/router.js:1:1)",
    "    at LeadService.create (C:\\Users\\ana\\app\\src\\lead.service.ts:120:15)",
    "    at other (/app/src/other.ts:1:1)",
  ].join("\n");

  it("toma el primer frame propio sin linea, columna ni ruta absoluta", () => {
    expect(cleanFrame(v8)).toBe("LeadService.create@lead.service.ts");
    expect(cleanFrame(v8)).not.toContain("ana");
  });

  it("es estable si cambian linea y columna", () => {
    const moved = v8.replace(":120:15", ":999:3");
    expect(cleanFrame(moved)).toBe(cleanFrame(v8));
  });

  it("acepta frames anonimos y async, y el formato de navegador", () => {
    expect(cleanFrame("Error\n    at file:///app/src/a.ts:3:4")).toBe("@a.ts");
    expect(cleanFrame("Error\n    at async run (/app/src/job.ts:3:4)")).toBe("run@job.ts");
    expect(cleanFrame("Error\nrender@https://site.test/_next/static/chunk-1a2b3c4d5e.js:1:2")).toBe(
      "render@chunk.js",
    );
  });

  it("devuelve vacio sin stack utilizable", () => {
    expect(cleanFrame(null)).toBe("");
    expect(cleanFrame("Error: x")).toBe("");
    expect(cleanFrame("Error\n    at node:internal/x:1:1")).toBe("");
  });
});

describe("computeFingerprint", () => {
  const base = { errorType: "TypeError", stack: "E\n    at f (/a/b.ts:1:1)", route: "/leads/42" };

  it("es un sha256 hex determinista", () => {
    expect(computeFingerprint(base)).toMatch(/^[0-9a-f]{64}$/);
    expect(computeFingerprint(base)).toBe(computeFingerprint({ ...base }));
  });

  it("agrupa rutas con distinto ID y distinto mensaje; separa por tipo, frame y ruta", () => {
    expect(computeFingerprint({ ...base, route: "/leads/99" })).toBe(computeFingerprint(base));
    expect(computeFingerprint({ ...base, errorType: "RangeError" })).not.toBe(
      computeFingerprint(base),
    );
    expect(computeFingerprint({ ...base, stack: "E\n    at g (/a/b.ts:1:1)" })).not.toBe(
      computeFingerprint(base),
    );
    expect(computeFingerprint({ ...base, route: "/properties/1" })).not.toBe(
      computeFingerprint(base),
    );
  });

  it("no depende de datos personales de la entrada", () => {
    const withEmail = { ...base, route: "/users/ana@example.com" };
    const other = { ...base, route: "/users/beto@example.com" };
    expect(computeFingerprint(withEmail)).toBe(computeFingerprint(other));
  });
});

describe("decideAlert · un aviso por fingerprint por hora", () => {
  const HOUR = 3_600_000;
  const now = new Date("2026-11-11T12:00:00Z");
  const ago = (ms: number) => new Date(now.getTime() - ms);

  it("avisa cuando el fingerprint es nuevo", () => {
    expect(
      decideAlert({
        isNew: true,
        previousStatus: null,
        lastAlertedAt: null,
        now,
        intervalMs: HOUR,
      }),
    ).toBe(true);
  });

  it("no avisa por una repeticion de un error abierto", () => {
    expect(
      decideAlert({
        isNew: false,
        previousStatus: "open",
        lastAlertedAt: ago(5 * HOUR),
        now,
        intervalMs: HOUR,
      }),
    ).toBe(false);
  });

  it("avisa si un error resuelto reaparece y paso la hora", () => {
    const input = { isNew: false, previousStatus: "resolved" as const, now, intervalMs: HOUR };
    expect(decideAlert({ ...input, lastAlertedAt: null })).toBe(true);
    expect(decideAlert({ ...input, lastAlertedAt: ago(HOUR) })).toBe(true);
    expect(decideAlert({ ...input, lastAlertedAt: ago(HOUR - 1) })).toBe(false);
  });
});
