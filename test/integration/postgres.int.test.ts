import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

describe("arnes de integracion · Postgres real (Testcontainers)", () => {
  let pg: TestPostgres;

  beforeAll(async () => {
    pg = await startPostgres();
  });

  afterAll(async () => {
    await pg.stop();
  });

  it("es Postgres 16", async () => {
    const client = await pg.connect();
    try {
      const { rows } = await client.query<{ server_version: string }>("SHOW server_version");
      expect(rows[0]?.server_version.startsWith("16.")).toBe(true);
    } finally {
      await client.end();
    }
  });

  it("unaccent funciona: SELECT unaccent('árbol') devuelve 'arbol'", async () => {
    const client = await pg.connect();
    try {
      const { rows } = await client.query<{ result: string }>("SELECT unaccent('árbol') AS result");
      expect(rows[0]?.result).toBe("arbol");
    } finally {
      await client.end();
    }
  });

  it("pg_trgm esta instalada y similarity() la usa", async () => {
    const client = await pg.connect();
    try {
      const { rows } = await client.query<{ extname: string }>(
        "SELECT extname FROM pg_extension WHERE extname IN ('unaccent','pg_trgm') ORDER BY extname",
      );
      expect(rows.map((r) => r.extname)).toEqual(["pg_trgm", "unaccent"]);
      const sim = await client.query<{ s: number }>("SELECT similarity('crespo', 'crespo') AS s");
      expect(sim.rows[0]?.s).toBe(1);
    } finally {
      await client.end();
    }
  });

  it("stop() es idempotente", async () => {
    const other = await startPostgres();
    await other.stop();
    await expect(other.stop()).resolves.toBeUndefined();
  });
});
