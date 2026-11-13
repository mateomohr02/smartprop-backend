import {
  CatalogReviewItemDtoSchema,
  CatalogReviewListQuerySchema,
  NeighborhoodAdminDtoSchema,
} from "@smartprop/shared";
import { describe, expect, it, vi } from "vitest";
import {
  assertIdentifier,
  type AdminNeighborhoodRow,
  type ReviewRow,
} from "../../db/repositories/catalog-admin.repository.js";
import { toNeighborhoodAdminDto, toReviewItemDto, toSimilarDto } from "./catalog-admin.mapper.js";
import {
  CatalogReferenceError,
  FORBIDDEN_TABLES,
  createCatalogReferenceRegistry,
  createDefaultCatalogReferenceRegistry,
} from "./catalog-references.js";

const ID = "5a5a0000-0000-4000-8000-000000000001";
const TENANT = "7e7e0000-0000-4000-8000-0000000000aa";
const LOCALITY = "5a5a0000-0000-4000-8000-000000000004";

const row: AdminNeighborhoodRow = {
  id: ID,
  name: "Barrio Uno",
  slug: "barrio-uno",
  localityId: LOCALITY,
  localityName: "Oro Verde",
  aliasOfId: null,
  reviewStatus: "pending_review",
  createdByTenantId: TENANT,
};

describe("mapper del backoffice de catalogo", () => {
  it("toNeighborhoodAdminDto es una lista blanca: no expone createdByTenantId y cumple el contrato", () => {
    const dto = toNeighborhoodAdminDto(row);
    expect(NeighborhoodAdminDtoSchema.parse(dto)).toEqual(dto);
    expect(JSON.stringify(dto)).not.toContain(TENANT);
    expect(Object.keys(dto).sort()).toEqual(
      ["aliasOfId", "id", "locality", "name", "reviewStatus", "slug"].sort(),
    );
  });

  it("toReviewItemDto: del creador solo sale el slug; los parecidos solo llevan los campos publicos", () => {
    const review: ReviewRow = {
      ...row,
      createdAt: new Date("2026-11-12T10:00:00.000Z"),
      tenantSlug: "inmo-a",
      localityPath: ["Oro Verde", "Paraná", "Entre Ríos", "Argentina"],
    };
    const dto = toReviewItemDto(review, [
      {
        id: "5a5a0000-0000-4000-8000-000000000002",
        name: "Barrio Uno Bis",
        path: ["Barrio Uno Bis", "Oro Verde", "Paraná", "Entre Ríos", "Argentina"],
        reviewStatus: "pending_review",
        matchedAlias: null,
        score: 0.73456,
      },
    ]);
    expect(CatalogReviewItemDtoSchema.parse(dto)).toEqual(dto);
    expect(dto.createdByTenant).toEqual({ slug: "inmo-a" });
    expect(dto.createdAt).toBe("2026-11-12T10:00:00.000Z");
    expect(dto.similar[0]).toEqual({
      id: "5a5a0000-0000-4000-8000-000000000002",
      kind: "neighborhood",
      name: "Barrio Uno Bis",
      path: ["Barrio Uno Bis", "Oro Verde", "Paraná", "Entre Ríos", "Argentina"],
      reviewStatus: "pending_review",
      similarity: 0.7346,
    });
    expect(JSON.stringify(dto)).not.toContain(TENANT);
  });

  it("toSimilarDto agrega matchedAlias solo si coincidio por un alias y acota la similitud a 0-1", () => {
    const base = {
      id: ID,
      name: "Destino",
      path: ["Destino"],
      reviewStatus: "approved" as const,
    };
    expect(toSimilarDto({ ...base, matchedAlias: "Viejo", score: 1.2 })).toMatchObject({
      matchedAlias: "Viejo",
      similarity: 1,
    });
    expect("matchedAlias" in toSimilarDto({ ...base, matchedAlias: null, score: -1 })).toBe(false);
  });
});

describe("CatalogReviewListQuerySchema (contrato de la bandeja)", () => {
  it("por defecto: pendientes, pagina 1, 20 por pagina", () => {
    expect(CatalogReviewListQuerySchema.parse({})).toEqual({
      status: "pending_review",
      page: 1,
      pageSize: 20,
    });
  });
});

const OK_TABLE = { exists: true, forceRowSecurity: false, columnIsUuid: true };

describe("CatalogReferenceRegistry", () => {
  it("arranca vacio y reasignar no toca nada", async () => {
    const registry = createCatalogReferenceRegistry();
    const repository = { reassignReference: vi.fn(), inspectReferenceTable: vi.fn() };
    expect(registry.list()).toEqual([]);
    expect(await registry.reassign(repository, ID, TENANT)).toEqual({});
    expect(repository.reassignReference).not.toHaveBeenCalled();
  });

  it("las referencias de TENANT (Property) no las toca la fusion: las reasigna el worker", async () => {
    const registry = createDefaultCatalogReferenceRegistry();
    registry.register({ table: "Global", column: "neighborhoodId" });
    expect(registry.tenantReferences().map((r) => r.table)).toEqual(["Property"]);
    const repository = {
      reassignReference: vi.fn(() => Promise.resolve(2)),
      inspectReferenceTable: vi.fn(() => Promise.resolve(OK_TABLE)),
    };
    expect(await registry.reassign(repository, ID, TENANT)).toEqual({ Global: 2 });
    expect(repository.inspectReferenceTable).toHaveBeenCalledTimes(1);
    expect(repository.reassignReference).toHaveBeenCalledTimes(1);
  });

  it("reasigna cada referencia registrada, en orden, y devuelve las filas movidas por tabla", async () => {
    const registry = createCatalogReferenceRegistry();
    registry.register({ table: "Property", column: "neighborhoodId" });
    registry.register({
      table: "MetricSummary",
      column: "neighborhoodId",
      description: "resumenes",
    });
    const counts: Record<string, number> = { Property: 3, MetricSummary: 0 };
    const repository = {
      reassignReference: vi.fn((ref: { table: string }) => Promise.resolve(counts[ref.table]!)),
      inspectReferenceTable: vi.fn(() => Promise.resolve(OK_TABLE)),
    };
    expect(await registry.reassign(repository, ID, LOCALITY)).toEqual({
      Property: 3,
      MetricSummary: 0,
    });
    expect(repository.reassignReference.mock.calls.map((call) => call.slice(1))).toEqual([
      [ID, LOCALITY],
      [ID, LOCALITY],
    ]);
    expect(registry.list().map((ref) => ref.table)).toEqual(["Property", "MetricSummary"]);
  });

  it("una referencia que falla corta la fusion (propaga el error, para que la transaccion haga rollback)", async () => {
    const registry = createCatalogReferenceRegistry();
    registry.register({ table: "Property", column: "neighborhoodId" });
    const repository = {
      reassignReference: vi.fn(() => Promise.reject(new Error("boom"))),
      inspectReferenceTable: vi.fn(() => Promise.resolve(OK_TABLE)),
    };
    await expect(registry.reassign(repository, ID, LOCALITY)).rejects.toThrow("boom");
  });

  it("rechaza tablas de sistema, auditoria, autenticacion y catalogos (sin importar mayusculas)", () => {
    const registry = createCatalogReferenceRegistry();
    for (const table of FORBIDDEN_TABLES) {
      expect(() => registry.register({ table, column: "neighborhoodId" }), table).toThrow(
        CatalogReferenceError,
      );
    }
    for (const table of ["Neighborhood", "AuditLog", "OutboxJob", "RefreshToken"]) {
      expect(FORBIDDEN_TABLES).toContain(table);
      expect(() => registry.register({ table: table.toLowerCase(), column: "x" })).toThrow(
        CatalogReferenceError,
      );
    }
  });

  it("reasignar rechaza (sin tocar nada) una tabla con RLS forzado, una que no existe o con columna que no es uuid", async () => {
    for (const info of [
      { exists: true, forceRowSecurity: true, columnIsUuid: true },
      { exists: false, forceRowSecurity: false, columnIsUuid: false },
      { exists: true, forceRowSecurity: false, columnIsUuid: false },
    ]) {
      const registry = createCatalogReferenceRegistry();
      registry.register({ table: "Property", column: "neighborhoodId" });
      const repository = {
        reassignReference: vi.fn(() => Promise.resolve(1)),
        inspectReferenceTable: vi.fn(() => Promise.resolve(info)),
      };
      await expect(registry.reassign(repository, ID, LOCALITY)).rejects.toBeInstanceOf(
        CatalogReferenceError,
      );
      expect(repository.reassignReference).not.toHaveBeenCalled();
    }
  });

  it("rechaza una tabla repetida y identificadores que no son nombres simples (nunca llegan a una consulta)", () => {
    const registry = createCatalogReferenceRegistry();
    registry.register({ table: "Property", column: "neighborhoodId" });
    expect(() => registry.register({ table: "Property", column: "otra" })).toThrow(/ya registro/);
    for (const bad of [
      'Prop"; DROP TABLE "User"; --',
      "con espacio",
      "1abc",
      "",
      "a-b",
      "x".repeat(64),
    ]) {
      expect(() => registry.register({ table: bad, column: "neighborhoodId" })).toThrow();
      expect(() => registry.register({ table: "Ok", column: bad })).toThrow();
    }
    expect(() => assertIdentifier("Property", "tabla")).not.toThrow();
  });
});
