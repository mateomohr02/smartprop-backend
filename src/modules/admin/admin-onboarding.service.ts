import {
  ADMIN_AUDIT_ACTIONS,
  buildChecklistDto,
  retryOnboardingSteps,
  summarizeOnboarding,
  type OnboardingChecklistDto,
  type OnboardingChecklistItem,
  type OnboardingRunDto,
  type UpdateChecklistItem,
} from "@smartprop/shared";
import { OnboardingChecklistItemModel } from "../../db/models/onboarding-checklist-item.model.js";
import { OnboardingRunModel } from "../../db/models/onboarding-run.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import type { Clock } from "../../shared/clock/index.js";
import { CodedError, notFound } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { requireContext } from "../../shared/tenancy/index.js";
import { auditAdmin } from "./admin.audit.js";
import {
  parseOnboardingSteps,
  toChecklistRow,
  toOnboardingRunDto,
  withDerivedEmailItem,
} from "./admin.mapper.js";

export interface AdminOnboardingServiceDeps {
  clock: Clock;
}

/**
 * Onboarding de un tenant desde el backoffice (L09; M9-02): la corrida de `onboard` (solo lectura y reintento; la
 * escribe el script de platform) y la checklist guiada de DNS, email y Search Console (RT-18), que SOLO el superadmin
 * escribe. Un tenant inexistente responde 404. Sin datos del dueno (SEC-15) ni secretos.
 */
export function createAdminOnboardingService({ clock }: AdminOnboardingServiceDeps) {
  async function assertTenant(tenantId: string): Promise<void> {
    if ((await TenantModel.count({ where: { id: tenantId } })) === 0) throw notFound();
  }

  async function checklist(tenantId: string): Promise<OnboardingChecklistDto> {
    const tenant = await TenantModel.findOne({ where: { id: tenantId } });
    if (!tenant) throw notFound();
    const rows = await OnboardingChecklistItemModel.findAll({ where: { tenantId } });
    return buildChecklistDto(withDerivedEmailItem(rows.map(toChecklistRow), tenant));
  }

  return {
    /** Corrida de `onboard` con el progreso por paso; `null` si el script todavia no corrio (200, no 404: el tenant existe). */
    async run(tenantId: string): Promise<OnboardingRunDto | null> {
      await assertTenant(tenantId);
      const run = await OnboardingRunModel.findOne({ where: { tenantId } });
      return run ? toOnboardingRunDto(run) : null;
    },

    /**
     * Deja los pasos fallidos (y los que quedaron "en curso" sin terminar hace demasiado) otra vez pendientes: el script
     * `onboard` es re-ejecutable y retoma desde el ultimo paso OK (FUN-12). No ejecuta nada: eso es del script.
     */
    async retry(actor: SessionLocals, tenantId: string): Promise<OnboardingRunDto> {
      await assertTenant(tenantId);
      const { transaction } = requireContext();
      const run = await OnboardingRunModel.findOne({
        where: { tenantId },
        lock: transaction.LOCK.UPDATE,
        transaction,
      });
      if (!run) throw notFound();
      const steps = parseOnboardingSteps(run.steps);
      const before = summarizeOnboarding(steps);
      if (before.status === "succeeded") {
        throw new CodedError("El onboarding ya termino", 409, "CONFLICT");
      }
      const next = retryOnboardingSteps(steps, clock.now());
      const after = summarizeOnboarding(next);
      run.steps = next;
      run.finishedAt = null;
      await run.save();
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.onboardingRetry,
        entity: "OnboardingRun",
        entityId: run.id,
        before: { status: before.status, failedStep: before.failedStep },
        after: { status: after.status, nextStep: after.nextStep },
      });
      return toOnboardingRunDto(run);
    },

    async checklist(tenantId: string): Promise<OnboardingChecklistDto> {
      await assertTenant(tenantId);
      return checklist(tenantId);
    },

    /** Marca un item como hecho, "no aplica" (con nota) o lo vuelve a pendiente. Devuelve la checklist completa. */
    async updateChecklistItem(
      actor: SessionLocals,
      tenantId: string,
      item: OnboardingChecklistItem,
      input: UpdateChecklistItem,
    ): Promise<OnboardingChecklistDto> {
      await assertTenant(tenantId);
      if (item === "email_domain_verified" && input.status === "done") {
        // Se deriva de `Tenant.emailDomainStatus`: se verifica el dominio (PUT email-domain-status), no se tilda a mano.
        throw new CodedError(
          "Este item se completa solo al verificar el dominio de email",
          409,
          "CONFLICT",
        );
      }
      const { transaction } = requireContext();
      const now = clock.now();
      const resolved = input.status !== "pending";
      const values = {
        status: input.status,
        note: input.status === "pending" ? null : input.note,
        completedAt: resolved ? now : null,
        completedBy: resolved ? actor.userId : null,
      };
      const row = await OnboardingChecklistItemModel.findOne({
        where: { tenantId, item },
        lock: transaction.LOCK.UPDATE,
        transaction,
      });
      const before = row?.status ?? "pending";
      if (row) {
        row.set(values);
        await row.save();
      } else {
        await OnboardingChecklistItemModel.create({ tenantId, item, ...values });
      }
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.onboardingChecklistUpdate,
        entity: "OnboardingRun",
        entityId: tenantId,
        before: { item, status: before },
        after: { item, status: input.status },
      });
      return checklist(tenantId);
    },
  };
}

export type AdminOnboardingService = ReturnType<typeof createAdminOnboardingService>;
