import { ExportDtoSchema, MAX_EXPORT_DOWNLOADS } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import type { DataExportModel } from "../../db/models/data-export.model.js";
import { toExportDto } from "./export.service.js";

const row = (patch: Record<string, unknown>): DataExportModel =>
  ({
    id: "5a5a0000-0000-4000-8000-000000000001",
    status: "ready",
    datasets: ["leads"],
    format: "csv",
    requestedByRole: "superadmin",
    requestedAt: new Date("2026-11-11T12:00:00Z"),
    readyAt: new Date("2026-11-11T12:01:00Z"),
    expiresAt: new Date("2026-11-18T12:01:00Z"),
    downloadCount: 0,
    ...patch,
  }) as unknown as DataExportModel;

describe("toExportDto (M9, D25)", () => {
  it("un pedido listo informa las descargas que quedan y el tope", () => {
    for (const count of [0, 1, 2, 3]) {
      const dto = toExportDto(row({ downloadCount: count }));
      expect(ExportDtoSchema.parse(dto)).toMatchObject({
        downloadsRemaining: MAX_EXPORT_DOWNLOADS - count,
        downloadLimit: MAX_EXPORT_DOWNLOADS,
      });
    }
  });

  it("fuera de `ready` no quedan descargas, y nunca sale una URL ni la clave del archivo", () => {
    for (const status of ["requested", "processing", "failed", "expired"]) {
      const dto = toExportDto(row({ status, readyAt: null, expiresAt: null }));
      expect(dto.downloadsRemaining).toBe(0);
      expect(dto.downloadLimit).toBe(MAX_EXPORT_DOWNLOADS);
      expect(JSON.stringify(dto)).not.toMatch(/https?:|storageKey/);
    }
  });
});
