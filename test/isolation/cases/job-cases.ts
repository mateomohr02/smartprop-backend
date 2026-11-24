import { randomBytes, randomUUID } from "node:crypto";
import { OUTBOX_JOB_TYPES, type OutboxJobType } from "@smartprop/shared";
import type { Sequelize } from "sequelize";
import { expect } from "vitest";
import { FakeEmailSender } from "../../../src/integrations/email/index.js";
import { FakeSiteRevalidator } from "../../../src/integrations/revalidate/index.js";
import { createDefaultCatalogReferenceRegistry } from "../../../src/modules/catalog/catalog-references.js";
import { createAesGcmCipher } from "../../../src/shared/crypto/index.js";
import { createAdminAlertHandler } from "../../../src/worker/handlers/admin-alert.handler.js";
import { createEmailHandler } from "../../../src/worker/handlers/email.handler.js";
import { createRevalidateHandler } from "../../../src/worker/handlers/revalidate.handler.js";
import { reassignMergedNeighborhoods } from "../../../src/worker/jobs/reassign-neighborhoods.js";
import { checkMetricPartitionHorizon } from "../../../src/worker/jobs/check-metric-partition-horizon.js";
import { createErrorLogService } from "../../../src/shared/errorlog/index.js";
import { anonymizeCommercialInquiries } from "../../../src/worker/jobs/anonymize-commercial-inquiries.js";
import { summarizeMetrics } from "../../../src/worker/jobs/summarize-metrics.js";
import { FakeExportStorage, exportKeyFor } from "../../../src/integrations/export-storage/index.js";
import { runBillingLifecycle } from "../../../src/worker/jobs/billing-lifecycle.js";
import { createExportHandler } from "../../../src/worker/handlers/export.handler.js";
import { reconcilePayments } from "../../../src/worker/jobs/reconcile-payments.js";
import { runBillingPendingPoll } from "../../../src/worker/jobs/billing-pending-poll.js";
import { readZip } from "../../../test-utils/zip.js";
import { sweepMediaOrphans } from "../../../src/worker/jobs/sweep-media-orphans.js";
import { sweepPreviewSessions } from "../../../src/worker/jobs/sweep-preview-sessions.js";
import { tenantColumnTables } from "../../../src/db/tenant-models.js";
import type { JobContext, JobHandler } from "../../../src/shared/outbox/index.js";
import { withTenantContext } from "../../../src/shared/tenancy/index.js";
import { selectRows } from "../../../test-utils/db-context.js";
import type { IsolationWorld } from "../../../test-utils/isolation-world.js";
import type { Clock } from "../../../src/shared/clock/index.js";

/**
 * REGISTRO DE COBERTURA DE JOBS (SEC-09 y SEC-12).
 *
 * Cada tipo de job del outbox (`OUTBOX_JOB_TYPES`, en `packages/shared`) y cada cron que la app registre
 * necesita una entrada aca. La suite corre el job para el tenant A con datos de B presentes y verifica que
 * B no cambio. Un tipo o cron registrado sin entrada hace FALLAR `pnpm test:isolation`.
 *
 * Mientras un handler no exista, su entrada usa un handler de REFERENCIA (`referenceHandler`): hace lo que
 * hara cualquier handler real (abre `withTenantContext(job.tenantId)` y lee/escribe) y registra lo que
 * ve. Cuando el hito que implementa el handler lo agregue, reemplace `handler` por el real (importado de
 * `src/`) para que la suite pruebe el codigo de verdad.
 */

export interface JobObservation {
  jobId: string;
  jobTenantId: string | null;
  /** `tenantId` de todas las filas de tenant que el handler pudo ver. */
  seenTenantIds: string[];
  /** Filas de OTRO tenant que el handler logro modificar (debe ser 0). */
  crossTenantWrites: number;
}

export interface JobCase {
  /** Que hace el job (para el reporte). */
  description: string;
  /** Construye el handler a probar. `observe` recibe lo que el handler vio (solo el de referencia lo usa). */
  handler: (world: IsolationWorld, observe: (observation: JobObservation) => void) => JobHandler;
  /** Los jobs globales (sin tenant) solo existen para `admin_alert`. */
  hasGlobalJobs?: boolean;
  /** Siembra (idempotente, como `migrator`) lo que el handler necesita en A y B ANTES de tomar la foto de B. */
  prepare?: (world: IsolationWorld) => Promise<void>;
  /** Payload de los jobs sembrados (por defecto `{}`): un handler real puede exigir su forma. */
  payload?: Record<string, unknown>;
  /**
   * Payload POR TENANT (`null` = job global): para handlers cuyos ids pertenecen a cada tenant (p. ej. el `leadId` de
   * cada uno). Si esta, manda sobre `payload`. Se llama despues de `prepare`.
   */
  payloadFor?: (world: IsolationWorld, tenantId: string | null) => Promise<Record<string, unknown>>;
}

/** Handler de referencia: el patron que debe seguir un handler real (un tenant por transaccion). */
export function referenceHandler(
  sequelize: Sequelize,
  allTenantIds: () => string[],
  observe: (observation: JobObservation) => void,
): JobHandler {
  return async (job: JobContext) => {
    const observation: JobObservation = {
      jobId: job.id,
      jobTenantId: job.tenantId,
      seenTenantIds: [],
      crossTenantWrites: 0,
    };
    if (job.tenantId !== null) {
      await withTenantContext(sequelize, job.tenantId, async ({ transaction }) => {
        const seen = new Set<string>();
        for (const table of tenantColumnTables()) {
          const rows = await selectRows<{ tenantId: string | null }>(
            sequelize,
            `SELECT DISTINCT "tenantId" FROM "${table}"`,
            { transaction },
          );
          for (const row of rows) if (row.tenantId) seen.add(row.tenantId);
        }
        observation.seenTenantIds = [...seen];
        for (const other of allTenantIds().filter((id) => id !== job.tenantId)) {
          const [, meta] = await sequelize.query(
            `UPDATE "User" SET "name" = "name" WHERE "tenantId" = $1`,
            { bind: [other], transaction },
          );
          observation.crossTenantWrites += (meta as { rowCount: number }).rowCount;
        }
      });
    } else {
      // Job global (sin tenant): corre sin contexto de tenant y no debe ver ninguna fila de tenant.
      const seen = new Set<string>();
      for (const table of tenantColumnTables()) {
        const rows = await selectRows<{ tenantId: string | null }>(
          sequelize,
          `SELECT DISTINCT "tenantId" FROM "${table}" WHERE "tenantId" IS NOT NULL`,
        );
        for (const row of rows) if (row.tenantId) seen.add(row.tenantId);
      }
      observation.seenTenantIds = [...seen];
    }
    observe(observation);
  };
}

const REVALIDATE_CIPHER = createAesGcmCipher([randomBytes(32).toString("base64")]);
const sitesReady = new WeakSet<IsolationWorld>();

/** Dominio y secreto de revalidacion de A y B (solo el superadmin modifica esas columnas de `Tenant`). */
async function ensureSites(world: IsolationWorld): Promise<void> {
  if (sitesReady.has(world)) return;
  await world.migrator.query("BEGIN");
  try {
    await world.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
    for (const tenant of [world.seed.a.id, world.seed.b.id]) {
      await world.migrator.query(
        `UPDATE "Tenant" SET "domain" = $2, "revalidateSecretEnc" = $3 WHERE "id" = $1`,
        [
          tenant,
          `iso-${tenant.slice(0, 8)}.example.com`,
          REVALIDATE_CIPHER.encrypt(randomBytes(12).toString("hex"), tenant),
        ],
      );
    }
    await world.migrator.query("COMMIT");
  } catch (error) {
    await world.migrator.query("ROLLBACK");
    throw error;
  }
  sitesReady.add(world);
}

/** Un tipo nuevo en `OUTBOX_JOB_TYPES` rompe la compilacion hasta que se agregue aca (Record exhaustivo). */
export const OUTBOX_JOB_CASES: Record<OutboxJobType, JobCase> = {
  email: {
    description:
      "Emails de leads (M5-03, L03): handler REAL con el envio falso; cada job lee el lead de SU tenant y escribe solo a usuarios o contactos de ese tenant.",
    async payloadFor(world, tenantId) {
      const { rows } = await world.migrator.query<{ leadId: string; activityId: string }>(
        `SELECT l."id" AS "leadId", a."id" AS "activityId"
           FROM "Lead" l JOIN "LeadActivity" a ON a."leadId" = l."id" AND a."type" = 'inquiry'
          WHERE l."tenantId" = $1 ORDER BY a."createdAt", a."id" LIMIT 1`,
        [tenantId],
      );
      return { template: "lead_new", ...rows[0]! };
    },
    handler: (world, observe) => {
      const sender = new FakeEmailSender();
      const handler = createEmailHandler({
        sequelize: world.sequelize,
        sender,
        logger: { info() {}, warn() {} },
        maxAttempts: 3,
        fallbackFromAddress: "avisos@smartprop.example.com",
        confirmationPerTenantPerHour: 60,
      });
      return async (job: JobContext) => {
        const before = sender.sent.length;
        await handler(job);
        // Los destinatarios del aviso son usuarios del tenant: de ahi sale el tenant de lo que el handler toco.
        const seen = new Set<string>();
        for (const mail of sender.sent.slice(before)) {
          const { rows } = await world.migrator.query<{ tenantId: string }>(
            `SELECT "tenantId" FROM "User" WHERE "email" = $1`,
            [mail.to[0]],
          );
          for (const row of rows) seen.add(row.tenantId);
        }
        expect(sender.sent.length, "el aviso no se envio").toBeGreaterThan(before);
        observe({
          jobId: job.id,
          jobTenantId: job.tenantId,
          seenTenantIds: [...seen],
          crossTenantWrites: 0,
        });
      };
    },
  },
  revalidate: {
    description:
      "Revalidacion del sitio del tenant (L08, M3-05): handler REAL con el sitio falso; los tags llevan solo el tenant del job.",
    payload: { propertyId: randomUUID(), event: "listing.updated" },
    prepare: ensureSites,
    handler: (world, observe) => {
      const site = new FakeSiteRevalidator();
      const handler = createRevalidateHandler({
        sequelize: world.sequelize,
        revalidator: site,
        cipher: REVALIDATE_CIPHER,
        logger: { info() {}, warn() {} },
        maxAttempts: 3,
      });
      return async (job: JobContext) => {
        const callsBefore = site.calls.length;
        await handler(job);
        const seen = new Set<string>();
        for (const call of site.calls.slice(callsBefore)) {
          for (const tag of call.tags) {
            const match = /^tenant:([0-9a-f-]{36}):/.exec(tag);
            if (match?.[1]) seen.add(match[1]);
          }
        }
        observe({
          jobId: job.id,
          jobTenantId: job.tenantId,
          seenTenantIds: [...seen],
          crossTenantWrites: 0,
        });
      };
    },
  },
  export: {
    description:
      "Exportacion a pedido (M8-04, D24): handler REAL con el almacen falso; el archivo de A lleva solo datos de A (los leads, propiedades y notas de B no aparecen) y se guarda en la carpeta de A.",
    async prepare(world) {
      for (const tenant of [world.seed.a, world.seed.b]) {
        // Un pedido activo por tenant (D25): se quitan los pedidos de corridas anteriores (queda el sembrado, ya sin descargas).
        await world.migrator.query(
          `DELETE FROM "DataExport" WHERE "tenantId" = $1 AND "id" <> $2`,
          [tenant.id, tenant.exportId],
        );
        await world.migrator.query(
          `INSERT INTO "DataExport" ("tenantId","datasets") VALUES ($1, ARRAY['properties','listings','leads','posts'])`,
          [tenant.id],
        );
      }
    },
    async payloadFor(world, tenantId) {
      const { rows } = await world.migrator.query<{ id: string }>(
        `SELECT "id" FROM "DataExport" WHERE "tenantId" = $1 AND "status" = 'requested'
          ORDER BY "requestedAt" DESC, "id" LIMIT 1`,
        [tenantId],
      );
      return { exportId: rows[0]!.id };
    },
    handler: (world, observe) => {
      const storage = new FakeExportStorage();
      const handler = createExportHandler({
        sequelize: world.sequelize,
        storage,
        logger: { info() {}, warn() {} },
        maxAttempts: 3,
      });
      return async (job: JobContext) => {
        await handler(job);
        // El job encola el aviso `export_ready` (otro job `email`, con su propio handler): se retira para que la corrida de la suite
        // cuente solo el job `export`; el aviso se prueba en `export.int.test.ts`.
        const notices = await world.migrator.query(
          `DELETE FROM "OutboxJob" WHERE "tenantId" = $1 AND "type" = 'email' AND "idempotencyKey" LIKE '%:billing:export:%'`,
          [job.tenantId],
        );
        expect(notices.rowCount, "el job encola el aviso de exportacion lista").toBe(1);
        const key = exportKeyFor(job.tenantId!, String(job.payload.exportId));
        const stored = storage.files.get(key);
        expect(stored, "el job guarda el archivo en la carpeta del tenant del job").toBeDefined();
        const files = readZip(stored!.body);
        const text = Object.values(files)
          .map((buffer) => buffer.toString("utf8"))
          .join("\n");
        // El contenido de cada tenant se reconoce por sus marcadores sembrados (contacto, nota del blog).
        const seen = new Set<string>();
        for (const tenant of [world.seed.a, world.seed.b]) {
          if (text.includes(tenant.contactName) || text.includes(tenant.postTitle))
            seen.add(tenant.id);
        }
        expect(text, "el archivo lleva los datos del tenant del job").toContain(
          world.seed.a.id === job.tenantId ? world.seed.a.contactName : world.seed.b.contactName,
        );
        observe({
          jobId: job.id,
          jobTenantId: job.tenantId,
          seenTenantIds: [...seen],
          crossTenantWrites: 0,
        });
      };
    },
  },
  admin_alert: {
    description:
      "Alerta por email al equipo de SmartProp (M5-03, D21.1): handler REAL con el envio falso; el aviso de un tenant lleva solo el slug de SU tenant y el global no lleva ninguno.",
    hasGlobalJobs: true,
    payloadFor(_world, tenantId) {
      return Promise.resolve(
        tenantId === null
          ? { template: "superadmin_2fa_locked", userId: randomUUID(), kind: "lock_first" }
          : { neighborhoodId: randomUUID(), event: "neighborhood.pending_review" },
      );
    },
    handler: (world, observe) => {
      const sender = new FakeEmailSender();
      const handler = createAdminAlertHandler({
        sequelize: world.sequelize,
        sender,
        logger: { info() {}, warn() {} },
        fromAddress: "avisos@smartprop.example.com",
        recipients: ["alertas@smartprop.example.com"],
      });
      return async (job: JobContext) => {
        const before = sender.sent.length;
        await handler(job);
        expect(sender.sent.length, "la alerta no se envio").toBe(before + 1);
        // El tenant que el handler leyo sale del `slug` del cuerpo (un job global no lee ninguno).
        const slug = /Inmobiliaria: (\S+)/.exec(sender.sent[before]!.text)?.[1];
        const seen: string[] = [];
        if (slug) {
          const { rows } = await world.migrator.query<{ id: string }>(
            `SELECT "id" FROM "Tenant" WHERE "slug" = $1`,
            [slug],
          );
          seen.push(...rows.map((row) => row.id));
        }
        observe({
          jobId: job.id,
          jobTenantId: job.tenantId,
          seenTenantIds: seen,
          crossTenantWrites: 0,
        });
      };
    },
  },
};

async function expectHorizonAlert(world: IsolationWorld): Promise<void> {
  const { rows } = await world.migrator.query<{ tenantId: string | null; message: string }>(
    `SELECT "tenantId", "message" FROM "ErrorLog" WHERE "errorType" LIKE 'MetricPartitionHorizon%'`,
  );
  expect(rows.length, "la verificacion no dejo su alerta").toBeGreaterThan(0);
  for (const row of rows) {
    // Alerta global (sin tenant) y sin ningun dato personal.
    expect(row.tenantId).toBeNull();
    expect(row.message).not.toMatch(/@|\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/);
  }
}

/** Tipos de job que la suite exige cubrir. */
export const REQUIRED_JOB_TYPES: readonly string[] = OUTBOX_JOB_TYPES;

export interface CronCase {
  description: string;
  /** Corre el cron SOLO para `tenantIds` (el contrato: un cron recorre tenants con system + una transaccion por tenant). */
  run: (world: IsolationWorld, clock: Clock, tenantIds: readonly string[]) => Promise<void>;
  /** Siembra (idempotente, como `migrator`) lo que el cron necesita en A y B ANTES de tomar la foto de B. */
  prepare?: (world: IsolationWorld) => Promise<void>;
  /** Comprobaciones extra tras la corrida (lo que la foto de la base no ve, p. ej. el proveedor de medios). */
  verify?: (world: IsolationWorld) => Promise<void> | void;
  /**
   * Comprobaciones tras una pasada sobre TODOS los tenants (A y B): cada uno se proceso bajo SU contexto (M3-07).
   * Detecta un cron que, al recorrer varios tenants, usa el contexto de uno solo o se salta a otro.
   */
  verifyAll?: (world: IsolationWorld) => Promise<void> | void;
}

/**
 * Crons registrados con `cronTask("nombre", ...)`. Hoy no hay ninguno; cuando un hito agregue uno, debe
 * agregar aca su caso (la suite lo exige).
 */
/** Dia (hora de Cordoba/Sao Paulo, UTC-3) que el cron `metrics-summary` resume en la suite: ya vencido al reloj de la suite. */
const SUMMARY_DAY = "2026-11-10";

async function summaryDays(world: IsolationWorld, tenantId: string): Promise<string[]> {
  const { rows } = await world.migrator.query<{ day: string }>(
    `SELECT "day"::text AS day FROM "MetricSummaryDay" WHERE "tenantId" = $1 AND "day" = $2`,
    [tenantId, SUMMARY_DAY],
  );
  return rows.map((row) => row.day);
}

/** Ids fijos de las consultas comerciales de la suite (la tabla es global: la siembra es idempotente). */
const OLD_INQUIRY = "c0c0c0c0-0000-4000-8000-0000000000a1";
const RECENT_INQUIRY = "c0c0c0c0-0000-4000-8000-0000000000a2";

async function verifyCommercialRetention(world: IsolationWorld): Promise<void> {
  const { rows } = await world.migrator.query<{
    id: string;
    name: string | null;
    anonymizedAt: Date | null;
  }>(`SELECT "id","name","anonymizedAt" FROM "CommercialInquiry" WHERE "id" = ANY($1::uuid[])`, [
    [OLD_INQUIRY, RECENT_INQUIRY],
  ]);
  const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
  expect(byId[OLD_INQUIRY]?.anonymizedAt, "la de mas de 90 dias se anonimiza").not.toBeNull();
  expect(byId[OLD_INQUIRY]?.name).toBeNull();
  expect(byId[RECENT_INQUIRY]?.anonymizedAt, "la reciente no se toca").toBeNull();
}

/** Pagos que `billing-reconcile` ve en el proveedor falso: uno aprobado por tenant (A y B), con ids propios de la suite. */
/** Instante de la suite de crons (el mismo reloj que `jobs.iso.test.ts`). */
const START_ISO = "2026-11-11T12:00:00.000Z";
const RECONCILE_PAYMENT = (key: "a" | "b"): string => `mp-pay-iso-cron-${key}`;

async function lifecycleState(world: IsolationWorld, tenantId: string) {
  const { rows } = await world.migrator.query<{
    status: string;
    subscription: string;
    notices: string;
  }>(
    `SELECT t."status", s."status" AS subscription,
            (SELECT count(*) FROM "OutboxJob" o WHERE o."tenantId" = t."id" AND o."type" = 'email'
                AND o."idempotencyKey" LIKE '%:billing:%')::text AS notices
       FROM "Tenant" t JOIN "Subscription" s ON s."tenantId" = t."id" WHERE t."id" = $1`,
    [tenantId],
  );
  const row = rows[0]!;
  return { status: row.status, subscription: row.subscription, notices: Number(row.notices) };
}

async function billingState(world: IsolationWorld, tenantId: string) {
  const { rows } = await world.migrator.query<{
    status: string;
    periodEnd: string;
    payments: string;
  }>(
    `SELECT t."status", s."currentPeriodEnd"::text AS "periodEnd",
            (SELECT count(*) FROM "Payment" p WHERE p."tenantId" = t."id" AND p."providerPaymentId" LIKE 'mp-pay-iso-cron-%')::text AS payments
       FROM "Tenant" t JOIN "Subscription" s ON s."tenantId" = t."id" WHERE t."id" = $1`,
    [tenantId],
  );
  return rows[0]!;
}

/** Cobro de configuracion pendiente de cada tenant en la suite de `billing-pending-poll`. */
const POLL_PREFERENCE = (key: "a" | "b"): string => `pref-iso-poll-${key}`;
const POLL_PAYMENT = (key: "a" | "b"): string => `mp-pay-iso-poll-${key}`;

async function pollState(world: IsolationWorld, tenantId: string) {
  const { rows } = await world.migrator.query<{ status: string; payments: string }>(
    `SELECT c."status",
            (SELECT count(*) FROM "Payment" p WHERE p."chargeId" = c."id")::text AS payments
       FROM "Charge" c WHERE c."tenantId" = $1 AND c."providerPreferenceId" LIKE 'pref-iso-poll-%'`,
    [tenantId],
  );
  return rows[0]!;
}

export const CRON_CASES: Record<string, CronCase> = {
  "billing-pending-poll": {
    description:
      "Cobros pendientes (D43.6): `system` solo lista tenants; cada uno consulta SUS cobros en SU transaccion. El pago aprobado de A (aprobacion demorada) lo aplica solo en A; el de B espera a su turno.",
    async prepare(world) {
      const { migrator, billing } = world;
      billing.provider.reset();
      await migrator.query(
        `DELETE FROM "Payment" WHERE "providerPaymentId" LIKE 'mp-pay-iso-poll-%'`,
      );
      for (const key of ["a", "b"] as const) {
        const tenant = world.seed[key];
        await migrator.query(`DELETE FROM "Charge" WHERE "tenantId" = $1`, [tenant.id]);
        const { rows } = await migrator.query<{ id: string }>(
          `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","priceVariant",
             "providerPreferenceId","checkoutUrl","expiresAt","createdAt")
           VALUES ($1,'setup','pending',$2,'monthly',777700,'list',$3,'https://www.mercadopago.com.ar/x',
             $4::timestamptz + interval '1 day',$4::timestamptz - interval '1 hour') RETURNING "id"`,
          [tenant.id, world.seed.plans[tenant.planSlug], POLL_PREFERENCE(key), START_ISO],
        );
        billing.provider.setPayment({
          providerPaymentId: POLL_PAYMENT(key),
          status: "approved",
          amount: 777_700,
          currency: "ARS",
          externalReference: `chg:${rows[0]!.id}`,
          providerSubscriptionId: null,
          createdAt: START_ISO,
          approvedAt: START_ISO,
        });
      }
    },
    async run(world, clock, tenantIds) {
      const summary = await runBillingPendingPoll(
        { sequelize: world.sequelize, provider: world.billing.provider },
        clock,
        { tenantIds },
      );
      if (summary.tenantErrors > 0) throw new Error("billing-pending-poll fallo");
    },
    async verify(world) {
      expect(
        await pollState(world, world.seed.a.id),
        "A se proceso: cobro pagado y su Payment",
      ).toEqual({
        status: "paid",
        payments: "1",
      });
      expect(await pollState(world, world.seed.b.id), "B no se toco").toEqual({
        status: "pending",
        payments: "0",
      });
    },
    async verifyAll(world) {
      for (const key of ["a", "b"] as const) {
        expect(
          await pollState(world, world.seed[key].id),
          `${key}: cada tenant se procesa en SU transaccion`,
        ).toEqual({ status: "paid", payments: "1" });
      }
    },
  },
  "billing-lifecycle": {
    description:
      "Ciclo de vida por suscripcion (L11, M8-04): `system` solo lista tenants; cada uno avanza SUS plazos en SU transaccion. A (vencido hace 21 dias) llega a `site_suspended` con sus avisos; B no se toca hasta que le toque.",
    async prepare(world) {
      const { migrator } = world;
      await migrator.query(`DELETE FROM "OutboxJob" WHERE "idempotencyKey" LIKE '%:billing:%'`);
      await migrator.query("BEGIN");
      try {
        await migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
        await migrator.query(
          `UPDATE "Tenant" SET "status" = 'active' WHERE "id" = ANY($1::uuid[])`,
          [[world.seed.a.id, world.seed.b.id]],
        );
        await migrator.query("COMMIT");
      } catch (error) {
        await migrator.query("ROLLBACK");
        throw error;
      }
      // Dia 0 = 2026-10-21; al reloj de la suite (2026-11-11) pasaron 21 dias: vencen los plazos de 0, 7 y 15.
      await migrator.query(
        `UPDATE "Subscription" SET "status" = 'active', "currentPeriodEnd" = '2026-10-20'`,
      );
    },
    async run(world, clock, tenantIds) {
      const summary = await runBillingLifecycle(
        { sequelize: world.sequelize, storage: world.exportStorage },
        clock,
        { tenantIds },
      );
      if (summary.tenantErrors > 0) throw new Error("billing-lifecycle fallo");
    },
    async verify(world) {
      expect(
        await lifecycleState(world, world.seed.a.id),
        "A avanzo hasta la suspension del sitio",
      ).toEqual({
        status: "site_suspended",
        subscription: "past_due",
        notices: 3,
      });
      expect(await lifecycleState(world, world.seed.b.id), "B no se toco").toEqual({
        status: "active",
        subscription: "active",
        notices: 0,
      });
    },
    async verifyAll(world) {
      for (const key of ["a", "b"] as const) {
        expect(
          await lifecycleState(world, world.seed[key].id),
          `${key}: cada tenant avanza en SU transaccion, con sus propios avisos`,
        ).toEqual({ status: "site_suspended", subscription: "past_due", notices: 3 });
      }
    },
  },
  "billing-reconcile": {
    description:
      "Conciliacion diaria de pagos con Mercado Pago (D16, M8-03): `system` solo lista tenants; cada uno se concilia en SU transaccion por el camino del webhook. El pago perdido de A reactiva solo a A; el de B espera a su turno.",
    async prepare(world) {
      const { migrator, billing } = world;
      billing.provider.reset();
      // Pizarra limpia: A y B vencidos ayer, sin pagos de esta suite y con su pago aprobado esperando en Mercado Pago.
      await migrator.query(
        `DELETE FROM "Payment" WHERE "providerPaymentId" LIKE 'mp-pay-iso-cron-%'`,
      );
      await migrator.query("BEGIN");
      try {
        await migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
        await migrator.query(
          `UPDATE "Tenant" SET "status" = 'past_due' WHERE "id" = ANY($1::uuid[])`,
          [[world.seed.a.id, world.seed.b.id]],
        );
        await migrator.query("COMMIT");
      } catch (error) {
        await migrator.query("ROLLBACK");
        throw error;
      }
      await migrator.query(`UPDATE "Subscription" SET "currentPeriodEnd" = '2026-11-10'`);
      for (const key of ["a", "b"] as const) {
        const tenant = world.seed[key];
        const { rows } = await migrator.query<{ priceSnapshot: number }>(
          `SELECT "priceSnapshot" FROM "Subscription" WHERE "id" = $1`,
          [tenant.subscriptionId],
        );
        const externalReference = `sub:${tenant.subscriptionId}`;
        billing.provider.setPayment({
          providerPaymentId: RECONCILE_PAYMENT(key),
          status: "approved",
          amount: rows[0]!.priceSnapshot,
          currency: "ARS",
          externalReference,
          providerSubscriptionId: tenant.providerSubscriptionId,
          createdAt: START_ISO,
          approvedAt: START_ISO,
        });
        billing.provider.setSubscription({
          providerSubscriptionId: tenant.providerSubscriptionId,
          status: "authorized",
          amount: rows[0]!.priceSnapshot,
          currency: "ARS",
          externalReference,
          nextPaymentDay: "2026-12-10",
        });
      }
    },
    async run(world, clock, tenantIds) {
      const summary = await reconcilePayments(
        { sequelize: world.sequelize, provider: world.billing.provider },
        clock,
        { tenantIds },
      );
      if (summary.tenantErrors > 0) throw new Error("billing-reconcile fallo");
    },
    async verify(world) {
      const a = await billingState(world, world.seed.a.id);
      expect(a, "A se concilio: pago registrado y tenant reactivado").toEqual({
        status: "active",
        periodEnd: "2026-12-09",
        payments: "1",
      });
      const b = await billingState(world, world.seed.b.id);
      expect(b, "B no se toco: sigue vencido y sin su pago").toEqual({
        status: "past_due",
        periodEnd: "2026-11-10",
        payments: "0",
      });
    },
    async verifyAll(world) {
      for (const key of ["a", "b"] as const) {
        expect(
          await billingState(world, world.seed[key].id),
          `${key}: cada tenant se concilia en SU transaccion`,
        ).toEqual({ status: "active", periodEnd: "2026-12-09", payments: "1" });
      }
    },
  },
  "commercial-retention": {
    description:
      "Retencion de consultas comerciales (M10-02, D6): tabla GLOBAL, una transaccion `system` y sin recorrer tenants; anonimiza solo las de 90 dias o mas y no toca ningun dato de A ni de B.",
    async prepare(world) {
      const m = world.migrator;
      await m.query("BEGIN");
      try {
        await m.query(`SELECT set_config('app.role', 'system', true)`);
        for (const [id, createdAt] of [
          [OLD_INQUIRY, "2026-01-01T12:00:00Z"],
          [RECENT_INQUIRY, "2026-11-10T12:00:00Z"],
        ] as const) {
          await m.query(
            `INSERT INTO "CommercialInquiry" ("id","name","email","message","consentTextVersion","createdAt","updatedAt")
             VALUES ($1,'Persona de retencion','retencion@example.com','Mensaje de retencion',1,$2,$2) ON CONFLICT DO NOTHING`,
            [id, createdAt],
          );
        }
        await m.query("COMMIT");
      } catch (error) {
        await m.query("ROLLBACK");
        throw error;
      }
    },
    async run(world, clock) {
      // La tabla es global: el cron no recibe ni usa tenantes.
      await anonymizeCommercialInquiries({ sequelize: world.sequelize }, clock);
    },
    verify: verifyCommercialRetention,
    verifyAll: verifyCommercialRetention,
  },
  "metrics-summary": {
    description:
      "Resumen nocturno de metricas y retencion del crudo (L06): `system` solo lista tenants y cada uno se resume en SU transaccion; el resumen de A no toca a B y el de B queda para cuando le toque.",
    async prepare(world) {
      const { migrator } = world;
      // Pizarra limpia de resumenes y un evento crudo y una busqueda de cada tenant en el dia a resumir (12:00Z = 09:00 locales).
      await migrator.query(
        `DELETE FROM "MetricSummaryDay"; DELETE FROM "MetricSummary"; DELETE FROM "SearchSummary"`,
      );
      await migrator.query(`DELETE FROM "MetricEvent" WHERE "occurredAt" < '2026-11-11T00:00:00Z'`);
      await migrator.query(`DELETE FROM "SearchEvent" WHERE "occurredAt" < '2026-11-11T00:00:00Z'`);
      for (const tenant of [world.seed.a, world.seed.b]) {
        const hash = "c".repeat(64);
        await migrator.query(
          `INSERT INTO "MetricEvent" ("id","tenantId","day","eventType","pageType","device","locale","visitorDayHash","occurredAt")
           VALUES (gen_random_uuid(),$1,'${SUMMARY_DAY}','page_view','home','mobile','es',$2,'${SUMMARY_DAY}T12:00:00Z')`,
          [tenant.id, hash],
        );
        await migrator.query(
          `INSERT INTO "SearchEvent" ("tenantId","day","occurredAt","visitorDayHash","filtersKey","locale","operation","resultCount")
           VALUES ($1,'${SUMMARY_DAY}','${SUMMARY_DAY}T12:00:00Z',$2,$3,'es','sale',0)`,
          [tenant.id, hash, `iso-summary-${tenant.id}`],
        );
      }
    },
    async run(world, clock, tenantIds) {
      const summary = await summarizeMetrics({ sequelize: world.sequelize }, clock, { tenantIds });
      if (summary.tenantErrors > 0) throw new Error("metrics-summary fallo");
    },
    async verify(world) {
      expect(await summaryDays(world, world.seed.a.id), "A se resumio").toEqual([SUMMARY_DAY]);
      expect(await summaryDays(world, world.seed.b.id), "B no se toco").toEqual([]);
      const { rows } = await world.migrator.query<{ n: string }>(
        `SELECT count(*) AS n FROM "MetricSummary" WHERE "tenantId" = $1`,
        [world.seed.b.id],
      );
      expect(Number(rows[0]!.n), "B sin filas de resumen").toBe(0);
    },
    async verifyAll(world) {
      for (const tenant of [world.seed.a, world.seed.b]) {
        expect(
          await summaryDays(world, tenant.id),
          "cada tenant se resume en SU transaccion",
        ).toEqual([SUMMARY_DAY]);
        const { rows } = await world.migrator.query<{ tenantId: string; count: number }>(
          `SELECT "tenantId", "count" FROM "MetricSummary" WHERE "day" = '${SUMMARY_DAY}'`,
        );
        // Una fila por tenant, con el conteo del evento DE ESE tenant (nada cruzado).
        expect(rows.filter((r) => r.tenantId === tenant.id)).toEqual([
          { tenantId: tenant.id, count: 1 },
        ]);
      }
    },
  },
  "metrics-horizon": {
    description:
      "Horizonte de particiones de MetricEvent (SOLO LECTURA del catalogo, sin recorrer tenants): alerta en ErrorLog global y no toca ninguna fila de metricas de A ni de B.",
    async prepare(world) {
      // Un alerta previa no cuenta: se mide que la corrida deja el registro.
      await world.migrator.query(
        `DELETE FROM "ErrorLog" WHERE "errorType" = 'MetricPartitionHorizonLow'`,
      );
    },
    async run(world, clock) {
      const errorLog = createErrorLogService({ sequelize: world.sequelize, clock });
      const result = await checkMetricPartitionHorizon(
        { sequelize: world.sequelize, errorLog },
        clock,
      );
      // El mundo de pruebas solo tiene particiones de la semana: el horizonte es bajo y debe alertar.
      expect(result.level).not.toBe("ok");
    },
    async verify(world) {
      await expectHorizonAlert(world);
    },
    async verifyAll(world) {
      await expectHorizonAlert(world);
      // Las filas de metricas de ambos tenants siguen intactas.
      for (const tenant of [world.seed.a, world.seed.b]) {
        const { rows } = await world.migrator.query<{ n: string }>(
          `SELECT count(*) AS n FROM "MetricEvent" WHERE "tenantId" = $1`,
          [tenant.id],
        );
        expect(Number(rows[0]!.n), "las filas de metricas no cambian").toBeGreaterThan(0);
      }
    },
  },
  "catalog-reassign": {
    description:
      "Reasigna Property.neighborhoodId tras una fusion: una transaccion por tenant; solo A se mueve, el inmueble de B sigue en el alias.",
    async prepare(world) {
      const { migrator } = world;
      const one = async (sql: string, params: unknown[] = []): Promise<string> =>
        (await migrator.query<{ id: string }>(sql, params)).rows[0]!.id;
      await migrator.query(
        `INSERT INTO "Country" ("code","name") VALUES ('AR','Argentina') ON CONFLICT ("code") DO NOTHING`,
      );
      const country = await one(`SELECT "id" FROM "Country" WHERE "code" = 'AR'`);
      await migrator.query(
        `INSERT INTO "Province" ("countryId","externalSource","externalId","slug","name")
         VALUES ($1,'georef','iso-30','iso-er','Entre Ríos') ON CONFLICT DO NOTHING`,
        [country],
      );
      const province = await one(
        `SELECT "id" FROM "Province" WHERE "externalSource" = 'georef' AND "externalId" = 'iso-30'`,
      );
      await migrator.query(
        `INSERT INTO "Department" ("provinceId","externalSource","externalId","slug","name")
         VALUES ($1,'georef','iso-3011','iso-parana','Paraná') ON CONFLICT DO NOTHING`,
        [province],
      );
      const department = await one(
        `SELECT "id" FROM "Department" WHERE "externalSource" = 'georef' AND "externalId" = 'iso-3011'`,
      );
      await migrator.query(
        `INSERT INTO "Locality" ("departmentId","externalSource","externalId","slug","name")
         VALUES ($1,'georef','iso-301101','iso-oro-verde','Oro Verde') ON CONFLICT DO NOTHING`,
        [department],
      );
      const locality = await one(
        `SELECT "id" FROM "Locality" WHERE "externalSource" = 'georef' AND "externalId" = 'iso-301101'`,
      );
      await migrator.query(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus")
         VALUES ($1,'iso-destino','Destino','approved') ON CONFLICT DO NOTHING`,
        [locality],
      );
      const target = await one(`SELECT "id" FROM "Neighborhood" WHERE "slug" = 'iso-destino'`);
      await migrator.query(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","aliasOfId")
         VALUES ($1,'iso-alias','Alias','approved',$2) ON CONFLICT DO NOTHING`,
        [locality, target],
      );
      const alias = await one(`SELECT "id" FROM "Neighborhood" WHERE "slug" = 'iso-alias'`);
      for (const tenant of [world.seed.a, world.seed.b]) {
        await migrator.query(
          `UPDATE "Property" SET "localityId" = $2, "neighborhoodId" = $3 WHERE "id" = $1`,
          [tenant.propertyId, locality, alias],
        );
      }
    },
    async run(world, clock, tenantIds) {
      const references = createDefaultCatalogReferenceRegistry();
      const summary = await reassignMergedNeighborhoods(
        { sequelize: world.sequelize, references: references.tenantReferences() },
        clock,
        { tenantIds },
      );
      if (summary.tenantErrors > 0) throw new Error("catalog-reassign fallo");
    },
    async verify(world) {
      const { rows } = await world.migrator.query<{ tenantId: string; alias: boolean }>(
        `SELECT p."tenantId", (n."aliasOfId" IS NOT NULL) AS alias
         FROM "Property" p JOIN "Neighborhood" n ON n."id" = p."neighborhoodId"
         WHERE p."id" = ANY($1::uuid[])`,
        [[world.seed.a.propertyId, world.seed.b.propertyId]],
      );
      const byTenant = Object.fromEntries(rows.map((r) => [r.tenantId, r.alias]));
      expect(byTenant[world.seed.a.id], "A se reasigno al destino").toBe(false);
      expect(byTenant[world.seed.b.id], "B sigue en el alias").toBe(true);
    },
    async verifyAll(world) {
      const { rows } = await world.migrator.query<{ tenantId: string; alias: boolean }>(
        `SELECT p."tenantId", (n."aliasOfId" IS NOT NULL) AS alias
         FROM "Property" p JOIN "Neighborhood" n ON n."id" = p."neighborhoodId"
         WHERE p."id" = ANY($1::uuid[])`,
        [[world.seed.a.propertyId, world.seed.b.propertyId]],
      );
      const byTenant = Object.fromEntries(rows.map((r) => [r.tenantId, r.alias]));
      expect(byTenant[world.seed.a.id], "A se reasigno al destino").toBe(false);
      expect(byTenant[world.seed.b.id], "B tambien: cada tenant se procesa en SU transaccion").toBe(
        false,
      );
    },
  },
  "media-orphans": {
    description:
      "Barrido de huerfanos de Cloudinary por tenant: solo la carpeta de A; el huerfano de B sigue en el proveedor.",
    prepare(world) {
      for (const tenant of [world.seed.a, world.seed.b]) {
        world.harness.mediaStorage.addResource({
          publicId: `smartprop/${tenant.id}/properties/${tenant.propertyId}/huerfana_iso`,
          resourceType: "image",
          format: "jpg",
          bytes: 1,
          createdAt: new Date(0),
        });
      }
      return Promise.resolve();
    },
    async run(world, clock, tenantIds) {
      // Un proveedor que IGNORA el prefijo pedido y devuelve archivos de todos los tenants: la segunda defensa
      // del barrido (solo ids `smartprop/<tenant>/properties/<inmueble>/<archivo>` del tenant en proceso) debe
      // impedir que se destruya algo ajeno aunque el proveedor falle (M3-07).
      const real = world.harness.mediaStorage;
      const ignoresPrefix = new Proxy(real, {
        get(target, property) {
          if (property === "listResources") {
            return (_prefix: string, type: "image" | "video", cursor?: string) =>
              target.listResources("", type, cursor);
          }
          const value: unknown = Reflect.get(target, property, target);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      const summary = await sweepMediaOrphans(
        { sequelize: world.sequelize, storage: ignoresPrefix, graceMs: 86_400_000 },
        clock,
        { tenantIds },
      );
      if (summary.tenantErrors > 0) throw new Error("media-orphans fallo");
    },
    verify(world) {
      const storage = world.harness.mediaStorage;
      const id = (tenant: { id: string; propertyId: string }): string =>
        `smartprop/${tenant.id}/properties/${tenant.propertyId}/huerfana_iso`;
      expect(storage.hasResource(id(world.seed.a))).toBe(false);
      expect(storage.hasResource(id(world.seed.b))).toBe(true);
    },
    verifyAll(world) {
      const storage = world.harness.mediaStorage;
      for (const tenant of [world.seed.a, world.seed.b]) {
        expect(
          storage.hasResource(
            `smartprop/${tenant.id}/properties/${tenant.propertyId}/huerfana_iso`,
          ),
          "cada tenant se barre con SU carpeta",
        ).toBe(false);
      }
    },
  },
};

const PREVIEW_HASH = {
  expired: "e".repeat(64),
  alive: "f".repeat(64),
};

/** Cuantas sesiones de vista previa (vencidas o vivas, segun `which`) tiene el tenant. */
async function previewSessions(
  world: IsolationWorld,
  tenantId: string,
  which: "expired" | "alive",
): Promise<number> {
  const { rows } = await world.migrator.query<{ n: number }>(
    `SELECT count(*)::int AS n FROM "SitePreviewSession" WHERE "tenantId" = $1 AND "sessionHash" = $2`,
    [tenantId, PREVIEW_HASH[which]],
  );
  return rows[0]!.n;
}

CRON_CASES["preview-sessions"] = {
  description:
    "Limpieza de sesiones de la vista previa vencidas (M9-02): `system` solo lista tenants; cada uno se limpia en SU transaccion. Con A solo se borra la vencida de A; la de B queda hasta que le toque.",
  async prepare(world) {
    for (const tenant of [world.seed.a, world.seed.b]) {
      for (const [which, expiresAt, createdAt] of [
        ["expired", "2000-01-01T00:15:00Z", "2000-01-01T00:00:00Z"],
        ["alive", "2999-01-01T00:15:00Z", "2999-01-01T00:00:00Z"],
      ] as const) {
        await world.migrator.query(
          `INSERT INTO "SitePreviewSession" ("tenantId","sessionHash","draft","createdAt","expiresAt")
           VALUES ($1,$2,'{"preview":true}'::jsonb,$3,$4) ON CONFLICT DO NOTHING`,
          [tenant.id, PREVIEW_HASH[which], createdAt, expiresAt],
        );
      }
    }
  },
  async run(world, clock, tenantIds) {
    const summary = await sweepPreviewSessions({ sequelize: world.sequelize }, clock, {
      tenantIds,
    });
    if (summary.tenantErrors > 0) throw new Error("preview-sessions fallo");
  },
  async verify(world) {
    expect(await previewSessions(world, world.seed.a.id, "expired")).toBe(0);
    expect(await previewSessions(world, world.seed.a.id, "alive")).toBe(1);
    expect(await previewSessions(world, world.seed.b.id, "expired")).toBe(1);
    expect(await previewSessions(world, world.seed.b.id, "alive")).toBe(1);
  },
  async verifyAll(world) {
    for (const tenant of [world.seed.a, world.seed.b]) {
      expect(
        await previewSessions(world, tenant.id, "expired"),
        "cada tenant se limpia en SU transaccion",
      ).toBe(0);
      expect(await previewSessions(world, tenant.id, "alive")).toBe(1);
    }
  },
};
