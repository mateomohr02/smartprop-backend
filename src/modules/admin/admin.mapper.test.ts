import { DeploymentDtoSchema, ONBOARDING_STEPS } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import {
  parseOnboardingSteps,
  parseSmoke,
  toDeploymentDto,
  withDerivedEmailItem,
  type ChecklistRowLike,
} from "./admin.mapper.js";

describe("mapeos del backoffice", () => {
  it("pasos de onboarding corruptos o fuera de orden se muestran como sin avanzar (no rompen la lista)", () => {
    for (const bad of [
      null,
      "texto",
      5,
      { create_tenant: { status: "inventado" } },
      { create_site: { status: "succeeded" } },
    ]) {
      const steps = parseOnboardingSteps(bad);
      expect(Object.keys(steps)).toEqual([...ONBOARDING_STEPS]);
      expect(Object.values(steps).every((step) => step.status === "pending")).toBe(true);
    }
  });

  it("un smoke guardado que no cumple el contrato se ignora", () => {
    expect(parseSmoke(null)).toBeNull();
    expect(parseSmoke({ profile: "release", passed: true, ranAt: "ayer", checks: [] })).toBeNull();
  });

  it("el DTO de despliegue cumple el contrato y no falla por un smoke invalido", () => {
    const dto = toDeploymentDto({
      id: "5f0a4e5c-7c40-4a52-9d9e-1a63a0f2c111",
      tenantId: "0b9f7a54-2a39-4f0e-8f0e-3d6d9a2c1b11",
      tenantSlug: "inmo-a",
      version: "abc1234",
      branch: "main",
      wave: 0,
      status: "succeeded",
      startedAt: new Date("2026-11-11T12:00:00Z"),
      finishedAt: new Date("2026-11-11T12:05:00Z"),
      smoke: { basura: true },
      rolledBackTo: null,
    });
    expect(DeploymentDtoSchema.parse(dto)).toMatchObject({
      smoke: null,
      finishedAt: "2026-11-11T12:05:00.000Z",
    });
  });

  describe("withDerivedEmailItem", () => {
    const updatedAt = new Date("2026-11-11T12:00:00Z");
    const row = (
      item: ChecklistRowLike["item"],
      status: ChecklistRowLike["status"],
    ): ChecklistRowLike => ({
      item,
      status,
      note: status === "not_applicable" ? "no aplica aca" : null,
      completedAt: status === "pending" ? null : "2026-11-01T00:00:00.000Z",
      completedBy: status === "pending" ? null : "b1b1b1b1-b1b1-4b1b-8b1b-b1b1b1b1b1b1",
    });
    const email = (rows: ChecklistRowLike[]) =>
      rows.find((r) => r.item === "email_domain_verified");

    it("verificado -> done con la fecha del tenant, sin quien, aunque lo guardado diga otra cosa; no toca los otros items", () => {
      const out = withDerivedEmailItem(
        [row("dns_access", "done"), row("email_domain_verified", "pending")],
        { emailDomainStatus: "verified", updatedAt },
      );
      expect(email(out)).toEqual({
        item: "email_domain_verified",
        status: "done",
        note: null,
        completedAt: "2026-11-11T12:00:00.000Z",
        completedBy: null,
      });
      expect(out.filter((r) => r.item === "dns_access")).toHaveLength(1);
      expect(out.filter((r) => r.item === "email_domain_verified")).toHaveLength(1);
    });

    it("sin verificar -> pending (aunque estuviera done guardado o no hubiera fila); no aplica se respeta", () => {
      const tenant = { emailDomainStatus: "unverified", updatedAt };
      expect(
        email(withDerivedEmailItem([row("email_domain_verified", "done")], tenant))?.status,
      ).toBe("pending");
      expect(email(withDerivedEmailItem([], tenant))).toMatchObject({
        status: "pending",
        completedAt: null,
      });
      expect(
        email(withDerivedEmailItem([row("email_domain_verified", "not_applicable")], tenant)),
      ).toMatchObject({
        status: "not_applicable",
        note: "no aplica aca",
      });
    });
  });
});
