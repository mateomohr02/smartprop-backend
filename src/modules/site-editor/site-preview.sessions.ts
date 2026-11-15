import { createHash, randomBytes } from "node:crypto";
import {
  PREVIEW_SESSIONS_MAX_PER_TENANT,
  PREVIEW_SESSION_TTL_SECONDS,
  PreviewSessionIdSchema,
  PublicSitePreviewDtoSchema,
  checkPreviewSessionAccess,
  previewSessionExpiresAt,
  previewSessionsToEvict,
  type PublicSitePreviewDto,
} from "@smartprop/shared";
import { Op } from "sequelize";
import { SitePreviewSessionModel } from "../../db/models/site-preview-session.model.js";
import type { Clock } from "../../shared/clock/index.js";
import { notFound } from "../../shared/http/errors.js";
import { requireTenantId } from "../../shared/tenancy/index.js";

export interface PreviewSessionsDeps {
  clock: Clock;
  ttlSeconds?: number;
  maxPerTenant?: number;
}

/** Lo que se guarda del id de sesion: su SHA-256 en hex. El id (credencial) nunca llega a la base ni a un log. */
export function hashPreviewSessionId(sessionId: string): string {
  return createHash("sha256").update(sessionId).digest("hex");
}

/**
 * Sesiones de la vista previa (M9-02): el canje del token crea una y el sitio la lee mientras viva. Corre en la transaccion
 * de TENANT de la cadena publica (el tenant sale de la firma HMAC). El id es de 256 bits de CSPRNG (43 caracteres base64url)
 * y solo su hash se guarda. Consultar NO renueva ni consume nada. Inexistente, vencida y de otro tenant dan el MISMO 404.
 * Al crear una sesion se descartan las vencidas del tenant y, si hace falta, las mas viejas hasta dejar lugar (tope por tenant).
 * Ni el id ni su hash se loguean ni van al `AuditLog`.
 */
export function createPreviewSessions({
  clock,
  ttlSeconds = PREVIEW_SESSION_TTL_SECONDS,
  maxPerTenant = PREVIEW_SESSIONS_MAX_PER_TENANT,
}: PreviewSessionsDeps) {
  return {
    async create(draft: PublicSitePreviewDto): Promise<{ sessionId: string; expiresAt: Date }> {
      const tenantId = requireTenantId();
      const now = clock.now();
      const existing = await SitePreviewSessionModel.findAll({
        where: { tenantId },
        attributes: ["sessionHash", "expiresAt"],
      });
      const evict = previewSessionsToEvict(
        existing.map((row) => ({ id: row.sessionHash, expiresAt: row.expiresAt })),
        now,
        maxPerTenant,
      );
      if (evict.length > 0) {
        await SitePreviewSessionModel.destroy({
          where: { tenantId, sessionHash: { [Op.in]: evict } },
        });
      }
      const sessionId = randomBytes(32).toString("base64url");
      const expiresAt = previewSessionExpiresAt(now, ttlSeconds);
      await SitePreviewSessionModel.create({
        tenantId,
        sessionHash: hashPreviewSessionId(sessionId),
        draft: draft as unknown as Record<string, unknown>,
        createdAt: now,
        expiresAt,
      });
      return { sessionId, expiresAt };
    },

    /**
     * Revoca la sesion ("Salir" de la vista previa): la borra. Inexistente, ya revocada, vencida-y-barrida y de otro tenant
     * dan el MISMO 404 (el tenant sale de la firma; el `where` lo incluye). Repetirlo deja el mismo estado.
     */
    async revoke(sessionId: string): Promise<void> {
      const tenantId = requireTenantId();
      if (!PreviewSessionIdSchema.safeParse(sessionId).success) throw notFound();
      const deleted = await SitePreviewSessionModel.destroy({
        where: { tenantId, sessionHash: hashPreviewSessionId(sessionId) },
      });
      if (deleted === 0) throw notFound();
    },

    /** El borrador de la sesion, o 404 identico si no existe, venció o es de otro tenant. */
    async read(sessionId: string): Promise<PublicSitePreviewDto> {
      const tenantId = requireTenantId();
      if (!PreviewSessionIdSchema.safeParse(sessionId).success) throw notFound();
      const row = await SitePreviewSessionModel.findOne({
        where: { tenantId, sessionHash: hashPreviewSessionId(sessionId) },
      });
      const access = checkPreviewSessionAccess(
        row === null ? null : { tenantId: row.tenantId, expiresAt: row.expiresAt },
        { tenantId, now: clock.now() },
      );
      if (!access.ok || row === null) throw notFound();
      const parsed = PublicSitePreviewDtoSchema.safeParse(row.draft);
      // Una fila que ya no cumple el contrato se trata como inexistente (la sesion es descartable).
      if (!parsed.success) throw notFound();
      return parsed.data;
    },
  };
}

export type PreviewSessions = ReturnType<typeof createPreviewSessions>;
