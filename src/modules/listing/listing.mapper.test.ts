import {
  ListingDtoSchema,
  ListingListItemDtoSchema,
  ListingStatusHistoryDtoSchema,
  type UserRef,
} from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import type { ListingStatusHistoryModel } from "../../db/models/listing-status-history.model.js";
import type { ListingTranslationModel } from "../../db/models/listing-translation.model.js";
import type { ListingModel } from "../../db/models/listing.model.js";
import type { ListingSearchRow } from "../../db/repositories/listing.repository.js";
import { toHistoryDto, toListingDto, toListingListItemDto } from "./listing.mapper.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";
const time = { now: new Date("2026-11-16T12:00:00Z"), timeZone: "America/Argentina/Cordoba" };

const listing = {
  id: ID,
  tenantId: TENANT,
  propertyId: "33333333-3333-4333-8333-333333333333",
  operation: "sale",
  status: "published",
  closedReason: null,
  priceAmount: 14_500_000,
  priceCurrency: "USD",
  priceVisible: true,
  expensesAmountArs: null,
  financingAvailable: false,
  financingDetail: null,
  isFeatured: false,
  agentId: null,
  publishedAt: new Date("2026-11-11T12:00:00Z"),
  closedAt: null,
  createdAt: new Date("2026-11-10T12:00:00Z"),
  updatedAt: new Date("2026-11-11T12:00:00Z"),
} as unknown as ListingModel;

const translation = (locale: string, slug: string): ListingTranslationModel =>
  ({
    locale,
    slug,
    title: `Titulo ${locale}`,
    description: "d",
    status: "draft",
    tenantId: TENANT,
  }) as unknown as ListingTranslationModel;

describe("toListingDto", () => {
  it("respeta el contrato, calcula los dias en el mercado y NO expone tenantId", () => {
    const dto = toListingDto(
      listing,
      [translation("pt", "pt-1"), translation("es", "es-1")],
      null,
      time,
    );
    expect(ListingDtoSchema.parse(dto)).toEqual(dto);
    expect(dto.daysOnMarket).toBe(5);
    expect(dto.translations.map((t) => t.locale)).toEqual(["es", "pt"]);
    expect(JSON.stringify(dto)).not.toContain(TENANT);
    expect(Object.keys(dto)).not.toContain("tenantId");
  });
});

describe("toHistoryDto", () => {
  const row = (userId: string | null) =>
    ({
      id: ID,
      listingId: ID,
      fromStatus: null,
      toStatus: "draft",
      closedReason: null,
      userId,
      createdAt: new Date("2026-11-10T12:00:00Z"),
    }) as unknown as ListingStatusHistoryModel;

  it("resuelve el autor y deja null si el usuario ya no existe o no hay", () => {
    const users = new Map<string, UserRef>([[ID, { id: ID, name: "Ana" }]]);
    expect(ListingStatusHistoryDtoSchema.parse(toHistoryDto(row(ID), users)).user).toEqual({
      id: ID,
      name: "Ana",
    });
    expect(toHistoryDto(row("44444444-4444-4444-8444-444444444444"), users).user).toBeNull();
    expect(toHistoryDto(row(null), users).user).toBeNull();
  });
});

describe("toListingListItemDto", () => {
  const base: ListingSearchRow = {
    id: ID,
    propertyId: ID,
    operation: "rent",
    status: "draft",
    closedReason: null,
    title: null,
    priceAmount: null,
    priceCurrency: "ARS",
    priceVisible: true,
    isFeatured: false,
    agentId: null,
    agentName: null,
    coverCloudinaryId: null,
    localityId: null,
    localityName: null,
    publishedAt: null,
    closedAt: null,
    updatedAt: new Date("2026-11-11T12:00:00Z"),
  };

  it("sin conteos (API sin resumenes) leadCount y visits30d salen null: el panel muestra '-', nunca 0", () => {
    const dto = toListingListItemDto(base, time, () => "https://x.test/t.jpg");
    expect(dto.leadCount).toBeNull();
    expect(dto.visits30d).toBeNull();
    expect(ListingListItemDtoSchema.parse(dto)).toEqual(dto);
  });

  it("con conteos los copia tal cual (0 es un valor, null es 'no disponible')", () => {
    const withStats = toListingListItemDto(base, time, () => "https://x.test/t.jpg", {
      leadCount: 0,
      visits30d: 12,
    });
    expect(withStats).toMatchObject({ leadCount: 0, visits30d: 12 });
    expect(ListingListItemDtoSchema.parse(withStats)).toEqual(withStats);
    const noVisits = toListingListItemDto(base, time, () => "https://x.test/t.jpg", {
      leadCount: 3,
      visits30d: null,
    });
    expect(noVisits).toMatchObject({ leadCount: 3, visits30d: null });
  });

  it("un borrador sin datos cumple el contrato (todo null)", () => {
    const dto = toListingListItemDto(base, time, () => "https://x.test/t.jpg");
    expect(ListingListItemDtoSchema.parse(dto)).toEqual(dto);
    expect(dto).toMatchObject({
      agent: null,
      coverThumbnailUrl: null,
      locality: null,
      daysOnMarket: null,
    });
  });

  it("arma la miniatura, el agente y la localidad cuando existen", () => {
    const dto = toListingListItemDto(
      {
        ...base,
        agentId: ID,
        agentName: "Ana",
        coverCloudinaryId: "smartprop/x",
        localityId: ID,
        localityName: "Oro Verde",
      },
      time,
      (id) => `https://x.test/${id}`,
    );
    expect(dto).toMatchObject({
      agent: { id: ID, name: "Ana" },
      coverThumbnailUrl: "https://x.test/smartprop/x",
      locality: { id: ID, name: "Oro Verde" },
    });
  });
});
