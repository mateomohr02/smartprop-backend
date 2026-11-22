export {
  assertSafeMessage,
  EmailSendError,
  isSafeAddress,
  type EmailAddress,
  type EmailMessage,
  type EmailSender,
  type EmailSendErrorCode,
} from "./email-sender.js";
export { FakeEmailSender, type SentEmail } from "./fake-email-sender.js";
export {
  RecipientRoutingEmailSender,
  type RecipientRoutingOptions,
} from "./recipient-routing-sender.js";
export {
  formatFrom,
  RESEND_DEFAULT_BASE_URL,
  ResendEmailSender,
  type ResendEmailSenderOptions,
} from "./resend-email-sender.js";
export {
  EMAIL_ADDRESS_PG_REGEX,
  EMAIL_DOMAIN_STATUSES,
  type EmailDomainStatus,
} from "./domain-status.js";
export {
  resolveSender,
  tenantDisplayName,
  type ResolvedSender,
  type SenderConfig,
  type TenantSender,
} from "./sender.js";
export { LINK_PLACEHOLDER, neutralizeVisitorText, type NeutralizeOptions } from "./sanitize.js";
