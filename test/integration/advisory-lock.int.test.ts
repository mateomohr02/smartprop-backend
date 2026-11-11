import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { PgAdvisoryLocker } from "../../src/worker/advisory-lock.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

describe("PgAdvisoryLocker · perdida de sesion (Postgres real)", () => {
  let pg: TestPostgres;
  let superuser: Client;

  beforeAll(async () => {
    pg = await startPostgres();
    superuser = await pg.connect("superuser");
  });

  afterAll(async () => {
    await superuser?.end();
    await pg?.stop();
  });

  it("registra la perdida del candado (solo nombres) y se recupera al siguiente uso", async () => {
    const warnings: Array<{ obj: Record<string, unknown>; msg: string }> = [];
    const locker = new PgAdvisoryLocker(pg.appUri, {
      warn: (obj, msg) => void warnings.push({ obj, msg }),
    });
    try {
      expect(await locker.tryAcquire("cron:nocturno")).not.toBeNull();

      // Se mata la sesion que sostiene el candado (red caida, reinicio del servidor...).
      await superuser.query(
        `SELECT pg_terminate_backend(pid) FROM pg_locks
         WHERE locktype = 'advisory' AND granted AND pid <> pg_backend_pid()`,
      );
      await vi.waitFor(() => expect(warnings).toHaveLength(1));
      expect(warnings[0]).toEqual({
        obj: { locks: ["cron:nocturno"] },
        msg: "advisory lock session lost",
      });

      // La instancia se reconecta y puede volver a tomar el candado.
      const again = await locker.tryAcquire("cron:nocturno");
      expect(again).not.toBeNull();
      await again?.release();
    } finally {
      await locker.close();
    }
  });

  it("no avisa si no habia candados tomados al perder la sesion", async () => {
    const warn = vi.fn();
    const locker = new PgAdvisoryLocker(pg.appUri, { warn });
    try {
      const handle = await locker.tryAcquire("cron:otro");
      await handle?.release();
      await superuser.query(
        `SELECT pg_terminate_backend(pid) FROM pg_stat_activity
         WHERE usename = 'app' AND pid <> pg_backend_pid()`,
      );
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(warn).not.toHaveBeenCalled();
    } finally {
      await locker.close();
    }
  });
});
