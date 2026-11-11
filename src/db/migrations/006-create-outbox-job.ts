import { OUTBOX_JOB_STATUSES, OUTBOX_JOB_TYPES } from "@smartprop/shared";
import { type Migration, sqlList } from "../sql.js";

export const migration: Migration = {
  name: "006-create-outbox-job",
  async up(run) {
    await run(`
      CREATE TABLE "OutboxJob" (
        "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        "tenantId" uuid REFERENCES "Tenant" ("id"),
        "type" text NOT NULL,
        "payload" jsonb NOT NULL DEFAULT '{}'::jsonb,
        "idempotencyKey" text NOT NULL,
        "status" text NOT NULL DEFAULT 'pending',
        "attempts" integer NOT NULL DEFAULT 0,
        "nextRunAt" timestamptz NOT NULL DEFAULT now(),
        "lastError" text,
        "createdAt" timestamptz NOT NULL DEFAULT now(),
        "updatedAt" timestamptz NOT NULL DEFAULT now(),
        CONSTRAINT "OutboxJob_idempotencyKey_key" UNIQUE ("idempotencyKey"),
        CONSTRAINT "OutboxJob_type_check" CHECK ("type" IN (${sqlList(OUTBOX_JOB_TYPES)})),
        CONSTRAINT "OutboxJob_status_check" CHECK ("status" IN (${sqlList(OUTBOX_JOB_STATUSES)})),
        CONSTRAINT "OutboxJob_attempts_check" CHECK ("attempts" >= 0),
        CONSTRAINT "OutboxJob_payload_object_check" CHECK (jsonb_typeof("payload") = 'object')
      );
      -- Cola del worker (FOR UPDATE SKIP LOCKED): solo los pendientes, por orden de ejecucion.
      CREATE INDEX "OutboxJob_pending_nextRunAt_idx" ON "OutboxJob" ("nextRunAt") WHERE "status" = 'pending';
      CREATE INDEX "OutboxJob_tenantId_status_idx" ON "OutboxJob" ("tenantId", "status");
    `);
  },
  async down(run) {
    await run(`DROP TABLE IF EXISTS "OutboxJob";`);
  },
};
