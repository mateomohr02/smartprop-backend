import { isDeepStrictEqual } from "node:util";
import {
  ADMIN_AUDIT_ACTIONS,
  MAX_SITE_VERSION,
  PREVIEW_TOKEN_TTL_SECONDS,
  TenantSiteSchema,
  buildSitePublishRevalidation,
  checkSiteRollback,
  checkTenantSiteFeatures,
  resolveEffectiveFeatures,
  siteConfigIssuesToFieldErrors,
  type PublishSiteRequest,
  type RollbackSiteRequest,
  type SaveSiteDraft,
  type SiteDraftDto,
  type SiteVersionListDto,
  type SiteVersionListQuery,
  type SitePreviewDto,
  type SitePublishResultDto,
  type FeatureKey,
  type TenantSite,
  type TenantSiteVersionDetailDto,
  type TenantSiteVersionDto,
} from "@smartprop/shared";
import { Op, UniqueConstraintError, type Sequelize } from "sequelize";
import { TenantSiteModel } from "../../db/models/tenant-site.model.js";
import { TenantSiteVersionModel } from "../../db/models/tenant-site-version.model.js";
import { TenantModel } from "../../db/models/tenant.model.js";
import type { AdminBillingSource } from "../../db/repositories/admin-billing.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { CodedError, notFound } from "../../shared/http/errors.js";
import type { SessionLocals } from "../../shared/http/locals.js";
import { requireContext } from "../../shared/tenancy/index.js";
import { auditAdmin } from "../admin/admin.audit.js";
import { enqueueSiteRevalidation } from "./site-editor.revalidation.js";
import { issuePreviewToken } from "./site-preview.token.js";

export interface SiteEditorServiceDeps {
  sequelize: Sequelize;
  billing: AdminBillingSource;
  clock: Clock;
  /** Clave con que se firma la vista previa (derivada; ver `site-preview.token.ts`). */
  previewKey: Buffer;
}

/** Ruta del sitio que canjea el token de la vista previa y abre el draft mode (M9-05 la implementa). */
export const SITE_PREVIEW_PATH = "/api/preview";

const conflict = (message: string): CodedError => new CodedError(message, 409, "CONFLICT");

/**
 * Editor del `TenantSite` (B2; L07; M9-02). Solo el superadmin (D1.7), en la transaccion del request con
 * `app.role = 'superadmin'`. El borrador vive en `TenantSite.draftConfig`; publicar escribe `publishedConfig`, guarda
 * la version N+1 en `TenantSiteVersion` (inmutable), audita y encola la revalidacion del sitio EN LA MISMA transaccion.
 * El contenido se valida con `TenantSiteSchema` de `packages/shared` antes de guardar y las secciones/idiomas con las
 * features del plan (422 por campo). Rollback = una version NUEVA que restaura el contenido de una anterior (el
 * historial no se reescribe). Cada fila de TenantSite se bloquea (`FOR UPDATE`) mientras se edita: dos
 * superadmins no se pisan (ademas, `expectedUpdatedAt` detecta el borrador cambiado por otro).
 */
export function createSiteEditorService({
  sequelize,
  billing,
  clock,
  previewKey,
}: SiteEditorServiceDeps) {
  async function findTenant(tenantId: string): Promise<TenantModel> {
    const tenant = await TenantModel.findOne({
      where: { id: tenantId },
      attributes: ["id", "slug", "siteUrl", "domain"],
    });
    if (!tenant) throw notFound();
    return tenant;
  }

  async function findSite(tenantId: string, lock: boolean): Promise<TenantSiteModel | null> {
    const { transaction } = requireContext();
    return TenantSiteModel.findOne({
      where: { tenantId },
      ...(lock ? { lock: transaction.LOCK.UPDATE, transaction } : {}),
    });
  }

  async function effectiveFeatures(tenantId: string): Promise<FeatureKey[]> {
    const subscription = await billing.findSubscription(tenantId);
    const overrides = await billing.listFeatureOverrides(tenantId);
    return resolveEffectiveFeatures(subscription?.featuresSnapshot ?? null, overrides);
  }

  /** Una config guardada que ya no cumple el contrato es un defecto del servidor (500), no un dato del request. */
  function parseStored(raw: unknown): TenantSite {
    const parsed = TenantSiteSchema.safeParse(raw);
    if (!parsed.success)
      throw new Error("La configuracion guardada del sitio no cumple el contrato");
    return parsed.data;
  }

  const positiveOrNull = (value: number | null): number | null =>
    value !== null && value > 0 ? value : null;

  const hasDraftChanges = (site: TenantSiteModel): boolean =>
    site.draftConfig !== null &&
    site.draftConfig !== undefined &&
    !isDeepStrictEqual(site.draftConfig, site.publishedConfig ?? null);

  /** Instante de la ultima edicion del borrador (o de lo publicado si nunca hubo uno): la guarda `expectedUpdatedAt`. */
  const draftUpdatedAt = (site: TenantSiteModel): string =>
    (site.draftUpdatedAt ?? site.publishedAt ?? site.createdAt).toISOString();

  async function toDraftDto(
    site: TenantSiteModel,
    features: readonly FeatureKey[],
  ): Promise<SiteDraftDto> {
    const raw = site.draftConfig ?? site.publishedConfig;
    if (raw === null || raw === undefined) throw notFound();
    const config = parseStored(raw);
    const published = site.publishedVersion > 0 ? site.publishedVersion : null;
    return {
      config,
      basedOnVersion: positiveOrNull(
        site.draftConfig ? (site.draftBasedOnVersion ?? published) : published,
      ),
      publishedVersion: published,
      updatedAt: draftUpdatedAt(site),
      updatedBy: site.draftUpdatedBy,
      hasUnpublishedChanges: hasDraftChanges(site),
      featureIssues: checkTenantSiteFeatures(config, features),
    };
  }

  function assertFresh(site: TenantSiteModel | null, expected: string | undefined): void {
    if (expected !== undefined && (site === null || draftUpdatedAt(site) !== expected)) {
      throw conflict("El borrador cambio mientras lo editabas: recargalo y volve a intentar");
    }
  }

  function assertPlanAllows(config: TenantSite, features: readonly FeatureKey[]): void {
    const issues = checkTenantSiteFeatures(config, features);
    if (issues.length > 0) {
      throw new CodedError(
        "La configuracion incluye funcionalidades que el plan del cliente no habilita",
        422,
        "VALIDATION_ERROR",
        siteConfigIssuesToFieldErrors(issues),
      );
    }
  }

  function toVersionDto(row: TenantSiteVersionModel, current: number): TenantSiteVersionDto {
    return {
      version: row.version,
      status: row.status,
      isCurrent: row.version === current,
      restoredFromVersion: row.restoredFromVersion,
      authorId: row.authorId,
      createdAt: row.createdAt.toISOString(),
      publishedAt: row.publishedAt.toISOString(),
      note: row.note,
    };
  }

  /** Publicar el contenido `config` como la version `version` (publicacion normal o rollback). */
  async function writeVersion(input: {
    actor: SessionLocals;
    tenantId: string;
    site: TenantSiteModel;
    /** Contenido TAL COMO ESTA guardado (jsonb): lo publicado y el borrador quedan iguales, sin reescribir por Zod. */
    raw: Record<string, unknown>;
    version: number;
    status: "published" | "rolled_back";
    restoredFromVersion: number | null;
    note: string | undefined;
    resetDraft: boolean;
  }): Promise<Date> {
    const { site, tenantId, version } = input;
    const now = clock.now();
    await TenantSiteVersionModel.create({
      tenantId,
      version,
      status: input.status,
      restoredFromVersion: input.restoredFromVersion,
      authorId: input.actor.userId,
      note: input.note ?? null,
      config: input.raw,
      publishedAt: now,
    });
    site.set({
      publishedConfig: input.raw,
      publishedVersion: version,
      publishedAt: now,
      draftBasedOnVersion: version,
    });
    if (input.resetDraft) {
      site.set({ draftConfig: input.raw, draftUpdatedAt: now, draftUpdatedBy: input.actor.userId });
    }
    await site.save();
    await enqueueSiteRevalidation(
      {
        tenantId,
        event: input.status === "published" ? "site.published" : "site.rolled_back",
        idempotencyKey: buildSitePublishRevalidation(tenantId, version).idempotencyKey,
      },
      clock,
      sequelize,
    );
    return now;
  }

  return {
    /** Borrador actual (o lo publicado si nunca se edito) con las funcionalidades que el plan no habilita. */
    async getDraft(tenantId: string): Promise<SiteDraftDto> {
      await findTenant(tenantId);
      const site = await findSite(tenantId, false);
      if (!site) throw notFound();
      return toDraftDto(site, await effectiveFeatures(tenantId));
    },

    /** L07 paso 2-4 · valida con `TenantSiteSchema` (ya hecho por el body) y con el plan; guarda el borrador. */
    async saveDraft(
      actor: SessionLocals,
      tenantId: string,
      input: SaveSiteDraft,
    ): Promise<SiteDraftDto> {
      await findTenant(tenantId);
      const features = await effectiveFeatures(tenantId);
      assertPlanAllows(input.config, features);
      const site = await findSite(tenantId, true);
      // Con un borrador ya guardado, `expectedUpdatedAt` es OBLIGATORIO: sin el, dos superadmins se pisarian a ciegas.
      if (site?.draftConfig && input.expectedUpdatedAt === undefined) {
        throw new CodedError("Datos invalidos", 422, "VALIDATION_ERROR", [
          {
            field: "expectedUpdatedAt",
            message: "Indica la fecha del borrador que estas editando (expectedUpdatedAt)",
          },
        ]);
      }
      assertFresh(site, input.expectedUpdatedAt);
      const now = clock.now();
      let created: TenantSiteModel | null = null;
      if (!site) {
        try {
          created = await TenantSiteModel.create({
            tenantId,
            draftConfig: input.config,
            publishedConfig: null,
            publishedVersion: 0,
            publishedAt: null,
            draftUpdatedAt: now,
            draftUpdatedBy: actor.userId,
            draftBasedOnVersion: 0,
          });
        } catch (error) {
          // Otro superadmin creo la fila entre la lectura y el INSERT (la PK es el tenant): que recargue.
          if (error instanceof UniqueConstraintError) {
            throw conflict("El borrador cambio mientras lo editabas: recargalo y volve a intentar");
          }
          throw error;
        }
      }
      const saved = site ?? (created as TenantSiteModel);
      if (site) {
        site.set({
          draftConfig: input.config,
          draftUpdatedAt: now,
          draftUpdatedBy: actor.userId,
          draftBasedOnVersion: site.publishedVersion,
        });
        await site.save();
      }
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.siteDraftSave,
        entity: "TenantSite",
        entityId: tenantId,
        after: { basedOnVersion: saved.draftBasedOnVersion },
      });
      return toDraftDto(saved, features);
    },

    /** L07 paso 9-10 · `publishedConfig = draftConfig`, version N+1, auditoria y `OutboxJob(revalidate)` en una transaccion. */
    async publish(
      actor: SessionLocals,
      tenantId: string,
      input: PublishSiteRequest,
    ): Promise<SitePublishResultDto> {
      await findTenant(tenantId);
      const site = await findSite(tenantId, true);
      if (!site || site.draftConfig === null || site.draftConfig === undefined) {
        throw conflict("No hay un borrador para publicar");
      }
      assertFresh(site, input.expectedUpdatedAt);
      if (!hasDraftChanges(site))
        throw conflict("El borrador no tiene cambios respecto de lo publicado");
      const config = parseStored(site.draftConfig);
      assertPlanAllows(config, await effectiveFeatures(tenantId));
      const previous = site.publishedVersion > 0 ? site.publishedVersion : null;
      const version = site.publishedVersion + 1;
      if (version > MAX_SITE_VERSION) throw conflict("Se alcanzo el maximo de versiones del sitio");
      const publishedAt = await writeVersion({
        actor,
        tenantId,
        site,
        raw: site.draftConfig,
        version,
        status: "published",
        restoredFromVersion: null,
        note: input.note,
        resetDraft: false,
      });
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.sitePublish,
        entity: "TenantSiteVersion",
        entityId: tenantId,
        after: { version, previousVersion: previous },
      });
      return {
        version,
        status: "published",
        previousVersion: previous,
        restoredFromVersion: null,
        publishedAt: publishedAt.toISOString(),
        revalidation: buildSitePublishRevalidation(tenantId, version),
      };
    },

    /**
     * Rollback (L07): publica el contenido de una version ANTERIOR como la version N+1 (`status = rolled_back`). Pisa el
     * borrador solo con `discardDraft = true`; con cambios sin publicar y sin esa bandera: 409.
     */
    async rollback(
      actor: SessionLocals,
      tenantId: string,
      targetVersion: number,
      input: RollbackSiteRequest,
    ): Promise<SitePublishResultDto> {
      await findTenant(tenantId);
      const site = await findSite(tenantId, true);
      if (!site) throw notFound();
      const current = site.publishedVersion > 0 ? site.publishedVersion : null;
      const check = checkSiteRollback({ currentVersion: current, targetVersion });
      if (!check.ok) {
        throw new CodedError("No se puede volver a esa version", 409, check.code);
      }
      const target = await TenantSiteVersionModel.findOne({
        where: { tenantId, version: targetVersion },
      });
      if (!target) throw notFound();
      if (hasDraftChanges(site) && !input.discardDraft) {
        throw conflict(
          "Hay cambios sin publicar: confirma que queres descartarlos para volver a una version anterior",
        );
      }
      const discarded = hasDraftChanges(site);
      parseStored(target.config);
      const version = site.publishedVersion + 1;
      if (version > MAX_SITE_VERSION) throw conflict("Se alcanzo el maximo de versiones del sitio");
      const publishedAt = await writeVersion({
        actor,
        tenantId,
        site,
        raw: target.config,
        version,
        status: "rolled_back",
        restoredFromVersion: targetVersion,
        note: input.note,
        resetDraft: true,
      });
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.siteRollback,
        entity: "TenantSiteVersion",
        entityId: tenantId,
        after: {
          version,
          restoredFromVersion: targetVersion,
          previousVersion: current,
          discardedDraft: discarded,
        },
      });
      return {
        version,
        status: "rolled_back",
        previousVersion: current,
        restoredFromVersion: targetVersion,
        publishedAt: publishedAt.toISOString(),
        revalidation: buildSitePublishRevalidation(tenantId, version),
      };
    },

    /** Historial de versiones (la vigente lleva `isCurrent`). */
    async listVersions(tenantId: string, query: SiteVersionListQuery): Promise<SiteVersionListDto> {
      await findTenant(tenantId);
      const site = await findSite(tenantId, false);
      const current = site?.publishedVersion ?? 0;
      const where = {
        tenantId,
        ...(query.status === undefined ? {} : { status: { [Op.eq]: query.status } }),
      };
      const total = await TenantSiteVersionModel.count({ where });
      const rows = await TenantSiteVersionModel.findAll({
        where,
        order: [["version", query.order === "asc" ? "ASC" : "DESC"]],
        limit: query.pageSize,
        offset: (query.page - 1) * query.pageSize,
        attributes: { exclude: ["config"] },
      });
      return {
        items: rows.map((row) => toVersionDto(row, current)),
        page: query.page,
        pageSize: query.pageSize,
        total,
        totalPages: Math.ceil(total / query.pageSize),
      };
    },

    async getVersion(tenantId: string, version: number): Promise<TenantSiteVersionDetailDto> {
      await findTenant(tenantId);
      const site = await findSite(tenantId, false);
      const row = await TenantSiteVersionModel.findOne({ where: { tenantId, version } });
      if (!row) throw notFound();
      return { ...toVersionDto(row, site?.publishedVersion ?? 0), config: parseStored(row.config) };
    },

    /**
     * L07 paso 5 · vista previa protegida: token firmado (300 s, `jti` de un solo uso) que lleva a la ruta del sitio que
     * lo canjea. El token no se loguea ni se guarda; la auditoria solo registra que se emitio. Hace falta la direccion
     * del sitio (`Tenant.siteUrl`, https) y algo que previsualizar.
     */
    async createPreview(actor: SessionLocals, tenantId: string): Promise<SitePreviewDto> {
      const tenant = await findTenant(tenantId);
      const site = await findSite(tenantId, false);
      if (!site || (!site.draftConfig && !site.publishedConfig)) {
        throw conflict("Todavia no hay configuracion del sitio para previsualizar");
      }
      let base: URL;
      try {
        base = new URL(tenant.siteUrl ?? "");
      } catch {
        throw conflict("El sitio todavia no tiene direccion de vista previa");
      }
      if (base.protocol !== "https:" || base.username !== "" || base.password !== "") {
        throw conflict("El sitio todavia no tiene direccion de vista previa");
      }
      const now = clock.now();
      const { token, claims } = issuePreviewToken({ key: previewKey, tenantId, now });
      const url = new URL(SITE_PREVIEW_PATH, base.origin);
      url.searchParams.set("token", token);
      await auditAdmin(actor, {
        action: ADMIN_AUDIT_ACTIONS.sitePreviewCreate,
        entity: "TenantSite",
        entityId: tenantId,
      });
      return {
        url: url.toString(),
        expiresAt: new Date(claims.exp * 1000).toISOString(),
        ttlSeconds: PREVIEW_TOKEN_TTL_SECONDS,
      };
    },
  };
}

export type SiteEditorService = ReturnType<typeof createSiteEditorService>;
