import { randomBytes, randomUUID } from "node:crypto";
import { FEATURE_KEYS, type FeatureKey } from "@smartprop/shared";
import type { Client } from "pg";
import request from "supertest";
import type { Express } from "express";
import type {
  PublicSiteConfig,
  SiteFeatureSource,
} from "../src/modules/public-site/public-site.config.js";
import { SITE_HEADERS, signSiteRequest } from "../src/shared/middlewares/index.js";
import { startAuthHarness, type AuthHarness } from "./auth-harness.js";

/**
 * Mundo de las pruebas del sitio publico (M4-02): dos tenants (A y B, ver `seedTwoTenants`: cada uno con su
 * `TenantSite` publicado, dominio y una publicacion `published`), claves de sitio, la app con el cableado de
 * produccion de `/public/*` y atajos para firmar pedidos y sembrar publicaciones en cualquier estado.
 * Todo lo sembrado lo escribe el rol `migrator`; las lecturas pasan por el rol `app` con RLS.
 */

export type TenantKey = "a" | "b";
export const ALL_FEATURES: readonly FeatureKey[] = FEATURE_KEYS;

export interface ListingSpec {
  operation?: "sale" | "rent" | "temporary";
  state?: "draft" | "published" | "paused" | "closed";
  /** Unidad minima. Por defecto USD 100.000,00 visible. */
  price?: { amount: number; currency: "USD" | "ARS"; visible?: boolean };
  featured?: boolean;
  expensesAmountArs?: number | null;
  /** D32. */
  financing?: { available: boolean; detail?: string | null };
  publishedAt?: string;
  translations?: Array<{
    locale: "es" | "pt" | "en";
    slug: string;
    title: string;
    description?: string;
    status?: "draft" | "approved";
  }>;
  property?: {
    propertyTypeId?: string;
    localityId?: string | null;
    neighborhoodId?: string | null;
    address?: string;
    lat?: number | null;
    lng?: number | null;
    showExactLocation?: boolean;
    rooms?: number | null;
    bedrooms?: number | null;
    bathrooms?: number | null;
    coveredM2?: number | null;
    totalM2?: number | null;
    ageYears?: number | null;
    condition?: string | null;
  };
  media?: Array<{
    type?: "image" | "video" | "floorplan" | "tour";
    position: number;
    alt?: Record<string, string>;
  }>;
  amenityIds?: string[];
  rooms?: Array<{ roomTypeId: string; quantity: number }>;
}

export interface PublicSiteWorld {
  readonly h: AuthHarness;
  readonly app: Express;
  readonly migrator: Client;
  readonly siteKeys: Record<TenantKey, string>;
  readonly tenantId: Record<TenantKey, string>;
  /** Pedido GET firmado por el sitio del tenant (por defecto con su propia clave). */
  get(
    path: string,
    options?: { tenant?: TenantKey; signWith?: TenantKey | "none"; declare?: string },
  ): request.Test;
  signedHeaders(options: {
    method: string;
    url: string;
    declaredTenantId: string;
    signWith: TenantKey | "none";
    timestamp?: number;
    body?: string;
  }): Record<string, string>;
  /** Siembra una publicacion completa y devuelve sus ids. */
  addListing(
    tenant: TenantKey,
    spec?: ListingSpec,
  ): Promise<{ listingId: string; propertyId: string }>;
  /** Geografia: localidad (y su departamento y provincia) con slug y nombres a eleccion. */
  addLocality(input: {
    slug: string;
    name: string;
    departmentSlug?: string;
    provinceSlug?: string;
    provinceName?: string;
  }): Promise<string>;
  addNeighborhood(input: {
    localityId: string;
    slug: string;
    name: string;
    status?: "approved" | "pending_review";
    tenant?: TenantKey;
  }): Promise<string>;
  addCatalog(
    table: "PropertyType" | "Amenity" | "RoomType",
    slug: string,
    name: string,
  ): Promise<string>;
  /** Cambia columnas protegidas de `Tenant` (dominio, estado) con el rol de superadmin, como el backoffice. */
  setTenant(tenant: TenantKey, columns: Record<string, string | null>): Promise<void>;
  /** Reemplaza la config publicada del tenant (`null` = nunca publicada). */
  setPublishedConfig(tenant: TenantKey, config: unknown | null): Promise<void>;
  setFeatures(features: readonly FeatureKey[]): void;
  reset(): Promise<void>;
  close(): Promise<void>;
}

export async function startPublicSiteWorld(
  options: {
    rateLimit?: Partial<PublicSiteConfig>;
    /**
     * M8-02: NO inyecta la fuente falsa de features; el sitio lee `Subscription.featuresSnapshot` + `TenantFeature` de la
     * base, como en produccion. Por defecto (`false`) se mantiene la fuente falsa (`setFeatures`).
     */
    realFeatures?: boolean;
    /** Particiones diarias de `MetricEvent` (UTC, inclusive) para las pruebas que siembran eventos crudos (D41). */
    metricPartitions?: { from: string; to: string };
  } = {},
): Promise<PublicSiteWorld> {
  const h = await startAuthHarness(
    options.metricPartitions ? { metricPartitions: options.metricPartitions } : {},
  );
  const { migrator, cipher, clock } = h;
  const siteKeys: Record<TenantKey, string> = { a: "", b: "" };
  const tenantId: Record<TenantKey, string> = { a: "", b: "" };
  let features: readonly FeatureKey[] = ALL_FEATURES;
  const featureSource: SiteFeatureSource = {
    enabledFeatures: () => Promise.resolve([...features]),
  };
  const locationKey = randomBytes(32);
  const { app } = h.build({}, undefined, {
    publicSite: {
      locationKey,
      ...(options.realFeatures ? {} : { features: featureSource }),
      ...(options.rateLimit ? { config: options.rateLimit } : {}),
    },
  });

  const asSuperadmin = async (fn: () => Promise<void>): Promise<void> => {
    await migrator.query("BEGIN");
    try {
      await migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await fn();
      await migrator.query("COMMIT");
    } catch (error) {
      await migrator.query("ROLLBACK");
      throw error;
    }
  };

  const prepare = async (): Promise<void> => {
    const { seed } = h;
    tenantId.a = seed.a.id;
    tenantId.b = seed.b.id;
    await asSuperadmin(async () => {
      for (const key of ["a", "b"] as const) {
        siteKeys[key] = randomBytes(24).toString("hex");
        await migrator.query(`UPDATE "Tenant" SET "siteApiKeyEnc" = $1 WHERE "id" = $2`, [
          cipher.encrypt(siteKeys[key], seed[key].id),
          seed[key].id,
        ]);
      }
    });
  };
  await prepare();

  const one = async <T>(sql: string, params: unknown[] = []): Promise<T> => {
    const { rows } = await migrator.query<{ v: T }>(sql, params);
    return rows[0]!.v;
  };

  const signedHeaders: PublicSiteWorld["signedHeaders"] = (input) => {
    const key =
      input.signWith === "none" ? randomBytes(24).toString("hex") : siteKeys[input.signWith];
    const timestamp = input.timestamp ?? Math.floor(clock.now().getTime() / 1000);
    const nonce = randomBytes(16).toString("hex");
    return {
      [SITE_HEADERS.tenantId]: input.declaredTenantId,
      [SITE_HEADERS.timestamp]: String(timestamp),
      [SITE_HEADERS.nonce]: nonce,
      [SITE_HEADERS.signature]: signSiteRequest(key, {
        method: input.method,
        url: input.url,
        timestamp,
        nonce,
        tenantId: input.declaredTenantId,
        body: input.body ?? "",
      }),
    };
  };

  let counter = 0;
  const world: PublicSiteWorld = {
    h,
    app,
    migrator,
    siteKeys,
    tenantId,
    get(path, opts = {}) {
      const tenant = opts.tenant ?? "a";
      const declared = opts.declare ?? tenantId[tenant];
      const headers = signedHeaders({
        method: "GET",
        url: path,
        declaredTenantId: declared,
        signWith: opts.signWith ?? tenant,
      });
      let req = request(app).get(path);
      for (const [name, value] of Object.entries(headers)) req = req.set(name, value);
      return req;
    },
    signedHeaders,

    async addCatalog(table, slug, name) {
      await migrator.query(
        `INSERT INTO "${table}" ("slug","name") VALUES ($1,$2) ON CONFLICT ("slug") DO NOTHING`,
        [slug, name],
      );
      return one<string>(`SELECT "id" AS v FROM "${table}" WHERE "slug" = $1`, [slug]);
    },

    async addLocality({ slug, name, departmentSlug, provinceSlug, provinceName }) {
      counter += 1;
      await migrator.query(
        `INSERT INTO "Country" ("code","name") VALUES ('AR','Argentina') ON CONFLICT ("code") DO NOTHING`,
      );
      const countryId = await one<string>(`SELECT "id" AS v FROM "Country" WHERE "code" = 'AR'`);
      const pSlug = provinceSlug ?? "entre-rios";
      await migrator.query(
        `INSERT INTO "Province" ("countryId","externalSource","externalId","slug","name")
         VALUES ($1,'georef',$2,$3,$4) ON CONFLICT DO NOTHING`,
        [countryId, `pf-${pSlug}`, pSlug, provinceName ?? "Entre Rios"],
      );
      const provinceId = await one<string>(
        `SELECT "id" AS v FROM "Province" WHERE "externalSource" = 'georef' AND "externalId" = $1`,
        [`pf-${pSlug}`],
      );
      const dSlug = departmentSlug ?? "parana";
      await migrator.query(
        `INSERT INTO "Department" ("provinceId","externalSource","externalId","slug","name")
         VALUES ($1,'georef',$2,$3,$3) ON CONFLICT DO NOTHING`,
        [provinceId, `df-${pSlug}-${dSlug}`, dSlug],
      );
      const departmentId = await one<string>(
        `SELECT "id" AS v FROM "Department" WHERE "externalSource" = 'georef' AND "externalId" = $1`,
        [`df-${pSlug}-${dSlug}`],
      );
      await migrator.query(
        `INSERT INTO "Locality" ("departmentId","externalSource","externalId","slug","name")
         VALUES ($1,'georef',$2,$3,$4) ON CONFLICT DO NOTHING`,
        [departmentId, `lf-${pSlug}-${dSlug}-${slug}-${String(counter)}`, slug, name],
      );
      return one<string>(
        `SELECT "id" AS v FROM "Locality" WHERE "departmentId" = $1 AND "slug" = $2`,
        [departmentId, slug],
      );
    },

    async addNeighborhood({ localityId, slug, name, status = "approved", tenant }) {
      return one<string>(
        `INSERT INTO "Neighborhood" ("localityId","slug","name","reviewStatus","createdByTenantId")
         VALUES ($1,$2,$3,$4,$5) RETURNING "id" AS v`,
        [
          localityId,
          slug,
          name,
          status,
          status === "pending_review" && tenant ? tenantId[tenant] : null,
        ],
      );
    },

    async addListing(tenant, spec = {}) {
      const tenantUuid = tenantId[tenant];
      const price = spec.price ?? { amount: 10_000_000, currency: "USD" };
      const state = spec.state ?? "published";
      const p = spec.property ?? {};
      const has = <K extends keyof NonNullable<ListingSpec["property"]>>(key: K) => key in p;
      const propertyTypeId = p.propertyTypeId ?? h.seed.catalog.propertyTypeId;
      const propertyId = await one<string>(
        `INSERT INTO "Property" ("tenantId","propertyTypeId","localityId","neighborhoodId","address","lat","lng",
           "showExactLocation","rooms","bedrooms","bathrooms","coveredM2","totalM2","ageYears","condition")
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING "id" AS v`,
        [
          tenantUuid,
          propertyTypeId,
          p.localityId ?? null,
          p.neighborhoodId ?? null,
          p.address ?? "Calle Falsa 123",
          has("lat") ? p.lat : -32.03,
          has("lng") ? p.lng : -60.31,
          p.showExactLocation ?? false,
          p.rooms ?? null,
          p.bedrooms ?? null,
          p.bathrooms ?? null,
          p.coveredM2 ?? null,
          p.totalM2 ?? null,
          p.ageYears ?? null,
          p.condition ?? null,
        ],
      );
      const listingId = await one<string>(
        `INSERT INTO "Listing" ("tenantId","propertyId","operation","status","priceAmount","priceCurrency",
           "priceVisible","isFeatured","expensesAmountArs","financingAvailable","financingDetail")
         VALUES ($1,$2,$3,'draft',$4,$5,$6,$7,$8,$9,$10) RETURNING "id" AS v`,
        [
          tenantUuid,
          propertyId,
          spec.operation ?? "sale",
          price.amount,
          price.currency,
          price.visible ?? true,
          spec.featured ?? false,
          spec.expensesAmountArs ?? null,
          spec.financing?.available ?? false,
          spec.financing?.available ? (spec.financing.detail ?? null) : null,
        ],
      );
      const translations = spec.translations ?? [
        { locale: "es", slug: `casa-${randomUUID().slice(0, 8)}`, title: "Casa de prueba" },
      ];
      for (const t of translations) {
        await migrator.query(
          `INSERT INTO "ListingTranslation" ("tenantId","listingId","locale","slug","title","description","status")
           VALUES ($1,$2,$3,$4,$5,$6,$7)`,
          [
            tenantUuid,
            listingId,
            t.locale,
            t.slug,
            t.title,
            t.description ?? "Descripcion de prueba.",
            t.status ?? "draft",
          ],
        );
      }
      for (const m of spec.media ?? []) {
        await migrator.query(
          `INSERT INTO "PropertyMedia" ("tenantId","propertyId","type","cloudinaryId","position","altByLocale")
           VALUES ($1,$2,$3,$4,$5,$6::jsonb)`,
          [
            tenantUuid,
            propertyId,
            m.type ?? "image",
            `smartprop/${tenantUuid}/properties/${propertyId}/foto_${String(m.position)}`,
            m.position,
            JSON.stringify(m.alt ?? {}),
          ],
        );
      }
      for (const amenityId of spec.amenityIds ?? []) {
        await migrator.query(
          `INSERT INTO "PropertyAmenity" ("tenantId","propertyId","amenityId") VALUES ($1,$2,$3)`,
          [tenantUuid, propertyId, amenityId],
        );
      }
      for (const room of spec.rooms ?? []) {
        await migrator.query(
          `INSERT INTO "PropertyRoom" ("tenantId","propertyId","roomTypeId","quantity") VALUES ($1,$2,$3,$4)`,
          [tenantUuid, propertyId, room.roomTypeId, room.quantity],
        );
      }
      if (state !== "draft") {
        await migrator.query(
          `UPDATE "Listing" SET "status" = 'published', "publishedAt" = $2 WHERE "id" = $1`,
          [listingId, spec.publishedAt ?? clock.now().toISOString()],
        );
      }
      if (state === "paused") {
        await migrator.query(`UPDATE "Listing" SET "status" = 'paused' WHERE "id" = $1`, [
          listingId,
        ]);
      }
      if (state === "closed") {
        await migrator.query(
          `UPDATE "Listing" SET "status" = 'closed', "closedReason" = 'sold', "closedAt" = now() WHERE "id" = $1`,
          [listingId],
        );
      }
      return { listingId, propertyId };
    },

    async setTenant(tenant, columns) {
      await asSuperadmin(async () => {
        for (const [column, value] of Object.entries(columns)) {
          await migrator.query(`UPDATE "Tenant" SET "${column}" = $2 WHERE "id" = $1`, [
            tenantId[tenant],
            value,
          ]);
        }
      });
    },

    async setPublishedConfig(tenant, config) {
      await migrator.query(
        config === null
          ? `UPDATE "TenantSite" SET "publishedConfig" = NULL, "publishedVersion" = 0, "publishedAt" = NULL WHERE "tenantId" = $1`
          : `UPDATE "TenantSite" SET "publishedConfig" = $2::jsonb WHERE "tenantId" = $1`,
        config === null ? [tenantId[tenant]] : [tenantId[tenant], JSON.stringify(config)],
      );
    },

    setFeatures(next) {
      features = next;
    },

    async reset() {
      features = ALL_FEATURES;
      await h.reset();
      await prepare();
    },
    async close() {
      await h.close();
    },
  };
  return world;
}
