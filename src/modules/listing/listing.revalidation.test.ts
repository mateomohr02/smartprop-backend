import { describe, expect, it } from "vitest";
import { OutboxPayloadSchema } from "../../shared/outbox/index.js";
import { needsRevalidation, type RevalidationEvent } from "./listing.revalidation.js";

describe("needsRevalidation (L08)", () => {
  it("un borrador nunca fue publico: no revalida; el resto si", () => {
    expect(needsRevalidation("draft")).toBe(false);
    for (const status of ["published", "paused", "closed"]) {
      expect(needsRevalidation(status)).toBe(true);
    }
  });
});

describe("payload del job de revalidacion", () => {
  const events: RevalidationEvent[] = [
    "listing.updated",
    "listing.published",
    "listing.reactivated",
    "listing.paused",
    "listing.closed",
    "property.updated",
    "media.changed",
  ];

  it.each(events)(
    "el evento %s con solo IDs cumple la lista blanca del outbox (sin PII ni tenantId)",
    (event) => {
      const payload = {
        listingId: "6f1c1d36-0d36-4a58-a2b5-3f0a8d6f0c11",
        propertyId: "0c6ab7e0-62b0-4f7c-93ea-7a8c2e1d5b22",
        event,
      };
      expect(OutboxPayloadSchema.safeParse(payload).success).toBe(true);
      expect(
        OutboxPayloadSchema.safeParse({ ...payload, tenantId: payload.listingId }).success,
      ).toBe(false);
      expect(OutboxPayloadSchema.safeParse({ ...payload, address: "Calle 1" }).success).toBe(false);
    },
  );
});
