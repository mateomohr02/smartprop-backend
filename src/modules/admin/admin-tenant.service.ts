import {
  ADMIN_AUDIT_ACTIONS,
  DOMAIN_TAKEN_CODE,
  EMAIL_SENDER_OUTSIDE_DOMAIN_CODE,
  activationBlockersToFieldErrors,
  buildAdminTenantFeaturesDto,
  buildBillingNotices,
  buildChecklistDto,
  buildOnboardCommand,
  checkAdminStatusChange,
  checkEmailSenderDomain,
  checkTenantActivation,
  computeTenantHealth,
  domainUniquenessKey,
  emailStatusAfterSenderChange,
  featuresFromSnapshot,
  initialOnboardingSteps,
  reasonForAdminStatus,
  releaseBranchForWave,
  summarizeOnboarding,
  toBillingAccessDto,
  toOnboardingSummaryDto,
  type ActivationCheck,
  type AdminChangeTenantStatus,
  type AdminTenantDetailDto,
  type AdminTenantFeaturesDto,
  type AdminTenantListDto,
  type AdminTenantListQuery,
  type CreateAdminTenant,
  type CreateAdminTenantResultDto,
  type TenantEmailSenderDto,
  type TenantHealthDto,
  type UpdateAdminTenant,
  type UpdateTenantEmailSender,
  type UpdateTenantFeatures,
  type SetEmailDomainStatus,
  type SetTenantComplimentaryRequest,
} from "@smartprop/shared";
import { isDeepStrictEqual } from "node:util";
import { UniqueConstraintError, type Sequelize } from "sequelize";
import { DeploymentModel } from "../../db/models/deployment.model.js";
import { OnboardingChecklistItemModel } from "../../db/models/onboarding-checklist-item.model.js";
import { OnboardingRunModel } from "../../db/models/onboarding-run.model.js";
import { SubscriptionModel } from "../../db/models/subscription.model.js";
import { TenantSiteModel } from "../../db/models/tenant-site.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import type { AdminBillingSource } from "../../db/repositories/admin-billing.repository.js";
import type { AdminTenantRepository } from "../../db/repositories/admin-tenant.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import type { ErrorDetail } from "../../shared/errors/AppError.js";
import { scrubText } from "../../shared/errorlog/index.js";
import { CodedError, notFound } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { requireContext } from "../../shared/tenancy/index.js";
import { enqueueSiteRevalidation } from "../site-editor/site-editor.revalidation.js";
import { auditAdmin } from "./admin.audit.js";
import {
  parseOnboardingSteps,
  parseSmoke,
  toChecklistRow,
  withDerivedEmailItem,
} from "./admin.mapper.js";

export interface AdminTenantServiceDeps {
  sequelize: Sequelize;
  tenants: AdminTenantRepository;
  billing: AdminBillingSource;
  clock: Clock;
}

/** Columnas de `Tenant` que el backoffice lee: NUNCA `revalidateSecretEnc` ni `siteApiKeyEnc`. */
const TENANT_ATTRIBUTES = [
  "id",
  "slug",
  "timezone",
  "status",
  "statusReason",
  "domain",
  "siteUrl",
  "legalName",
  "cuit",
  "brokerLicense",
  "vercelProjectId",
  "wave",
  "emailFromAddress",
  "emailFromName",
  "emailReplyTo",
  "emailDomainStatus",
  "complimentaryReason",
  "complimentarySince",
  "createdAt",
  "updatedAt",
] as const;

const conflict = (message: string, field: string, code?: string): CodedError => {
  const detail: ErrorDetail & { code?: string } = {
    field,
    message,
    ...(code === undefined ? {} : { code }),
  };
  return new CodedError(message, 409, "CONFLICT", [detail]);
};

const invalid = (field: string, message: string, code: string): CodedError => {
  const detail: ErrorDetail & { code: string } = { field, message, code };
  return new CodedError("Datos invalidos", 422, "VALIDATION_ERROR", [detail]);
};

function waveOf(raw: string | null): number {
  return raw === "0" ? 0 : 1;
}

export function toEmailSenderDto(tenant: TenantModel): TenantEmailSenderDto {
  return {
    fromAddress: tenant.emailFromAddress,
    fromName: tenant.emailFromName,
    replyTo: tenant.emailReplyTo,
    domainStatus: tenant.emailDomainStatus,
  };
}

/**
 * Backoffice de inmobiliarias (B1; M9-02, D1, D15, D20). Corre en la transaccion del request con el contexto `superadmin`
 * (JWT `aud=admin`, 2FA completo): lee y escribe `Tenant` y lee/escribe lo minimo del resto (ver las politicas de las
 * migraciones 042-045). Un `:id` inexistente responde 404. NUNCA lee `User`, `Invitation` ni datos de leads (SEC-15): el
 * alta no recibe ni guarda al dueno (su email viaja solo como argumento del comando `onboard`). Cada accion deja su
 * `AuditLog` sin datos personales.
 */
export function createAdminTenantService({
  sequelize,
  tenants,
  billing,
  clock,
}: AdminTenantServiceDeps) {
  async function findTenant(id: string, lock = false): Promise<TenantModel> {
    const { transaction } = requireContext();
    const tenant = await TenantModel.findOne({
      where: { id },
      attributes: [...TENANT_ATTRIBUTES],
      ...(lock ? { lock: transaction.LOCK.UPDATE, transaction } : {}),
    });
    if (!tenant) throw notFound();
    return tenant;
  }

  async function assertDomainFree(domain: string, exceptTenantId: string | null): Promise<void> {
    const owners = await tenants.tenantIdsWithDomainKey(domainUniquenessKey(domain));
    if (owners.some((id) => id !== exceptTenantId)) {
      throw conflict("Ese dominio ya pertenece a otra inmobiliaria", "domain", DOMAIN_TAKEN_CODE);
    }
  }

  async function checklistRows(tenant: TenantModel) {
    const rows = await OnboardingChecklistItemModel.findAll({ where: { tenantId: tenant.id } });
    return withDerivedEmailItem(rows.map(toChecklistRow), tenant);
  }

  async function health(tenant: TenantModel): Promise<TenantHealthDto> {
    const counts = await tenants.healthCounts(tenant.id);
    const last = await DeploymentModel.findOne({
      where: { tenantId: tenant.id },
      order: [
        ["startedAt", "DESC"],
        ["id", "DESC"],
      ],
      attributes: ["status"],
    });
    const run = await OnboardingRunModel.findOne({ where: { tenantId: tenant.id } });
    const onboardingFailed =
      run !== null && summarizeOnboarding(parseOnboardingSteps(run.steps)).status === "failed";
    return computeTenantHealth({
      tenantStatus: tenant.status,
      openErrors: counts.openErrors,
      failedJobs: counts.failedJobs,
      lastDeploymentStatus: last?.status ?? null,
      onboardingFailed,
      emailDomainStatus: tenant.emailDomainStatus,
    });
  }

  async function featuresOf(tenantId: string): Promise<AdminTenantFeaturesDto> {
    const subscription = await billing.findSubscription(tenantId);
    const overrides = await billing.listFeatureOverrides(tenantId);
    return buildAdminTenantFeaturesDto(subscription?.featuresSnapshot ?? null, overrides);
  }

  async function detailOf(id: string): Promise<AdminTenantDetailDto> {
    const tenant = await findTenant(id);
    const site = await TenantSiteModel.findOne({
      where: { tenantId: id },
      attributes: [
        "tenantId",
        "draftConfig",
        "publishedConfig",
        "publishedVersion",
        "publishedAt",
        "draftUpdatedAt",
      ],
    });
    const deployment = await DeploymentModel.findOne({
      where: { tenantId: id },
      order: [
        ["startedAt", "DESC"],
        ["id", "DESC"],
      ],
    });
    const run = await OnboardingRunModel.findOne({ where: { tenantId: id } });
    const checklist = buildChecklistDto(await checklistRows(tenant));
    const subscription = await billing.findSubscription(id);
    const wave = waveOf(tenant.wave);
    const draft = site?.draftConfig ?? null;
    const published = site?.publishedConfig ?? null;
    const brand = (published ?? draft) as { brand?: { name?: unknown } } | null;
    const name = typeof brand?.brand?.name === "string" ? brand.brand.name : null;
    return {
      id: tenant.id,
      slug: tenant.slug,
      name,
      timezone: tenant.timezone,
      status: tenant.status,
      statusReason: tenant.statusReason,
      access: toBillingAccessDto(tenant.status),
      domain: tenant.domain,
      siteUrl: tenant.siteUrl,
      vercelProjectId: tenant.vercelProjectId,
      wave,
      branch: releaseBranchForWave(wave),
      legalName: tenant.legalName,
      cuit: tenant.cuit,
      brokerLicense: tenant.brokerLicense,
      emailSender: toEmailSenderDto(tenant),
      subscription: subscription?.summary ?? null,
      complimentary:
        tenant.complimentaryReason !== null && tenant.complimentarySince !== null
          ? {
              reason: tenant.complimentaryReason,
              since: tenant.complimentarySince.toISOString(),
            }
          : null,
      notices: buildBillingNotices({
        status: tenant.status,
        currentPeriodEnd: subscription?.summary.currentPeriodEnd ?? null,
      }),
      features: await featuresOf(id),
      site: {
        publishedVersion: site && site.publishedVersion > 0 ? site.publishedVersion : null,
        publishedAt: site?.publishedAt ? site.publishedAt.toISOString() : null,
        hasUnpublishedChanges: draft !== null && !isDeepStrictEqual(draft, published),
        draftUpdatedAt: site?.draftUpdatedAt ? site.draftUpdatedAt.toISOString() : null,
      },
      health: await health(tenant),
      lastDeployment: deployment
        ? {
            version: deployment.version,
            status: deployment.status,
            branch: releaseBranchForWave(deployment.wave),
            finishedAt: deployment.finishedAt ? deployment.finishedAt.toISOString() : null,
          }
        : null,
      onboarding: run
        ? {
            steps: toOnboardingSummaryDto(parseOnboardingSteps(run.steps)),
            checklistDone: checklist.done,
            checklistTotal: checklist.total,
          }
        : null,
      createdAt: tenant.createdAt.toISOString(),
      updatedAt: tenant.updatedAt.toISOString(),
    };
  }

  return {
    /** B1 · lista con filtros (estado, plan, tanda, dominio de email), busqueda y orden. */
    async list(query: AdminTenantListQuery): Promise<AdminTenantListDto> {
      const tenantIds =
        query.planSlug === undefined ? null : await billing.tenantIdsWithPlan(query.planSlug);
      const { rows, total } = await tenants.list({
        search: query.search,
        status: query.status,
        tenantIds,
        wave: query.wave,
        emailDomainStatus: query.emailDomainStatus,
        sort: query.sort,
        order: query.order,
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
      });
      const plans = await billing.planSlugs(rows.map((row) => row.id));
      const items = rows.map((row) => {
        const steps =
          row.onboardingSteps === null ? null : parseOnboardingSteps(row.onboardingSteps);
        const onboardingFailed = steps !== null && summarizeOnboarding(steps).status === "failed";
        return {
          id: row.id,
          slug: row.slug,
          name: row.name,
          status: row.status,
          planSlug: plans.get(row.id) ?? null,
          domain: row.domain,
          emailDomainStatus: row.emailDomainStatus,
          siteVersion: row.siteVersion,
          deployedVersion: row.deployedVersion,
          wave: waveOf(row.wave),
          onboarding: steps === null ? null : toOnboardingSummaryDto(steps),
          healthLevel: computeTenantHealth({
            tenantStatus: row.status,
            openErrors: row.openErrors,
            failedJobs: row.failedJobs,
            lastDeploymentStatus: row.lastDeploymentStatus,
            onboardingFailed,
            emailDomainStatus: row.emailDomainStatus,
          }).level,
          createdAt: new Date(row.createdAt).toISOString(),
        };
      });
      return {
        items,
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.ceil(total / query.pageSize),
      };
    },

    /** B1 · detalle del tenant. */
    detail: (id: string): Promise<AdminTenantDetailDto> => detailOf(id),

    /** B1 · salud tecnica del tenant (senales de `computeTenantHealth`). */
    async health(id: string): Promise<TenantHealthDto> {
      return health(await findTenant(id));
    },

    /**
     * B1 · alta (L09 paso H). Crea `Tenant` en `provisioning` y devuelve el comando `onboard`. NO recibe ni guarda al
     * dueno (SEC-15): su email va como argumento del comando, en la terminal del superadmin. El `TenantSite` y el resto
     * lo crea el script.
     */
    async create(
      actor: SessionLocals,
      input: CreateAdminTenant,
    ): Promise<CreateAdminTenantResultDto> {
      if (await TenantModel.count({ where: { slug: input.slug } })) {
        throw conflict("Ya existe una inmobiliaria con ese identificador", "slug");
      }
      await assertDomainFree(input.domain, null);
      try {
        const tenant = await TenantModel.create({
          slug: input.slug,
          timezone: input.timezone,
          status: "provisioning",
          domain: input.domain,
          siteUrl: null,
          legalName: input.legalName ?? null,
          cuit: input.cuit ?? null,
          brokerLicense: input.brokerLicense ?? null,
          revalidateSecretEnc: null,
          siteApiKeyEnc: null,
          vercelProjectId: null,
          wave: String(input.wave),
          emailFromAddress: input.emailSender?.fromAddress ?? null,
          emailFromName: input.emailSender?.fromName ?? null,
          emailReplyTo: input.emailSender?.replyTo ?? null,
          emailDomainStatus: "unverified",
        });
        await auditAdmin(actor, {
          action: ADMIN_AUDIT_ACTIONS.tenantCreate,
          entity: "Tenant",
          entityId: tenant.id,
          after: { status: "provisioning", wave: input.wave, timezone: input.timezone },
        });
        return {
          id: tenant.id,
          slug: tenant.slug,
          status: "provisioning",
          onboardCommand: buildOnboardCommand(tenant.slug),
        };
      } catch (error) {
        if (error instanceof UniqueConstraintError) {
          throw conflict("Ya existe una inmobiliaria con ese identificador o dominio", "slug");
        }
        throw error;
      }
    },

    /** B1 · edicion de identidad, tanda y remitente. El identificador (slug) no cambia. */
    async update(
      actor: SessionLocals,
      id: string,
      input: UpdateAdminTenant,
    ): Promise<AdminTenantDetailDto> {
      const tenant = await findTenant(id, true);
      const changed: string[] = [];
      if (input.domain !== undefined && input.domain !== tenant.domain) {
        await assertDomainFree(input.domain, tenant.id);
        // El remitente tiene que seguir siendo del dominio de la inmobiliaria.
        const sender =
          input.emailSender ??
          (tenant.emailFromAddress ? { fromAddress: tenant.emailFromAddress } : null);
        if (sender && checkEmailSenderDomain(sender, input.domain) !== null) {
          throw invalid(
            "domain",
            "El remitente de email actual no es del dominio nuevo: actualizalo junto con el dominio",
            EMAIL_SENDER_OUTSIDE_DOMAIN_CODE,
          );
        }
        tenant.domain = input.domain;
        changed.push("domain");
      }
      if (input.timezone !== undefined && input.timezone !== tenant.timezone) {
        tenant.timezone = input.timezone;
        changed.push("timezone");
      }
      for (const field of ["legalName", "cuit", "brokerLicense"] as const) {
        if (input[field] !== undefined && input[field] !== tenant[field]) {
          tenant[field] = input[field] ?? null;
          changed.push(field);
        }
      }
      if (input.wave !== undefined && String(input.wave) !== tenant.wave) {
        tenant.wave = String(input.wave);
        changed.push("wave");
      }
      if (input.emailSender !== undefined) {
        const domain = tenant.domain;
        if (domain === null || checkEmailSenderDomain(input.emailSender, domain) !== null) {
          throw invalid(
            "emailSender.fromAddress",
            "El remitente debe ser una direccion del dominio de la inmobiliaria",
            EMAIL_SENDER_OUTSIDE_DOMAIN_CODE,
          );
        }
        tenant.emailDomainStatus = emailStatusAfterSenderChange({
          previousAddress: tenant.emailFromAddress,
          nextAddress: input.emailSender.fromAddress,
          previousStatus: tenant.emailDomainStatus,
        });
        tenant.emailFromAddress = input.emailSender.fromAddress;
        tenant.emailFromName = input.emailSender.fromName;
        tenant.emailReplyTo = input.emailSender.replyTo;
        changed.push("emailSender");
      }
      try {
        if (changed.length > 0) await tenant.save();
      } catch (error) {
        if (error instanceof UniqueConstraintError) {
          throw conflict(
            "Ese dominio ya pertenece a otra inmobiliaria",
            "domain",
            DOMAIN_TAKEN_CODE,
          );
        }
        throw error;
      }
      // Solo los NOMBRES de los campos: ni razon social, ni CUIT, ni matricula, ni direcciones en el registro.
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.tenantUpdate,
        entity: "Tenant",
        entityId: tenant.id,
        after: { changed },
      });
      return detailOf(id);
    },

    /**
     * B1 · cambio de estado MANUAL (L11 + D15). La matriz de cambios permitidos y las condiciones de activacion
     * (`provisioning` -> `active`) son las de `packages/shared`. Un cambio manual deja `statusReason = admin_action`
     * (salvo volver a `active`), asi un pago posterior no lo desbloquea.
     */
    async changeStatus(
      actor: SessionLocals,
      id: string,
      input: AdminChangeTenantStatus,
    ): Promise<AdminTenantDetailDto> {
      const tenant = await findTenant(id, true);
      const from = tenant.status;
      let activation: ActivationCheck | undefined;
      if (from === "provisioning" && input.to === "active") {
        const run = await OnboardingRunModel.findOne({ where: { tenantId: id } });
        activation = checkTenantActivation({
          domain: tenant.domain,
          onboardingSteps: run ? parseOnboardingSteps(run.steps) : initialOnboardingSteps(),
          checklist: await checklistRows(tenant),
          emailDomainStatus: tenant.emailDomainStatus,
          smoke: run ? parseSmoke(run.smoke) : null,
        });
      }
      const check = checkAdminStatusChange({
        from,
        to: input.to,
        ...(activation ? { activation } : {}),
      });
      if (!check.ok) {
        if (check.code === "ACTIVATION_BLOCKED") {
          throw new CodedError(
            "El tenant todavia no se puede activar",
            409,
            "ACTIVATION_BLOCKED",
            activationBlockersToFieldErrors(check.blockers),
          );
        }
        throw new CodedError("El cambio de estado no esta permitido", 409, "INVALID_TRANSITION");
      }
      const previousReason = tenant.statusReason;
      tenant.status = check.next;
      tenant.statusReason = reasonForAdminStatus(check.next);
      await tenant.save();
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.tenantStatusChange,
        entity: "Tenant",
        entityId: tenant.id,
        before: { status: from, statusReason: previousReason },
        // La nota es texto libre del superadmin: pasa por el limpiador de datos personales (emails, telefonos).
        after: {
          status: check.next,
          statusReason: tenant.statusReason,
          note: scrubText(input.note, 500),
        },
      });
      return detailOf(id);
    },

    /**
     * D45 · pone la marca de bonificada (con motivo) o cambia el motivo si ya estaba (la fecha de alta se conserva). Solo el
     * superadmin (el trigger `tenant_protect_columns` la protege del resto). Una inmobiliaria dada de baja (`canceled`,
     * `purged`) no admite la marca (409, como la configuracion), ni una que ya paga (suscripcion con `providerSubscriptionId`:
     * 409 `SUBSCRIPTION_ACTIVE`). Repetir el mismo pedido no cambia nada ni audita. El
     * `AuditLog` NO lleva el texto del motivo: vive solo en `Tenant.complimentaryReason`.
     */
    async setComplimentary(
      actor: SessionLocals,
      id: string,
      input: SetTenantComplimentaryRequest,
    ): Promise<AdminTenantDetailDto> {
      const tenant = await findTenant(id, true);
      if (tenant.status === "canceled" || tenant.status === "purged") {
        throw new CodedError(
          "La inmobiliaria esta dada de baja: no admite la bonificacion",
          409,
          "INVALID_TRANSITION",
        );
      }
      // Ya paga: no se bonifica una suscripcion confirmada con Mercado Pago (la marca no la cancela ni la ignora).
      const subscription = await SubscriptionModel.findOne({
        where: { tenantId: id },
        attributes: ["id", "tenantId", "providerSubscriptionId"],
        transaction: requireContext().transaction,
      });
      if (subscription !== null && subscription.providerSubscriptionId !== null) {
        throw new CodedError(
          "La inmobiliaria ya paga una suscripción: no se puede bonificar",
          409,
          "SUBSCRIPTION_ACTIVE",
        );
      }
      const wasMarked = tenant.complimentaryReason !== null;
      if (wasMarked && tenant.complimentaryReason === input.reason) return detailOf(id);
      tenant.complimentaryReason = input.reason;
      if (!wasMarked || tenant.complimentarySince === null) {
        tenant.complimentarySince = clock.now();
      }
      await tenant.save();
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.tenantComplimentarySet,
        entity: "Tenant",
        entityId: tenant.id,
        before: { complimentary: wasMarked },
        after: { complimentary: true },
      });
      return detailOf(id);
    },

    /** D45 · quita la marca de bonificada. Idempotente: sin marca no cambia nada ni audita. */
    async clearComplimentary(actor: SessionLocals, id: string): Promise<AdminTenantDetailDto> {
      const tenant = await findTenant(id, true);
      if (tenant.complimentaryReason === null) return detailOf(id);
      tenant.complimentaryReason = null;
      tenant.complimentarySince = null;
      await tenant.save();
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.tenantComplimentaryCleared,
        entity: "Tenant",
        entityId: tenant.id,
        before: { complimentary: true },
        after: { complimentary: false },
      });
      return detailOf(id);
    },

    /** B1 · features efectivas (plan + add-ons). */
    async features(id: string): Promise<AdminTenantFeaturesDto> {
      await findTenant(id);
      return featuresOf(id);
    },

    /** B1 · reemplaza los add-ons y features a medida; invalida la cache del sitio (cambian las secciones visibles). */
    async updateFeatures(
      actor: SessionLocals,
      id: string,
      input: UpdateTenantFeatures,
    ): Promise<AdminTenantFeaturesDto> {
      await findTenant(id, true);
      // Lo que el plan ya otorga (snapshot o filas `plan`) no se vuelve a cargar como add-on ni se pisa.
      const subscription = await billing.findSubscription(id);
      const granted = new Set<string>([
        ...featuresFromSnapshot(subscription?.featuresSnapshot ?? null),
        ...(await billing.listFeatureOverrides(id))
          .filter((row) => row.source === "plan")
          .map((row) => row.featureKey),
      ]);
      const clashes = input.features
        .map((row, index) => ({ row, index }))
        .filter(({ row }) => granted.has(row.featureKey));
      if (clashes.length > 0) {
        throw new CodedError(
          "El plan del cliente ya incluye esas funcionalidades",
          409,
          "CONFLICT",
          clashes.map(({ index }) => ({
            field: `features.${String(index)}.featureKey`,
            message: "El plan del cliente ya incluye esta funcionalidad",
          })),
        );
      }
      await billing.replaceFeatureOverrides(id, input.features);
      await enqueueSiteRevalidation(
        { tenantId: id, event: "site.features_changed" },
        clock,
        sequelize,
      );
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.tenantFeaturesUpdate,
        entity: "TenantFeature",
        entityId: id,
        // Solo las claves de funcionalidad y si estan activas: la `config` libre no se copia al registro.
        after: {
          features: input.features.map((f) => ({
            key: f.featureKey,
            enabled: f.enabled,
            source: f.source,
          })),
        },
      });
      return featuresOf(id);
    },

    /** Remitente de los emails del tenant (solo el superadmin lo cambia, RT-09). */
    async updateEmailSender(
      actor: SessionLocals,
      id: string,
      input: UpdateTenantEmailSender,
    ): Promise<TenantEmailSenderDto> {
      const tenant = await findTenant(id, true);
      if (tenant.domain === null) {
        throw conflict("Primero cargá el dominio propio de la inmobiliaria", "domain");
      }
      if (checkEmailSenderDomain(input, tenant.domain) !== null) {
        throw invalid(
          "fromAddress",
          "El remitente debe ser una direccion del dominio de la inmobiliaria",
          EMAIL_SENDER_OUTSIDE_DOMAIN_CODE,
        );
      }
      const before = tenant.emailDomainStatus;
      tenant.emailDomainStatus = emailStatusAfterSenderChange({
        previousAddress: tenant.emailFromAddress,
        nextAddress: input.fromAddress,
        previousStatus: before,
      });
      tenant.emailFromAddress = input.fromAddress;
      tenant.emailFromName = input.fromName;
      tenant.emailReplyTo = input.replyTo;
      await tenant.save();
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.tenantEmailSenderUpdate,
        entity: "Tenant",
        entityId: tenant.id,
        before: { domainStatus: before },
        after: { domainStatus: tenant.emailDomainStatus },
      });
      return toEmailSenderDto(tenant);
    },

    /** Estado del dominio de email (`verified` habilita el envio desde el dominio del tenant). */
    async setEmailDomainStatus(
      actor: SessionLocals,
      id: string,
      input: SetEmailDomainStatus,
    ): Promise<TenantEmailSenderDto> {
      const tenant = await findTenant(id, true);
      if (input.status === "verified" && tenant.emailFromAddress === null) {
        throw conflict("Primero cargá el remitente de email", "status");
      }
      const before = tenant.emailDomainStatus;
      if (before !== input.status) {
        tenant.emailDomainStatus = input.status;
        await tenant.save();
      }
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.tenantEmailDomainStatus,
        entity: "Tenant",
        entityId: tenant.id,
        before: { domainStatus: before },
        after: { domainStatus: input.status },
      });
      return toEmailSenderDto(tenant);
    },
  };
}

export type AdminTenantService = ReturnType<typeof createAdminTenantService>;
