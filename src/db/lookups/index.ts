import type { UserRole } from "@smartprop/shared";
import { QueryTypes, type Sequelize } from "sequelize";
import { isUuid } from "../../shared/tenancy/with-context.js";

/**
 * Wrappers tipados de las cinco funciones SECURITY DEFINER de la D20 ampliada: unicas consultas que
 * se hacen ANTES de conocer el tenant (login, refresh, invitacion, recuperacion y clave del sitio).
 *
 * Solo pueden importarlos `modules/auth/**` y `shared/middlewares/validateSiteSignature*` (regla de
 * ESLint `no-restricted-imports`, ver `eslint.config.js`). Corren fuera de toda transaccion de tenant:
 * apenas se conoce el tenant, el llamador abre `withTenantContext` y sigue bajo RLS.
 */

/** Tope defensivo: ninguna clave legitima (email normalizado, hash de token) se acerca a esto. */
const MAX_KEY_LENGTH = 320;

function isLookupKey(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_KEY_LENGTH;
}

const toDate = (value: unknown): Date => new Date(value as string | Date);
const toNullableDate = (value: unknown): Date | null => (value === null ? null : toDate(value));

export interface UserLookup {
  id: string;
  /** Nulo si es superadmin. */
  tenantId: string | null;
  role: UserRole;
  passwordHash: string;
  requiresTotp: boolean;
}

export interface RefreshTokenLookup {
  id: string;
  userId: string;
  /** Nulo si el token es de un superadmin. */
  tenantId: string | null;
  expiresAt: Date;
  revokedAt: Date | null;
}

export interface InvitationLookup {
  id: string;
  tenantId: string;
  emailNorm: string;
  role: string;
  expiresAt: Date;
  acceptedAt: Date | null;
}

export interface PasswordResetLookup {
  id: string;
  userId: string;
  tenantId: string;
  expiresAt: Date;
  usedAt: Date | null;
}

export interface SiteKeyLookup {
  siteApiKeyEnc: string | null;
  status: string;
}

type Row = Record<string, unknown>;

export function createLookups(sequelize: Sequelize) {
  async function one(sql: string, key: string): Promise<Row | null> {
    const rows = await sequelize.query<Row>(sql, { bind: [key], type: QueryTypes.SELECT });
    return rows[0] ?? null;
  }

  return {
    /** Login y pedido de recuperacion: solo usuarios activos, clave exacta (email normalizado). */
    async userByEmail(emailNorm: string): Promise<UserLookup | null> {
      if (!isLookupKey(emailNorm)) return null;
      const row = await one("SELECT * FROM auth_lookup_user_by_email($1)", emailNorm);
      if (!row) return null;
      return {
        id: row.id as string,
        tenantId: row.tenant_id as string | null,
        role: row.role as UserRole,
        passwordHash: row.password_hash as string,
        requiresTotp: row.requires_totp as boolean,
      };
    },

    async refreshToken(tokenHash: string): Promise<RefreshTokenLookup | null> {
      if (!isLookupKey(tokenHash)) return null;
      const row = await one("SELECT * FROM auth_lookup_refresh_token($1)", tokenHash);
      if (!row) return null;
      return {
        id: row.id as string,
        userId: row.user_id as string,
        tenantId: row.tenant_id as string | null,
        expiresAt: toDate(row.expires_at),
        revokedAt: toNullableDate(row.revoked_at),
      };
    },

    async invitation(tokenHash: string): Promise<InvitationLookup | null> {
      if (!isLookupKey(tokenHash)) return null;
      const row = await one("SELECT * FROM auth_lookup_invitation($1)", tokenHash);
      if (!row) return null;
      return {
        id: row.id as string,
        tenantId: row.tenant_id as string,
        emailNorm: row.email_norm as string,
        role: row.role as string,
        expiresAt: toDate(row.expires_at),
        acceptedAt: toNullableDate(row.accepted_at),
      };
    },

    async passwordReset(tokenHash: string): Promise<PasswordResetLookup | null> {
      if (!isLookupKey(tokenHash)) return null;
      const row = await one("SELECT * FROM auth_lookup_password_reset($1)", tokenHash);
      if (!row) return null;
      return {
        id: row.id as string,
        userId: row.user_id as string,
        tenantId: row.tenant_id as string,
        expiresAt: toDate(row.expires_at),
        usedAt: toNullableDate(row.used_at),
      };
    },

    /** Clave del sitio (cifrada) y estado del tenant, para verificar la firma HMAC. */
    async siteKey(tenantId: string): Promise<SiteKeyLookup | null> {
      if (!isUuid(tenantId)) return null;
      const row = await one("SELECT * FROM site_lookup_key($1)", tenantId);
      if (!row) return null;
      const encrypted = row.site_api_key_enc as string | null;
      return { siteApiKeyEnc: encrypted, status: row.status as string };
    },
  };
}

export type Lookups = ReturnType<typeof createLookups>;
