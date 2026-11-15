import {
  OnboardingStepsSchema,
  SmokeResultSchema,
  initialOnboardingSteps,
  summarizeOnboarding,
  type DeploymentDto,
  type OnboardingChecklistItem,
  type OnboardingRunDto,
  type OnboardingSteps,
  type SmokeResult,
  type ChecklistItemStatus,
} from "@smartprop/shared";
import type { DeploymentRow } from "../../db/repositories/admin-deployment.repository.js";
import type { OnboardingRunModel } from "../../db/models/onboarding-run.model.js";
import type { OnboardingChecklistItemModel } from "../../db/models/onboarding-checklist-item.model.js";

/**
 * Mapeos de las filas del backoffice a los DTOs de `packages/shared/src/admin`. Sin secretos ni datos personales:
 * nunca se copian `revalidateSecretEnc`, `siteApiKeyEnc` ni nada de usuarios.
 */

/** Los pasos guardados se validan al leer; una fila corrupta se muestra como "sin avanzar" (no rompe la lista). */
export function parseOnboardingSteps(raw: unknown): OnboardingSteps {
  const parsed = OnboardingStepsSchema.safeParse(raw);
  return parsed.success ? parsed.data : initialOnboardingSteps();
}

export function parseSmoke(raw: unknown): SmokeResult | null {
  const parsed = SmokeResultSchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

export function toDeploymentDto(row: DeploymentRow): DeploymentDto {
  return {
    id: row.id,
    tenantId: row.tenantId,
    tenantSlug: row.tenantSlug,
    version: row.version,
    branch: row.branch,
    wave: row.wave,
    status: row.status,
    startedAt: new Date(row.startedAt).toISOString(),
    finishedAt: row.finishedAt === null ? null : new Date(row.finishedAt).toISOString(),
    // Una fila con un smoke que ya no cumple el contrato se muestra sin el (no rompe la respuesta).
    smoke: parseSmoke(row.smoke),
    rolledBackTo: row.rolledBackTo,
  };
}

export function toOnboardingRunDto(run: OnboardingRunModel): OnboardingRunDto {
  const steps = parseOnboardingSteps(run.steps);
  return {
    id: run.id,
    tenantId: run.tenantId,
    status: summarizeOnboarding(steps).status,
    steps,
    runs: run.runs,
    startedAt: run.startedAt.toISOString(),
    finishedAt: run.finishedAt === null ? null : run.finishedAt.toISOString(),
    updatedAt: run.updatedAt.toISOString(),
  };
}

export interface ChecklistRowLike {
  item: OnboardingChecklistItem;
  status: ChecklistItemStatus;
  note: string | null;
  completedAt: string | null;
  completedBy: string | null;
}

/**
 * `email_domain_verified` NO se marca a mano cuando el dominio ya esta verificado: se DERIVA de `Tenant.emailDomainStatus`
 * (una sola fuente de verdad). `verified` -> `done` (fecha: la ultima actualizacion del tenant, sin quien); `unverified` ->
 * lo guardado, salvo `done` (que ya no vale: el dominio dejo de estar verificado) que vuelve a `pending`. `not_applicable`
 * con su nota se respeta mientras el dominio no este verificado (la activacion lo admite).
 */
export function withDerivedEmailItem(
  rows: readonly ChecklistRowLike[],
  tenant: { emailDomainStatus: string; updatedAt: Date },
): ChecklistRowLike[] {
  const others = rows.filter((row) => row.item !== "email_domain_verified");
  const stored = rows.find((row) => row.item === "email_domain_verified");
  if (tenant.emailDomainStatus === "verified") {
    return [
      ...others,
      {
        item: "email_domain_verified",
        status: "done",
        note: null,
        completedAt: tenant.updatedAt.toISOString(),
        completedBy: null,
      },
    ];
  }
  if (stored && stored.status === "not_applicable") return [...others, stored];
  return [
    ...others,
    {
      item: "email_domain_verified",
      status: "pending",
      note: null,
      completedAt: null,
      completedBy: null,
    },
  ];
}

export function toChecklistRow(row: OnboardingChecklistItemModel): ChecklistRowLike {
  return {
    item: row.item,
    status: row.status,
    note: row.note,
    completedAt: row.completedAt === null ? null : row.completedAt.toISOString(),
    completedBy: row.completedBy,
  };
}
