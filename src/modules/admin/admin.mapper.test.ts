import { DeploymentDtoSchema, ONBOARDING_STEPS } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import { parseOnboardingSteps, parseSmoke, toDeploymentDto } from "./admin.mapper.js";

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
});
