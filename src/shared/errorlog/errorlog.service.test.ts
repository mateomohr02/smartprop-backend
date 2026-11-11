import { describe, expect, it } from "vitest";
import type {
  ErrorLogRepository,
  ErrorLogTx,
  ExistingErrorLogRow,
  NewErrorLogRow,
} from "../../db/repositories/error-log.repository.js";
import { createErrorLogService } from "./errorlog.service.js";

const TENANT = "0f8fad5b-d9cb-469f-a165-70867728950e";
const NOW = new Date("2026-11-11T12:00:00Z");

interface Script {
  inserts: boolean[];
  existing: Array<ExistingErrorLogRow | null>;
  failWith?: unknown;
}

function fakeRepository(script: Script) {
  const calls = {
    contexts: [] as Array<string | null>,
    inserted: [] as NewErrorLogRow[],
    bumps: [] as Array<{ id: string; markAlerted: boolean }>,
  };
  const tx: ErrorLogTx = {
    insertIgnoreDuplicate: (row) => {
      calls.inserted.push(row);
      return Promise.resolve(script.inserts.shift() ?? false);
    },
    lockByFingerprint: () => Promise.resolve(script.existing.shift() ?? null),
    bumpCounter: ({ id, markAlerted }) => {
      calls.bumps.push({ id, markAlerted });
      return Promise.resolve();
    },
  };
  const repository: ErrorLogRepository = {
    withContext(tenantId, fn) {
      calls.contexts.push(tenantId);
      if (script.failWith) return Promise.reject(script.failWith as Error);
      return fn(tx);
    },
  };
  return { repository, calls };
}

const input = {
  source: "api" as const,
  errorType: "Weird Type!<>",
  message: "fallo para ana@example.com",
  stack: "E\n    at f (/app/src/x.ts:1:1)",
  route: "/leads/42?email=ana@example.com",
  method: "post",
  userId: "no-es-uuid",
  browser: "Mozilla/5.0 contacto ana@example.com",
};

describe("createErrorLogService · ramas sin base de datos", () => {
  it("exige sequelize o repository", () => {
    expect(() => createErrorLogService({})).toThrow(/sequelize o repository/);
  });

  it("limpia los datos antes de pasarlos al repositorio y usa el reloj inyectado", async () => {
    const { repository, calls } = fakeRepository({ inserts: [true], existing: [] });
    const svc = createErrorLogService({ repository, clock: { now: () => NOW } });
    const result = await svc.recordError({ ...input, tenantId: TENANT });
    expect(result).toEqual({ recorded: true, shouldAlert: true });
    expect(calls.contexts).toEqual([TENANT]);
    const row = calls.inserted[0]!;
    expect(row).toMatchObject({
      errorType: "WeirdType",
      route: "/leads/:id",
      method: "POST",
      userId: null,
      tenantId: TENANT,
      now: NOW,
    });
    expect(JSON.stringify(row)).not.toContain("ana@example.com");
  });

  it("sin tenant usa el contexto system (null) y un duplicado no avisa", async () => {
    const { repository, calls } = fakeRepository({ inserts: [false], existing: [] });
    const svc = createErrorLogService({ repository, clock: { now: () => NOW } });
    expect(await svc.recordError(input)).toEqual({ recorded: true, shouldAlert: false });
    expect(calls.contexts).toEqual([null]);
  });

  it("un tenantId invalido se trata como evento global", async () => {
    const { repository, calls } = fakeRepository({ inserts: [true], existing: [] });
    await createErrorLogService({ repository }).recordError({ ...input, tenantId: "x" });
    expect(calls.contexts).toEqual([null]);
  });

  it("reincidencia: incrementa y avisa solo si estaba resuelto y paso la hora", async () => {
    const old = new Date(NOW.getTime() - 2 * 3_600_000);
    const { repository, calls } = fakeRepository({
      inserts: [false, false],
      existing: [
        { id: "r1", status: "open", lastAlertedAt: old },
        { id: "r2", status: "resolved", lastAlertedAt: old },
      ],
    });
    const svc = createErrorLogService({ repository, clock: { now: () => NOW } });
    expect((await svc.recordError({ ...input, tenantId: TENANT })).shouldAlert).toBe(false);
    expect((await svc.recordError({ ...input, tenantId: TENANT })).shouldAlert).toBe(true);
    expect(calls.bumps).toEqual([
      { id: "r1", markAlerted: false },
      { id: "r2", markAlerted: true },
    ]);
  });

  it("si la fila desaparece entre el INSERT y el SELECT reintenta una vez y luego se rinde sin lanzar", async () => {
    const lost = fakeRepository({ inserts: [false, false], existing: [null, null] });
    expect(
      await createErrorLogService({ repository: lost.repository }).recordError({
        ...input,
        tenantId: TENANT,
      }),
    ).toEqual({ recorded: true, shouldAlert: false });
    expect(lost.calls.inserted).toHaveLength(2);

    const recovered = fakeRepository({ inserts: [false, true], existing: [null] });
    expect(
      (
        await createErrorLogService({ repository: recovered.repository }).recordError({
          ...input,
          tenantId: TENANT,
        })
      ).shouldAlert,
    ).toBe(true);
  });

  it("una violacion de unicidad global (23505) no es un fallo", async () => {
    const { repository } = fakeRepository({
      inserts: [],
      existing: [],
      failWith: { code: "23505" },
    });
    expect(await createErrorLogService({ repository }).recordError(input)).toEqual({
      recorded: true,
      shouldAlert: false,
    });
  });

  it("cualquier otro fallo devuelve recorded=false sin lanzar y loguea solo tipo y codigo", async () => {
    const lines: string[] = [];
    const { pino } = await import("pino");
    const logger = pino({ level: "warn" }, { write: (l: string) => void lines.push(l) });
    const boom = Object.assign(new Error("detalle con ana@example.com"), { code: "42501" });
    const { repository } = fakeRepository({ inserts: [], existing: [], failWith: boom });
    const result = await createErrorLogService({ repository, logger }).recordError({
      ...input,
      tenantId: TENANT,
    });
    expect(result).toEqual({ recorded: false, shouldAlert: false });
    expect(lines.join("")).toContain("42501");
    expect(lines.join("")).not.toContain("ana@example.com");
  });
});
