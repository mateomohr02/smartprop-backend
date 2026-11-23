import { describe, expect, it } from "vitest";
import { buildLeadFilter, buildVisitFilter, type LeadSearchPlan } from "./lead.repository.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const base: LeadSearchPlan = {
  timeZone: "America/Argentina/Cordoba",
  sorts: [{ field: "createdAt", dir: "desc" }],
  filters: {},
  limit: 20,
  offset: 0,
};

/** Los filtros del panel se arman como parametros: nada del usuario se interpola en el SQL. */
describe("buildLeadFilter", () => {
  it("sin filtros: solo el tenant (siempre el $1)", () => {
    const { where, bind } = buildLeadFilter(TENANT, base);
    expect(where).toBe(`l."tenantId" = $1::uuid`);
    expect(bind).toEqual([TENANT]);
  });

  it("cada filtro suma una condicion con su parametro", () => {
    const { where, bind } = buildLeadFilter(TENANT, {
      ...base,
      status: "contacted",
      source: "form",
      channel: "organic_search",
      lostReason: "price",
      listingId: "22222222-2222-4222-8222-222222222222",
      assignee: "33333333-3333-4333-8333-333333333333",
      unseen: true,
    });
    expect(where).toContain(`l."status" = $2::text`);
    expect(where).toContain(`l."source" = $3::text`);
    expect(where).toContain(`l."channel" = $4::text`);
    expect(where).toContain(`l."lostReason" = $5::text`);
    expect(where).toContain(`l."listingId" = $6::uuid`);
    expect(where).toContain(`l."assignedUserId" = $7::uuid`);
    expect(where).toContain(`l."seenAt" IS NULL`);
    expect(bind).toEqual([
      TENANT,
      "contacted",
      "form",
      "organic_search",
      "price",
      "22222222-2222-4222-8222-222222222222",
      "33333333-3333-4333-8333-333333333333",
    ]);
  });

  it("`unassigned` filtra los sin agente sin parametro; `unseen: false` no filtra", () => {
    const { where, bind } = buildLeadFilter(TENANT, {
      ...base,
      assignee: "unassigned",
      unseen: false,
    });
    expect(where).toContain(`l."assignedUserId" IS NULL`);
    expect(where).not.toContain("seenAt");
    expect(bind).toEqual([TENANT]);
  });

  it("los dias son del calendario del tenant: [inicio del primer dia, inicio del dia siguiente al ultimo)", () => {
    const { where, bind } = buildLeadFilter(TENANT, {
      ...base,
      from: "2026-11-10",
      to: "2026-11-12",
    });
    expect(where).toContain(`l."createdAt" >= ($2::date)::timestamp AT TIME ZONE $3::text`);
    expect(where).toContain(`l."createdAt" < (($4::date) + 1)::timestamp AT TIME ZONE $5::text`);
    expect(bind).toEqual([
      TENANT,
      "2026-11-10",
      "America/Argentina/Cordoba",
      "2026-11-12",
      "America/Argentina/Cordoba",
    ]);
  });

  it("q busca por nombre sin acentos, por email y (con 3 o mas digitos) por telefono", () => {
    const text = buildLeadFilter(TENANT, { ...base, q: "José" });
    expect(text.where).toContain(`strpos(c."nameNorm", catalog_norm($2::text)) > 0`);
    expect(text.where).toContain(`strpos(c."emailNorm", lower($2::text)) > 0`);
    expect(text.where).not.toContain("phoneE164");
    expect(text.bind).toEqual([TENANT, "José"]);

    const phone = buildLeadFilter(TENANT, { ...base, q: "+54 9 343 412" });
    expect(phone.where).toContain(`strpos(c."phoneE164", $3::text) > 0`);
    expect(phone.bind).toEqual([TENANT, "+54 9 343 412", "549343412"]);

    const short = buildLeadFilter(TENANT, { ...base, q: "12" });
    expect(short.where).not.toContain("phoneE164");
  });

  it("un texto malicioso viaja como parametro, nunca dentro del SQL", () => {
    const evil = `'; DROP TABLE "Lead"; --`;
    const { where, bind } = buildLeadFilter(TENANT, { ...base, q: evil, status: "new" });
    expect(where).not.toContain("DROP");
    expect(bind).toContain(evil);
  });
});

describe("buildVisitFilter", () => {
  const plan = {
    timeZone: "America/Argentina/Cordoba",
    order: "asc",
    limit: 20,
    offset: 0,
  } as const;

  it("sin filtros: solo el tenant", () => {
    expect(buildVisitFilter(TENANT, plan)).toEqual({
      where: `v."tenantId" = $1::uuid`,
      bind: [TENANT],
    });
  });

  it("filtros por estado, lead, publicacion, agente y dias del tenant", () => {
    const { where, bind } = buildVisitFilter(TENANT, {
      ...plan,
      status: "scheduled",
      leadId: "22222222-2222-4222-8222-222222222222",
      listingId: "33333333-3333-4333-8333-333333333333",
      agentId: "44444444-4444-4444-8444-444444444444",
      from: "2026-11-10",
      to: "2026-11-10",
    });
    expect(where).toContain(`v."status" = $2::text`);
    expect(where).toContain(`v."leadId" = $3::uuid`);
    expect(where).toContain(`v."listingId" = $4::uuid`);
    expect(where).toContain(`v."agentId" = $5::uuid`);
    expect(where).toContain(`v."scheduledAt" >= ($6::date)::timestamp AT TIME ZONE $7::text`);
    expect(where).toContain(`v."scheduledAt" < (($8::date) + 1)::timestamp AT TIME ZONE $9::text`);
    expect(bind).toHaveLength(9);
  });
});
