import type { Sequelize } from "sequelize";
import { installTenantGuard } from "../tenant-guard.js";
import { AmenityModel } from "./amenity.model.js";
import { AuditLogModel } from "./audit-log.model.js";
import { CommercialInquiryModel } from "./commercial-inquiry.model.js";
import { ConsentModel } from "./consent.model.js";
import { ContactModel } from "./contact.model.js";
import { CountryModel } from "./country.model.js";
import { DataExportModel } from "./data-export.model.js";
import { DailySaltModel } from "./daily-salt.model.js";
import { DeploymentModel } from "./deployment.model.js";
import { DepartmentModel } from "./department.model.js";
import { ErrorLogModel } from "./error-log.model.js";
import { InvitationModel } from "./invitation.model.js";
import { LeadActivityModel } from "./lead-activity.model.js";
import { LeadModel } from "./lead.model.js";
import { ListingModel } from "./listing.model.js";
import { ListingStatusHistoryModel } from "./listing-status-history.model.js";
import { ListingTranslationModel } from "./listing-translation.model.js";
import { LocalityModel } from "./locality.model.js";
import { LoginRateLimitModel } from "./login-rate-limit.model.js";
import { MetricEventModel } from "./metric-event.model.js";
import { MetricRejectionModel } from "./metric-rejection.model.js";
import { MetricSummaryDayModel } from "./metric-summary-day.model.js";
import { MetricSummaryModel } from "./metric-summary.model.js";
import { NeighborhoodModel } from "./neighborhood.model.js";
import { OnboardingChecklistItemModel } from "./onboarding-checklist-item.model.js";
import { OnboardingRunModel } from "./onboarding-run.model.js";
import { OutboxJobModel } from "./outbox-job.model.js";
import { PasswordResetTokenModel } from "./password-reset-token.model.js";
import { PaymentModel } from "./payment.model.js";
import { PlanModel } from "./plan.model.js";
import { PlanPriceModel } from "./plan-price.model.js";
import { ChargeModel } from "./charge.model.js";
import { PostListingModel } from "./post-listing.model.js";
import { PostModel } from "./post.model.js";
import { PostTranslationModel } from "./post-translation.model.js";
import { PropertyAmenityModel } from "./property-amenity.model.js";
import { PropertyMediaModel } from "./property-media.model.js";
import { PropertyModel } from "./property.model.js";
import { PropertyRoomModel } from "./property-room.model.js";
import { PropertyTypeModel } from "./property-type.model.js";
import { ProvinceModel } from "./province.model.js";
import { RefreshTokenModel } from "./refresh-token.model.js";
import { RoomTypeModel } from "./room-type.model.js";
import { SearchEventModel } from "./search-event.model.js";
import { ListingImpressionDayModel } from "./listing-impression-day.model.js";
import { SearchSummaryModel } from "./search-summary.model.js";
import { SubscriptionModel } from "./subscription.model.js";
import { TenantFeatureModel } from "./tenant-feature.model.js";
import { SitePreviewSessionModel } from "./site-preview-session.model.js";
import { SitePreviewUseModel } from "./site-preview-use.model.js";
import { TenantModel } from "./tenant.model.js";
import { TenantSiteModel } from "./tenant-site.model.js";
import { TenantSiteVersionModel } from "./tenant-site-version.model.js";
import { UserModel } from "./user.model.js";
import { VisitModel } from "./visit.model.js";

export {
  AmenityModel,
  AuditLogModel,
  CommercialInquiryModel,
  ConsentModel,
  ContactModel,
  CountryModel,
  DailySaltModel,
  DataExportModel,
  DeploymentModel,
  DepartmentModel,
  ErrorLogModel,
  InvitationModel,
  LeadActivityModel,
  LeadModel,
  ListingModel,
  ListingStatusHistoryModel,
  ListingTranslationModel,
  LocalityModel,
  LoginRateLimitModel,
  MetricEventModel,
  MetricRejectionModel,
  MetricSummaryDayModel,
  MetricSummaryModel,
  NeighborhoodModel,
  OnboardingChecklistItemModel,
  OnboardingRunModel,
  OutboxJobModel,
  PasswordResetTokenModel,
  PaymentModel,
  PlanModel,
  PlanPriceModel,
  ChargeModel,
  PostListingModel,
  PostModel,
  PostTranslationModel,
  PropertyAmenityModel,
  PropertyMediaModel,
  PropertyModel,
  PropertyRoomModel,
  PropertyTypeModel,
  ProvinceModel,
  RefreshTokenModel,
  RoomTypeModel,
  SearchEventModel,
  SearchSummaryModel,
  ListingImpressionDayModel,
  SubscriptionModel,
  TenantFeatureModel,
  SitePreviewSessionModel,
  SitePreviewUseModel,
  TenantModel,
  TenantSiteModel,
  TenantSiteVersionModel,
  UserModel,
  VisitModel,
};

/** Registra todos los modelos en la instancia de Sequelize e instala el guard del ORM. */
export function initModels(sequelize: Sequelize) {
  const models = {
    TenantModel,
    UserModel,
    RefreshTokenModel,
    InvitationModel,
    PasswordResetTokenModel,
    LoginRateLimitModel,
    AuditLogModel,
    ErrorLogModel,
    OutboxJobModel,
    // Inventario (M3-02): modelos de tenant, protegidos por el guard y por RLS.
    PropertyModel,
    PropertyMediaModel,
    PropertyRoomModel,
    PropertyAmenityModel,
    ListingModel,
    ListingTranslationModel,
    ListingStatusHistoryModel,
    // Sitio publico (M4-02): configuracion publicada del sitio del tenant (solo lectura para `app`).
    TenantSiteModel,
    // Backoffice y editor del sitio (M9-02): versiones, vista previa, onboarding, checklist y despliegues.
    TenantSiteVersionModel,
    SitePreviewUseModel,
    SitePreviewSessionModel,
    OnboardingRunModel,
    OnboardingChecklistItemModel,
    DeploymentModel,
    // CRM (M5-02): datos personales de tenant, protegidos por el guard y por RLS.
    ContactModel,
    ConsentModel,
    LeadModel,
    LeadActivityModel,
    VisitModel,
    // Metricas (M6-02): eventos crudos, rechazos y busquedas; modelos de tenant con guard y RLS.
    MetricEventModel,
    MetricRejectionModel,
    SearchEventModel,
    // Resumen de metricas (M6-03): agregados permanentes y marcador de dia resumido; tenant con guard y RLS.
    MetricSummaryModel,
    SearchSummaryModel,
    MetricSummaryDayModel,
    // Apariciones de cada publicacion en resultados (D34): contador diario de tenant, con guard y RLS.
    ListingImpressionDayModel,
    // Planes, suscripcion, features y pagos (M8-02): de tenant con guard y RLS; `Plan` es catalogo global sin RLS.
    PlanModel,
    PlanPriceModel,
    SubscriptionModel,
    ChargeModel,
    TenantFeatureModel,
    PaymentModel,
    // Exportacion a pedido (M8-04): de tenant con guard y RLS; el superadmin la crea y la lee.
    DataExportModel,
    // Blog (M7-02): notas, traducciones y menciones; modelos de tenant con guard y RLS.
    PostModel,
    PostTranslationModel,
    PostListingModel,
    // Consultas comerciales a SmartProp (M10-02): GLOBAL, sin tenant ni RLS (migracion 040); el guard no aplica.
    CommercialInquiryModel,
    // Sal diaria del visitante (global, sin RLS): ver tenant-models.ts.
    DailySaltModel,
    // Catalogos globales (D9): sin tenantId, con RLS propia (ver tenant-models.ts y la migracion 013).
    CountryModel,
    ProvinceModel,
    DepartmentModel,
    LocalityModel,
    NeighborhoodModel,
    PropertyTypeModel,
    AmenityModel,
    RoomTypeModel,
  };
  for (const model of Object.values(models)) model.initModel(sequelize);
  // Guard del ORM (D18, capa 3): falla cerrado si una consulta no lleva tenantId. Siempre activo.
  installTenantGuard(Object.values(models));
  return models;
}

export type Models = ReturnType<typeof initModels>;
