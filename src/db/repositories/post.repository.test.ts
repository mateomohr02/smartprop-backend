import { describe, expect, it } from "vitest";
import { POST_SORT_COLUMNS, buildPostFilter } from "./post.repository.js";

const TENANT = "3f2b8c1e-5d4a-4b6e-9a7c-1d2e3f4a5b6c";

describe("buildPostFilter (WHERE del listado del panel, sin base)", () => {
  it("siempre filtra por el tenant del contexto en $1, aunque no haya otros filtros", () => {
    const { where, bind } = buildPostFilter(TENANT, {});
    expect(where).toBe(`p."tenantId" = $1::uuid`);
    expect(bind).toEqual([TENANT]);
  });

  it("estado, idioma y texto viajan como parametros (nunca interpolados)", () => {
    const hostile = `'; DROP TABLE "Post"; --`;
    const { where, bind } = buildPostFilter(TENANT, {
      status: "published",
      locale: "pt",
      q: hostile,
    });
    expect(bind).toEqual([TENANT, "published", "pt", hostile]);
    expect(where).toContain(`p."status" = $2::text`);
    expect(where).toContain(`t."locale" = $3::text`);
    expect(where).toContain(`catalog_norm($4::text)`);
    expect(where).not.toContain("DROP TABLE");
    // La busqueda y el idioma miran solo traducciones de LA MISMA nota y tenant.
    expect(where).toContain(`t."postId" = p."id" AND t."tenantId" = p."tenantId"`);
  });

  it("solo hay columnas de orden conocidas (no se compone SQL con el campo pedido)", () => {
    expect(Object.keys(POST_SORT_COLUMNS).sort()).toEqual([
      "createdAt",
      "publishedAt",
      "updatedAt",
    ]);
    for (const column of Object.values(POST_SORT_COLUMNS))
      expect(column).toMatch(/^p\."[A-Za-z]+"$/);
  });
});
