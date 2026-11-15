import type { Migration } from "../sql.js";
import { migration as m001 } from "./001-create-tenant.js";
import { migration as m002 } from "./002-create-user.js";
import { migration as m003 } from "./003-create-auth-tokens.js";
import { migration as m004 } from "./004-create-login-rate-limit.js";
import { migration as m005 } from "./005-create-audit-and-error-log.js";
import { migration as m006 } from "./006-create-outbox-job.js";
import { migration as m007 } from "./007-rls-and-grants.js";
import { migration as m008 } from "./008-auth-lookup-functions.js";
import { migration as m009 } from "./009-user-name-and-error-fingerprint.js";
import { migration as m010 } from "./010-system-worker-policies.js";
import { migration as m011 } from "./011-auth-hardening.js";
import { migration as m013 } from "./013-catalog.js";
import { migration as m014 } from "./014-catalog-alias-names.js";
import { migration as m015 } from "./015-inventory.js";
import { migration as m016 } from "./016-property-media-unique.js";
import { migration as m017 } from "./017-tenant-site.js";
import { migration as m018 } from "./018-crm-contacts-leads.js";
import { migration as m019 } from "./019-crm-activities-visits.js";
import { migration as m020 } from "./020-metric-event.js";
import { migration as m021 } from "./021-metric-rejection-and-search-event.js";
import { migration as m022 } from "./022-tenant-email-sender.js";
import { migration as m023 } from "./023-metric-summary.js";
import { migration as m024 } from "./024-blog.js";
import { migration as m025 } from "./025-metric-post-interaction.js";
import { migration as m030 } from "./030-tenant-admin-columns.js";
import { migration as m031 } from "./031-site-editor.js";
import { migration as m032 } from "./032-onboarding-deployment.js";
import { migration as m033 } from "./033-admin-features-policies.js";
import { migration as m034 } from "./034-admin-errors-outbox.js";
import { migration as m035 } from "./035-invitation-owner.js";
import { migration as m036 } from "./036-site-preview-session.js";
import { migration as m040 } from "./040-commercial-inquiry.js";
import { migration as m041 } from "./041-commercial-inquiry-indexes.js";

/** Registro explicito y ordenado: funciona igual con `tsx` y con `dist/` (sin globs de archivos). */
export const MIGRATIONS: readonly Migration[] = [
  m001,
  m002,
  m003,
  m004,
  m005,
  m006,
  m007,
  m008,
  m009,
  m010,
  m011,
  m013,
  m014,
  m015,
  m016,
  m017,
  m018,
  m019,
  m020,
  m021,
  m022,
  m023,
  m024,
  m025,
  m030,
  m031,
  m032,
  m033,
  m034,
  m035,
  m036,
  m040,
  m041,
];
