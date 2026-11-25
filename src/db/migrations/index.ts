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
import { migration as m026 } from "./026-plans-subscriptions-features.js";
import { migration as m027 } from "./027-payment-and-subscription-lookup.js";
import { migration as m028 } from "./028-data-export.js";
import { migration as m029 } from "./029-data-export-superadmin.js";
import { migration as m030 } from "./030-data-export-safeguards.js";
import { migration as m040 } from "./040-commercial-inquiry.js";
import { migration as m041 } from "./041-commercial-inquiry-indexes.js";
import { migration as m042 } from "./042-tenant-admin-columns.js";
import { migration as m043 } from "./043-site-editor.js";
import { migration as m044 } from "./044-onboarding-deployment.js";
import { migration as m045 } from "./045-admin-features-policies.js";
import { migration as m046 } from "./046-admin-errors-outbox.js";
import { migration as m047 } from "./047-invitation-owner.js";
import { migration as m048 } from "./048-site-preview-session.js";
import { migration as m049 } from "./049-admin-write-guards.js";
import { migration as m050 } from "./050-commercial-inquiry-rls.js";
import { migration as m051 } from "./051-invitation-token-expiry.js";
import { migration as m052 } from "./052-user-google-sub.js";
import { migration as m053 } from "./053-financing-visits-impressions.js";
import { migration as m054 } from "./054-plan-prices-and-cycles.js";
import { migration as m055 } from "./055-charge-and-payment-link.js";
import { migration as m056 } from "./056-provider-amount-previous.js";
import { migration as m057 } from "./057-charge-paid-guard.js";
import { migration as m058 } from "./058-provider-amount-pushed.js";
import { migration as m059 } from "./059-payment-writer-policies.js";
import { migration as m060 } from "./060-charge-reference-period.js";
import { migration as m061 } from "./061-superseded-provider-subscription.js";
import { migration as m062 } from "./062-tenant-complimentary.js";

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
  m026,
  m027,
  m028,
  m029,
  m030,
  m040,
  m041,
  m042,
  m043,
  m044,
  m045,
  m046,
  m047,
  m048,
  m049,
  m050,
  m051,
  m052,
  m053,
  m054,
  m055,
  m056,
  m057,
  m058,
  m059,
  m060,
  m061,
  m062,
];
