import type { Migration } from "../sql.js";

/** Tabla global de infraestructura (sin `tenantId`, sin RLS): solo hashes, nunca email ni IP en claro. */
export const migration: Migration = {
  name: "004-create-login-rate-limit",
  async up(run) {
    await run(`
      CREATE TABLE "LoginRateLimit" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "keyHash" text NOT NULL,
        "windowStart" timestamptz NOT NULL,
        "attempts" integer NOT NULL DEFAULT 0,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "LoginRateLimit_key_window_key" UNIQUE ("keyHash", "windowStart"),
        CONSTRAINT "LoginRateLimit_attempts_check" CHECK ("attempts" >= 0)
      );
      -- Limpieza (retencion 24 h).
      CREATE INDEX "LoginRateLimit_windowStart_idx" ON "LoginRateLimit" ("windowStart");
    `);
  },
  async down(run) {
    await run(`DROP TABLE IF EXISTS "LoginRateLimit";`);
  },
};
