import {
  LeadActivityDtoSchema,
  LeadDetailDtoSchema,
  LeadListItemDtoSchema,
  VisitDtoSchema,
} from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import type { ConsentModel } from "../../db/models/consent.model.js";
import type { ContactModel } from "../../db/models/contact.model.js";
import type { LeadActivityModel } from "../../db/models/lead-activity.model.js";
import type { LeadModel } from "../../db/models/lead.model.js";
import type { LeadSearchRow, VisitSearchRow } from "../../db/repositories/lead.repository.js";
import { toActivityDto, toLeadDetailDto, toLeadListItemDto, toVisitDto } from "./leads.mapper.js";

const ID = {
  lead: "11111111-1111-4111-8111-111111111111",
  contact: "22222222-2222-4222-8222-222222222222",
  listing: "33333333-3333-4333-8333-333333333333",
  user: "44444444-4444-4444-8444-444444444444",
  tenant: "55555555-5555-4555-8555-555555555555",
  activity: "66666666-6666-4666-8666-666666666666",
  visit: "77777777-7777-4777-8777-777777777777",
};
const AT = new Date("2026-11-14T15:00:00.000Z");

const row: LeadSearchRow = {
  id: ID.lead,
  contactId: ID.contact,
  contactName: "Juana Pérez",
  listingId: ID.listing,
  listingTitle: "Casa luminosa",
  source: "form",
  channel: "organic_search",
  platform: "google",
  campaign: "primavera",
  assignedUserId: ID.user,
  assignedUserName: "Ana Agente",
  status: "new",
  lostReason: null,
  seenAt: null,
  firstResponseAt: null,
  createdAt: AT,
  updatedAt: AT,
};

describe("toLeadListItemDto", () => {
  it("cumple el contrato de shared y no lleva email, telefono, tenantId ni hash", () => {
    const dto = toLeadListItemDto(row);
    expect(LeadListItemDtoSchema.strict().parse(dto)).toEqual(dto);
    const text = JSON.stringify(dto);
    for (const forbidden of ["tenantId", "visitorDayHash", "emailNorm", "phoneE164", "email"]) {
      expect(text).not.toContain(forbidden);
    }
    expect(dto.createdAt).toBe("2026-11-14T15:00:00.000Z");
  });

  it("sin publicacion ni agente: null (no un objeto con nulos)", () => {
    const dto = toLeadListItemDto({
      ...row,
      listingId: null,
      listingTitle: null,
      assignedUserId: null,
      assignedUserName: null,
      channel: null,
      platform: null,
      campaign: null,
      seenAt: AT,
      firstResponseAt: AT,
    });
    expect(dto).toMatchObject({ listing: null, assignedUser: null, channel: null });
    expect(dto.seenAt).toBe(AT.toISOString());
    expect(LeadListItemDtoSchema.parse(dto)).toBeTruthy();
  });
});

const fakeLead = (extra: Partial<LeadModel> = {}): LeadModel =>
  ({
    id: ID.lead,
    tenantId: ID.tenant,
    contactId: ID.contact,
    listingId: ID.listing,
    assignedUserId: ID.user,
    status: "negotiating",
    lostReason: null,
    source: "form",
    channel: "direct",
    platform: null,
    campaign: null,
    landingPageType: null,
    locale: "es",
    visitorDayHash: "abcdef0123456789abcdef",
    seenAt: AT,
    firstResponseAt: AT,
    createdAt: AT,
    updatedAt: AT,
    ...extra,
  }) as LeadModel;

const fakeActivity = (extra: Partial<LeadActivityModel>): LeadActivityModel =>
  ({
    id: ID.activity,
    tenantId: ID.tenant,
    leadId: ID.lead,
    type: "note",
    body: "Llamar mañana",
    data: null,
    userId: ID.user,
    createdAt: AT,
    ...extra,
  }) as LeadActivityModel;

const users = new Map([[ID.user, { id: ID.user, name: "Ana Agente" }]]);

describe("toActivityDto", () => {
  it.each<[string, Partial<LeadActivityModel>]>([
    ["inquiry", { type: "inquiry", userId: null, body: "Hola", data: { source: "form" } }],
    ["note", { type: "note" }],
    ["call", { type: "call" }],
    [
      "status_change",
      { type: "status_change", body: null, data: { from: "new", to: "lost", lostReason: "price" } },
    ],
    ["visit", { type: "visit", body: null, data: { visitId: ID.visit, event: "rescheduled" } }],
    [
      "email",
      {
        type: "email",
        userId: null,
        body: null,
        data: { template: "lead_new", recipient: "tenant" },
      },
    ],
  ])("%s cumple el contrato (union discriminada de shared)", (_type, extra) => {
    const dto = toActivityDto(fakeActivity(extra), users);
    expect(LeadActivityDtoSchema.parse(dto)).toEqual(dto);
    expect(JSON.stringify(dto)).not.toContain("tenantId");
  });

  it("el autor es el usuario, o null si el autor es el visitante o el sistema, o ya no existe", () => {
    expect(toActivityDto(fakeActivity({}), users).user).toEqual({
      id: ID.user,
      name: "Ana Agente",
    });
    expect(toActivityDto(fakeActivity({ userId: null }), users).user).toBeNull();
    expect(
      toActivityDto(fakeActivity({ userId: "99999999-9999-4999-8999-999999999999" }), users).user,
    ).toBeNull();
  });

  it("un `data` que no cumple el contrato NO se envia: lanza (500), no manda una forma inesperada", () => {
    expect(() =>
      toActivityDto(
        fakeActivity({ type: "status_change", body: null, data: { from: "xx" } }),
        users,
      ),
    ).toThrow();
    expect(() => toActivityDto(fakeActivity({ type: "visit", data: null }), users)).toThrow();
  });
});

describe("toLeadDetailDto", () => {
  const contact = {
    id: ID.contact,
    tenantId: ID.tenant,
    name: "Juana Pérez",
    emailNorm: "juana@example.com",
    phoneE164: "+5493434123456",
    anonymizedAt: null,
  } as ContactModel;
  const consent = { textVersion: 3, acceptedAt: AT } as ConsentModel;

  it("cumple el contrato, no lleva tenantId ni visitorDayHash, y mapea contacto, consentimiento y linea de tiempo", () => {
    const visit = toVisitDto({
      id: ID.visit,
      leadId: ID.lead,
      contactId: ID.contact,
      contactName: "Juana Pérez",
      listingId: ID.listing,
      listingTitle: "Casa luminosa",
      agentId: ID.user,
      agentName: "Ana Agente",
      status: "scheduled",
      scheduledAt: AT,
      createdAt: AT,
    } satisfies VisitSearchRow);
    const dto = toLeadDetailDto({
      lead: fakeLead(),
      contact,
      listingTitle: "Casa luminosa",
      assignedUser: { id: ID.user, name: "Ana Agente" },
      consent,
      activities: [fakeActivity({})],
      visits: [visit],
      users,
    });
    expect(LeadDetailDtoSchema.parse(dto)).toEqual(dto);
    expect(VisitDtoSchema.parse(dto.visits[0])).toBeTruthy();
    expect(dto.contact).toEqual({
      id: ID.contact,
      name: "Juana Pérez",
      email: "juana@example.com",
      phone: "+5493434123456",
      anonymizedAt: null,
    });
    expect(dto.consent).toEqual({ textVersion: 3, acceptedAt: AT.toISOString() });
    const text = JSON.stringify(dto);
    expect(text).not.toContain("tenantId");
    expect(text).not.toContain("visitorDayHash");
    expect(text).not.toContain("abcdef0123456789abcdef");
  });

  it("sin consentimiento (carga manual) ni publicacion: null", () => {
    const dto = toLeadDetailDto({
      lead: fakeLead({ listingId: null, source: "manual_phone", channel: null, locale: null }),
      contact,
      listingTitle: null,
      assignedUser: null,
      consent: null,
      activities: [],
      visits: [],
      users,
    });
    expect(dto).toMatchObject({ consent: null, listing: null, assignedUser: null, locale: null });
    expect(LeadDetailDtoSchema.parse(dto)).toBeTruthy();
  });

  it("un contacto anonimizado conserva `anonymizedAt` y los datos nulos", () => {
    const anon = {
      ...contact,
      name: "Anonimizado",
      emailNorm: null,
      phoneE164: null,
      anonymizedAt: AT,
    } as ContactModel;
    const dto = toLeadDetailDto({
      lead: fakeLead(),
      contact: anon,
      listingTitle: null,
      assignedUser: null,
      consent: null,
      activities: [],
      visits: [],
      users,
    });
    expect(dto.contact).toMatchObject({ email: null, phone: null, anonymizedAt: AT.toISOString() });
  });
});
