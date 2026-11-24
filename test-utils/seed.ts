import { createHash, randomUUID } from "node:crypto";
import {
  BILLING_CYCLES,
  PLAN_FEATURES,
  PLAN_NAMES,
  PLAN_SELLABLE_AT_LAUNCH,
  PLAN_SLUGS,
  buildFeaturesSnapshot,
  paymentApplyIdempotencyKey,
} from "@smartprop/shared";
import type { Client } from "pg";
import { defaultSiteConfig } from "../src/db/seeds/data/default-site-config.js";
import { TEST_PLAN_PRICES, TEST_SETUP_PRICES, testCyclePrice } from "../src/db/seeds/seed-plans.js";

export interface SeededTenant {
  id: string;
  slug: string;
  ownerId: string;
  ownerEmail: string;
  agentId: string;
  agentEmail: string;
  refreshTokenId: string;
  refreshTokenHash: string;
  invitationId: string;
  invitationHash: string;
  resetId: string;
  resetHash: string;
  auditId: string;
  errorLogId: string;
  outboxId: string;
  siteKey: string;
  /** Dominio propio y nombre comercial del sitio publicado (M4-02): identifican al tenant en las respuestas publicas. */
  domain: string;
  brandName: string;
  /** Inventario sembrado (M3-02): una propiedad con sus hijos y una publicacion publicada con su historial. */
  propertyId: string;
  mediaId: string;
  roomId: string;
  listingId: string;
  translationId: string;
  translationSlug: string;
  historyId: string;
  /** Metricas sembradas (M6-02): un evento crudo, un contador de rechazos y una busqueda. */
  metricEventId: string;
  /** Campania del resumen sembrado (M6-03): texto unico por tenant, marcador de fuga en el panel de metricas. */
  metricCampaign: string;
  metricRejectionId: string;
  searchEventId: string;
  /**
   * CRM sembrado (M5-02): un contacto con su consentimiento, un lead con una consulta y una visita. Los valores de
   * texto son UNICOS por tenant y largos: `tenantMarkers` los busca como marcadores de fuga entre tenants.
   */
  contactId: string;
  contactName: string;
  contactEmail: string;
  consentId: string;
  leadId: string;
  leadActivityId: string;
  leadMessage: string;
  visitId: string;
  /**
   * Plan y cobro sembrados (M8-02): A en Premium (ES+PT), B en Base (ES), como los tenants de los E2E. Una suscripcion
   * activa con su snapshot, un pago aprobado y un add-on. Los ids del proveedor son UNICOS por tenant (marcadores de fuga).
   */
  planSlug: "premium" | "base";
  /** D43: configuracion pagada sembrada (un `Charge` `setup` `paid` con su preferencia, unica por tenant). */
  chargeId: string;
  chargePreferenceId: string;
  subscriptionId: string;
  providerSubscriptionId: string;
  paymentId: string;
  providerPaymentId: string;
  tenantFeatureKey: string;
  /** Exportacion a pedido sembrada (M8-04): un pedido `ready` con su archivo (clave unica por tenant). */
  exportId: string;
  exportKey: string;
  /**
   * Blog sembrado (M7-02): una nota PUBLICADA con su traduccion en espanol y una mencion a la publicacion sembrada. Titulo y
   * slug son UNICOS por tenant y largos: `tenantMarkers` los busca como marcadores de fuga entre tenants.
   */
  postId: string;
  postTitle: string;
  postSlug: string;
}

/** Ids de los planes sembrados por slug. */
export type SeededPlans = Record<"base" | "premium" | "pro" | "full", string>;

/**
 * Catalogo de planes de D5 (idempotente: otras siembras pueden haberlo creado). Precios de PRUEBA (`TEST_PLAN_PRICES`);
 * si el plan ya existe conserva el suyo. Los planes no se vacian entre pruebas: son un catalogo global.
 */
async function seedPlanCatalog(client: Client): Promise<SeededPlans> {
  const ids: Partial<SeededPlans> = {};
  for (const slug of PLAN_SLUGS) {
    ids[slug] = await id(
      client,
      `INSERT INTO "Plan" ("slug","name","features","priceAmount","isSellable")
       VALUES ($1,$2,$3::jsonb,$4,$5)
       ON CONFLICT ("slug") DO UPDATE SET "name" = EXCLUDED."name", "priceAmount" = EXCLUDED."priceAmount"
       RETURNING "id"`,
      [
        slug,
        PLAN_NAMES[slug],
        JSON.stringify([...PLAN_FEATURES[slug]]),
        TEST_PLAN_PRICES[slug],
        PLAN_SELLABLE_AT_LAUNCH[slug],
      ],
    );
  }
  // D43: precios por ciclo y arancel de configuracion de PRUEBA (el mismo criterio que `seed-plans`).
  for (const slug of PLAN_SLUGS) {
    await client.query(
      `UPDATE "Plan" SET "setupCallAmount" = $2, "setupListAmount" = $3 WHERE "slug" = $1`,
      [slug, TEST_SETUP_PRICES[slug].call, TEST_SETUP_PRICES[slug].list],
    );
    for (const cycle of BILLING_CYCLES) {
      await client.query(
        `INSERT INTO "PlanPrice" ("planId","billingCycle","amount") VALUES ($1,$2,$3)
         ON CONFLICT ("planId","billingCycle") DO UPDATE SET "amount" = EXCLUDED."amount"`,
        [ids[slug], cycle, testCyclePrice(TEST_PLAN_PRICES[slug], cycle)],
      );
    }
  }
  return ids as SeededPlans;
}

/** Suscripcion activa, un pago aprobado y un add-on de un tenant (M8-02). */
async function seedBilling(
  client: Client,
  key: "a" | "b",
  tenantId: string,
  plans: SeededPlans,
): Promise<
  Pick<
    SeededTenant,
    | "planSlug"
    | "chargeId"
    | "chargePreferenceId"
    | "subscriptionId"
    | "providerSubscriptionId"
    | "paymentId"
    | "providerPaymentId"
    | "tenantFeatureKey"
  >
> {
  const planSlug = key === "a" ? "premium" : "base";
  const providerSubscriptionId = `mp-sub-${key}-semilla`;
  const providerPaymentId = `mp-pay-${key}-semilla`;
  const price = TEST_PLAN_PRICES[planSlug];
  const snapshot = buildFeaturesSnapshot(planSlug, PLAN_FEATURES[planSlug]);
  const subscriptionId = await id(
    client,
    `INSERT INTO "Subscription" ("tenantId","planId","status","featuresSnapshot","priceSnapshot","currentPeriodEnd",
       "providerSubscriptionId")
     VALUES ($1,$2,'active',$3::jsonb,$4,(now() AT TIME ZONE 'UTC')::date + 20,$5) RETURNING "id"`,
    [tenantId, plans[planSlug], JSON.stringify(snapshot), price, providerSubscriptionId],
  );
  const paymentId = await id(
    client,
    `INSERT INTO "Payment" ("tenantId","subscriptionId","providerPaymentId","status","amount","appliedKey","paidAt")
     VALUES ($1,$2,$3,'approved',$4,$5,now()) RETURNING "id"`,
    [
      tenantId,
      subscriptionId,
      providerPaymentId,
      price,
      paymentApplyIdempotencyKey(providerPaymentId, "approved"),
    ],
  );
  // D43: la configuracion de este tenant ya esta pagada (unica por tenant: marcadores de fuga).
  const chargePreferenceId = `pref-${key}-semilla`;
  const chargeId = await id(
    client,
    `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","priceVariant",
       "providerPreferenceId","checkoutUrl","expiresAt","paidAt")
     VALUES ($1,'setup','paid',$2,'monthly',$3,'list',$4,$5,now() + interval '7 days',now()) RETURNING "id"`,
    [
      tenantId,
      plans[planSlug],
      TEST_SETUP_PRICES[planSlug].list,
      chargePreferenceId,
      `https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=${chargePreferenceId}`,
    ],
  );
  // Add-on sembrado: una clave reservada (sin verificacion en el MVP-A) distinta por tenant.
  const tenantFeatureKey = key === "a" ? "custom.priority" : "market.report";
  await client.query(
    `INSERT INTO "TenantFeature" ("tenantId","featureKey","enabled","source") VALUES ($1,$2,true,$3)`,
    [tenantId, tenantFeatureKey, key === "a" ? "custom" : "addon"],
  );
  return {
    planSlug,
    chargeId,
    chargePreferenceId,
    subscriptionId,
    providerSubscriptionId,
    paymentId,
    providerPaymentId,
    tenantFeatureKey,
  };
}

/** Blog de un tenant (M7-02): una nota publicada con traduccion en espanol (titulo y slug unicos) que menciona la publicacion sembrada. */
async function seedBlog(
  client: Client,
  key: "a" | "b",
  tenantId: string,
  authorId: string,
  listingId: string,
): Promise<Pick<SeededTenant, "postId" | "postTitle" | "postSlug">> {
  const postTitle = `Nota reservada ${key.toUpperCase()} del blog semilla`;
  const postSlug = `nota-reservada-${key}-del-blog-semilla`;
  const postId = await id(
    client,
    `INSERT INTO "Post" ("tenantId","authorId","coverCloudinaryId") VALUES ($1,$2,$3) RETURNING "id"`,
    [tenantId, authorId, `smartprop/${tenantId}/blog/semilla`],
  );
  await client.query(
    `INSERT INTO "PostTranslation" ("postId","tenantId","locale","slug","title","excerpt","coverAlt","contentJson")
     VALUES ($1,$2,'es',$3,$4,$5,$6,$7::jsonb)`,
    [
      postId,
      tenantId,
      postSlug,
      postTitle,
      `Resumen reservado de la nota ${key.toUpperCase()}`,
      "Portada de la nota semilla",
      JSON.stringify({
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: `Contenido reservado de la nota ${key.toUpperCase()}.` },
            ],
          },
        ],
      }),
    ],
  );
  await client.query(
    `INSERT INTO "PostListing" ("postId","listingId","tenantId") VALUES ($1,$2,$3)`,
    [postId, listingId, tenantId],
  );
  // Una nota nace borrador (trigger de la 024); se publica con la transicion.
  await client.query(
    `UPDATE "Post" SET "status" = 'published', "publishedAt" = '2026-11-10T12:00:00Z' WHERE "id" = $1`,
    [postId],
  );
  return { postId, postTitle, postSlug };
}

/** CRM de un tenant (M5-02): contacto con consentimiento, lead asignado al agente sobre la publicacion sembrada, consulta y visita. */
async function seedCrm(
  client: Client,
  key: "a" | "b",
  tenantId: string,
  agentId: string,
  listingId: string,
): Promise<
  Pick<
    SeededTenant,
    | "contactId"
    | "contactName"
    | "contactEmail"
    | "consentId"
    | "leadId"
    | "leadActivityId"
    | "leadMessage"
    | "visitId"
  >
> {
  const contactName = `Persona reservada ${key.toUpperCase()} Semilla`;
  const contactEmail = `persona-reservada-${key}@example.com`;
  const leadMessage = `Mensaje reservado del lead ${key.toUpperCase()}`;
  const contactId = await id(
    client,
    `INSERT INTO "Contact" ("tenantId","name","emailNorm","phoneE164") VALUES ($1,$2,$3,$4) RETURNING "id"`,
    [tenantId, contactName, contactEmail, key === "a" ? "+5493434000001" : "+5493434000002"],
  );
  const consentId = await id(
    client,
    `INSERT INTO "Consent" ("tenantId","contactId","textVersion") VALUES ($1,$2,1) RETURNING "id"`,
    [tenantId, contactId],
  );
  const leadId = await id(
    client,
    `INSERT INTO "Lead" ("tenantId","contactId","listingId","assignedUserId","source","channel","locale","seenAt")
     VALUES ($1,$2,$3,$4,'form','direct','es', now()) RETURNING "id"`,
    [tenantId, contactId, listingId, agentId],
  );
  const leadActivityId = await id(
    client,
    `INSERT INTO "LeadActivity" ("tenantId","leadId","type","body","data") VALUES ($1,$2,'inquiry',$3,'{"source":"form"}'::jsonb) RETURNING "id"`,
    [tenantId, leadId, leadMessage],
  );
  const visitId = await id(
    client,
    `INSERT INTO "Visit" ("tenantId","leadId","listingId","agentId","scheduledAt")
     VALUES ($1,$2,$3,$4, now() + interval '30 days') RETURNING "id"`,
    [tenantId, leadId, listingId, agentId],
  );
  return {
    contactId,
    contactName,
    contactEmail,
    consentId,
    leadId,
    leadActivityId,
    leadMessage,
    visitId,
  };
}

/** Filas de los catalogos globales que usa el inventario sembrado (compartidas por A y B). */
export interface SeededCatalog {
  propertyTypeId: string;
  amenityId: string;
  roomTypeId: string;
}

export interface SeedResult {
  a: SeededTenant;
  b: SeededTenant;
  catalog: SeededCatalog;
  /** Ids del catalogo de planes (M8-02). */
  plans: SeededPlans;
  superadminId: string;
  superadminEmail: string;
  superadminRefreshHash: string;
}

async function id(client: Client, sql: string, params: unknown[]): Promise<string> {
  const { rows } = await client.query<{ id: string }>(sql, params);
  return rows[0]!.id;
}

/** Catalogos globales minimos (idempotente: otras siembras pueden haberlos creado). */
async function seedCatalog(client: Client): Promise<SeededCatalog> {
  const ensure = async (table: string, slug: string, name: string): Promise<string> => {
    await client.query(
      `INSERT INTO "${table}" ("slug","name") VALUES ($1,$2) ON CONFLICT ("slug") DO NOTHING`,
      [slug, name],
    );
    return id(client, `SELECT "id" FROM "${table}" WHERE "slug" = $1`, [slug]);
  };
  return {
    propertyTypeId: await ensure("PropertyType", "seed-tipo", "Tipo de prueba"),
    amenityId: await ensure("Amenity", "seed-comodidad", "Comodidad de prueba"),
    roomTypeId: await ensure("RoomType", "seed-ambiente", "Ambiente de prueba"),
  };
}

/** Inventario de un tenant: propiedad con medio, ambiente y comodidad, y una publicacion con traduccion e historial. */
async function seedInventory(
  client: Client,
  tenantId: string,
  agentId: string,
  catalog: SeededCatalog,
): Promise<
  Pick<
    SeededTenant,
    | "propertyId"
    | "mediaId"
    | "roomId"
    | "listingId"
    | "translationId"
    | "translationSlug"
    | "historyId"
  >
> {
  const propertyId = await id(
    client,
    `INSERT INTO "Property" ("tenantId","propertyTypeId","address","lat","lng","coveredM2","totalM2","bedrooms")
     VALUES ($1,$2,'San Martin 123',-32.03,-60.31,80,120,3) RETURNING "id"`,
    [tenantId, catalog.propertyTypeId],
  );
  const mediaId = await id(
    client,
    `INSERT INTO "PropertyMedia" ("tenantId","propertyId","type","cloudinaryId","position","altByLocale")
     VALUES ($1,$2,'image',$3,0,'{"es":"Frente de la casa"}'::jsonb) RETURNING "id"`,
    [tenantId, propertyId, `smartprop/${tenantId}/properties/${propertyId}/foto_1`],
  );
  const roomId = await id(
    client,
    `INSERT INTO "PropertyRoom" ("tenantId","propertyId","roomTypeId","quantity")
     VALUES ($1,$2,$3,3) RETURNING "id"`,
    [tenantId, propertyId, catalog.roomTypeId],
  );
  await client.query(
    `INSERT INTO "PropertyAmenity" ("tenantId","propertyId","amenityId") VALUES ($1,$2,$3)`,
    [tenantId, propertyId, catalog.amenityId],
  );
  const listingId = await id(
    client,
    `INSERT INTO "Listing" ("tenantId","propertyId","operation","status","priceAmount","priceCurrency","agentId")
     VALUES ($1,$2,'sale','draft',14500000,'USD',$3) RETURNING "id"`,
    [tenantId, propertyId, agentId],
  );
  // Una publicacion nace como borrador (trigger de la 015); se publica con la transicion.
  await client.query(
    `UPDATE "Listing" SET "status" = 'published', "publishedAt" = now() WHERE "id" = $1`,
    [listingId],
  );
  // Mismo slug en A y B a proposito: es unico por tenant + idioma, no global.
  const translationSlug = "casa-con-pileta";
  const translationId = await id(
    client,
    `INSERT INTO "ListingTranslation" ("tenantId","listingId","locale","slug","title","description")
     VALUES ($1,$2,'es',$3,'Casa con pileta','Hermosa casa de prueba.') RETURNING "id"`,
    [tenantId, listingId, translationSlug],
  );
  const historyId = await id(
    client,
    `INSERT INTO "ListingStatusHistory" ("tenantId","listingId","fromStatus","toStatus")
     VALUES ($1,$2,'draft','published') RETURNING "id"`,
    [tenantId, listingId],
  );
  return { propertyId, mediaId, roomId, listingId, translationId, translationSlug, historyId };
}

async function seedTenant(
  client: Client,
  key: "a" | "b",
  catalog: SeededCatalog,
  plans: SeededPlans,
): Promise<SeededTenant> {
  const slug = `inmo-${key}`;
  const siteKey = `enc:site-key-${key}`;
  const domain = `${slug}.example.com`;
  const tenantId = await id(
    client,
    `INSERT INTO "Tenant" ("slug","timezone","status","siteApiKeyEnc","domain")
     VALUES ($1,'America/Argentina/Cordoba','active',$2,$3) RETURNING "id"`,
    [slug, siteKey, domain],
  );
  // Sitio publicado (M4-02): A con espanol y portugues, B solo espanol (como los tenants de los E2E).
  const brandName = `Inmobiliaria ${key.toUpperCase()} de prueba`;
  await client.query(
    `INSERT INTO "TenantSite" ("tenantId","draftConfig","publishedConfig","publishedVersion","publishedAt")
     VALUES ($1,$2::jsonb,$2::jsonb,1,'2026-11-10T12:00:00Z')`,
    [
      tenantId,
      JSON.stringify(
        defaultSiteConfig({ brandName, locales: key === "a" ? ["es", "pt"] : ["es"] }),
      ),
    ],
  );
  // Backoffice y editor del sitio (M9-02): version 1 publicada, corrida de onboarding terminada con un item de la
  // checklist, un despliegue y un `jti` de vista previa canjeado (todos sin datos personales).
  await client.query(
    `INSERT INTO "TenantSiteVersion" ("tenantId","version","status","config","publishedAt")
     SELECT "tenantId", 1, 'published', "publishedConfig", "publishedAt" FROM "TenantSite" WHERE "tenantId" = $1`,
    [tenantId],
  );
  await client.query(
    `INSERT INTO "OnboardingRun" ("tenantId","steps","runs") VALUES ($1,'{}'::jsonb,1)`,
    [tenantId],
  );
  await client.query(
    `INSERT INTO "OnboardingChecklistItem" ("tenantId","item","status","completedAt")
     VALUES ($1,'dns_access','done', now())`,
    [tenantId],
  );
  await client.query(
    `INSERT INTO "Deployment" ("tenantId","version","wave","status","finishedAt")
     VALUES ($1,'abc1234',1,'succeeded', now())`,
    [tenantId],
  );
  await client.query(
    `INSERT INTO "SitePreviewUse" ("tenantId","jti","expiresAt") VALUES ($1, gen_random_uuid(), now() + interval '5 minutes')`,
    [tenantId],
  );
  await client.query(
    `INSERT INTO "SitePreviewSession" ("tenantId","sessionHash","draft","expiresAt")
     VALUES ($1, encode(sha256(gen_random_uuid()::text::bytea), 'hex'), '{"preview":true}'::jsonb, now() + interval '15 minutes')`,
    [tenantId],
  );
  const user = (role: string, email: string) =>
    id(
      client,
      `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash")
       VALUES ($1,$2,$3,$3,$5,$4) RETURNING "id"`,
      [tenantId, role, email, `hash-de-prueba-${key}`, `Usuario ${role} ${key}`],
    );
  const ownerEmail = `owner-${key}@example.com`;
  const agentEmail = `owner-${key}2@example.com`;
  const ownerId = await user("owner", ownerEmail);
  const agentId = await user("agent", agentEmail);

  const refreshTokenHash = `rt-hash-${key}`;
  const refreshTokenId = await id(
    client,
    `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt")
     VALUES ($1,$2,$3,gen_random_uuid(), now() + interval '30 days') RETURNING "id"`,
    [ownerId, tenantId, refreshTokenHash],
  );
  const invitationHash = `inv-hash-${key}`;
  const invitationId = await id(
    client,
    `INSERT INTO "Invitation" ("tenantId","emailNorm","name","role","tokenHash","expiresAt")
     VALUES ($1,$2,$4,'agent',$3, now() + interval '7 days') RETURNING "id"`,
    [tenantId, `invitado-${key}@example.com`, invitationHash, `Invitado ${key}`],
  );
  const resetHash = `reset-hash-${key}`;
  const resetId = await id(
    client,
    `INSERT INTO "PasswordResetToken" ("tenantId","userId","tokenHash","expiresAt")
     VALUES ($1,$2,$3, now() + interval '30 minutes') RETURNING "id"`,
    [tenantId, ownerId, resetHash],
  );
  const auditId = await id(
    client,
    `INSERT INTO "AuditLog" ("tenantId","userId","entity","entityId","action")
     VALUES ($1,$2,'User',$2,'create') RETURNING "id"`,
    [tenantId, ownerId],
  );
  const errorLogId = await id(
    client,
    `INSERT INTO "ErrorLog" ("fingerprint","source","errorType","message","tenantId")
     VALUES ($1,'api','Error','mensaje filtrado',$2) RETURNING "id"`,
    [`fp-${key}`, tenantId],
  );
  const outboxId = await id(
    client,
    `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey","payload")
     VALUES ($1,'revalidate',$2,'{}'::jsonb) RETURNING "id"`,
    [tenantId, `seed:${key}:revalidate`],
  );
  const inventory = await seedInventory(client, tenantId, agentId, catalog);
  const metrics = await seedMetrics(client, tenantId, key, inventory.listingId);
  const crm = await seedCrm(client, key, tenantId, agentId, inventory.listingId);
  const billing = await seedBilling(client, key, tenantId, plans);
  const exportId = randomUUID();
  const exportKey = `smartprop/${tenantId}/exports/${exportId}.zip`;
  await client.query(
    // D25: ya con las 3 descargas entregadas (no cuenta como pedido activo del tenant: las pruebas piden exportaciones nuevas).
    `INSERT INTO "DataExport" ("id","tenantId","status","datasets","storageKey","readyAt","expiresAt","downloadCount")
     VALUES ($1,$2,'ready',ARRAY['properties','leads'],$3, now(), now() + interval '7 days', 3)`,
    [exportId, tenantId, exportKey],
  );
  const blog = await seedBlog(client, key, tenantId, ownerId, inventory.listingId);
  return {
    ...inventory,
    ...metrics,
    ...crm,
    ...billing,
    exportId,
    exportKey,
    ...blog,
    id: tenantId,
    slug,
    ownerId,
    ownerEmail,
    agentId,
    agentEmail,
    refreshTokenId,
    refreshTokenHash,
    invitationId,
    invitationHash,
    resetId,
    resetHash,
    auditId,
    errorLogId,
    outboxId,
    siteKey,
    domain,
    brandName,
  };
}

/**
 * Metricas de un tenant (M6-02). `occurredAt` es el `now()` de la base de pruebas: la migracion 020 ya creo la
 * particion de hoy, asi que no hace falta preparar particiones para sembrar.
 */
async function seedMetrics(
  client: Client,
  tenantId: string,
  key: string,
  listingId: string,
): Promise<
  Pick<SeededTenant, "metricEventId" | "metricRejectionId" | "searchEventId" | "metricCampaign">
> {
  const hash = createHash("sha256").update(`seed-visitor-${key}`).digest("hex");
  const metricEventId = await id(
    client,
    `INSERT INTO "MetricEvent" ("id","tenantId","day","eventType","pageType","device","locale","visitorDayHash","occurredAt")
     VALUES (gen_random_uuid(),$1,(now() AT TIME ZONE 'UTC')::date,'page_view','home','desktop','es',$2,now())
     RETURNING "id"`,
    [tenantId, hash],
  );
  const metricRejectionId = await id(
    client,
    `INSERT INTO "MetricRejection" ("tenantId","day","reason","layer","count")
     VALUES ($1,(now() AT TIME ZONE 'UTC')::date,'bot_user_agent',3,7) RETURNING "id"`,
    [tenantId],
  );
  const searchEventId = await id(
    client,
    `INSERT INTO "SearchEvent" ("tenantId","day","occurredAt","visitorDayHash","filtersKey","locale","operation","resultCount")
     VALUES ($1,(now() AT TIME ZONE 'UTC')::date,now(),$2,$3,'es','sale',0) RETURNING "id"`,
    [tenantId, hash, `seed-filters-${key}`],
  );
  const metricCampaign = `iso-campania-${key}`;
  // Resumen (M6-03): un agregado diario, uno de busquedas y el marcador del dia. La campania lleva el tenant: es el
  // marcador de fuga que la suite de aislamiento busca en las respuestas del panel.
  await client.query(
    `INSERT INTO "MetricSummary" ("tenantId","day","eventType","pageType","channel","platform","campaign","device","locale",
       "count","uniqueVisitors","entries")
     VALUES ($1,(now() AT TIME ZONE 'UTC')::date - 1,'page_view','home','organic_social','instagram',$2,'desktop','es',5,3,3)`,
    [tenantId, metricCampaign],
  );
  await client.query(
    `INSERT INTO "SearchSummary" ("tenantId","day","operation","bedroomsBucket","searches","zeroResults")
     VALUES ($1,(now() AT TIME ZONE 'UTC')::date - 1,'sale','any',4,2)`,
    [tenantId],
  );
  await client.query(
    `INSERT INTO "MetricSummaryDay" ("tenantId","day","timezone","windowStart","windowEnd","events","searches","uniqueVisitors")
     VALUES ($1,(now() AT TIME ZONE 'UTC')::date - 1,'America/Argentina/Cordoba',
             now() - interval '2 days', now() - interval '1 day', 5, 4, 3)`,
    [tenantId],
  );
  // D34: apariciones de la publicacion en resultados (ayer, cantidad distinta por tenant para detectar fugas).
  await client.query(
    `INSERT INTO "ListingImpressionDay" ("tenantId","listingId","day","count")
     VALUES ($1,$2,(now() AT TIME ZONE 'UTC')::date - 1,$3)`,
    [tenantId, listingId, key === "a" ? 111 : 222],
  );
  return { metricEventId, metricRejectionId, searchEventId, metricCampaign };
}

/**
 * Siembra dos tenants completos (A y B) y un superadmin con filas sin tenant. Recibe un cliente del rol
 * `migrator` (dueño con BYPASSRLS): es el unico modo de crear filas sin tenant, y solo se usa para
 * sembrar; las aserciones de aislamiento se hacen siempre como `app`.
 */
export async function seedTwoTenants(migrator: Client): Promise<SeedResult> {
  const catalog = await seedCatalog(migrator);
  const plans = await seedPlanCatalog(migrator);
  const a = await seedTenant(migrator, "a", catalog, plans);
  const b = await seedTenant(migrator, "b", catalog, plans);

  const superadminEmail = "root@example.com";
  const superadminId = await id(
    migrator,
    `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash","totpSecretEnc")
     VALUES (NULL,'superadmin',$1,$1,'Root','hash-root','enc:totp') RETURNING "id"`,
    [superadminEmail],
  );
  const superadminRefreshHash = "rt-hash-root";
  await migrator.query(
    `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt","mfaVerifiedAt")
     VALUES ($1,NULL,$2,gen_random_uuid(), now() + interval '30 days', now())`,
    [superadminId, superadminRefreshHash],
  );
  // Filas fuera de tenant (D20 no define quien las lee; ver "Dudas" del reporte de M1-03).
  await migrator.query(
    `INSERT INTO "AuditLog" ("tenantId","entity","entityId","action")
     VALUES (NULL,'Tenant',gen_random_uuid(),'create')`,
  );
  await migrator.query(
    `INSERT INTO "ErrorLog" ("fingerprint","source","errorType","message")
     VALUES ('fp-null','api','Error','sin tenant')`,
  );
  await migrator.query(
    `INSERT INTO "OutboxJob" ("type","idempotencyKey") VALUES ('admin_alert','seed:null')`,
  );
  return { a, b, catalog, plans, superadminId, superadminEmail, superadminRefreshHash };
}
