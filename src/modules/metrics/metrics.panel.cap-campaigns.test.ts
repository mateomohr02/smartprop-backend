import { MAX_LISTING_CAMPAIGN_ROWS } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import { capCampaigns } from "./metrics.panel.service.js";

const row = (campaign: string | null) => ({ campaign, detailViews: 1, leads: 0 });

describe("D34 · tope del desglose por campania", () => {
  it("hasta el tope, devuelve todas en el mismo orden", () => {
    const rows = [row("a"), row(null), row("b")];
    expect(capCampaigns(rows)).toEqual(rows);
  });

  it("sobre el tope se queda con las primeras (las de mas vistas) pero la fila sin campania nunca queda afuera", () => {
    const many = Array.from({ length: MAX_LISTING_CAMPAIGN_ROWS + 5 }, (_, i) =>
      row(`c${String(i)}`),
    );
    const rows = [...many, row(null)];
    const capped = capCampaigns(rows);
    expect(capped).toHaveLength(MAX_LISTING_CAMPAIGN_ROWS);
    expect(capped.some((r) => r.campaign === null)).toBe(true);
    expect(capped[0]!.campaign).toBe("c0");
  });

  it("sin fila sin campania, solo recorta", () => {
    const many = Array.from({ length: MAX_LISTING_CAMPAIGN_ROWS + 1 }, (_, i) =>
      row(`c${String(i)}`),
    );
    expect(capCampaigns(many)).toHaveLength(MAX_LISTING_CAMPAIGN_ROWS);
  });
});
