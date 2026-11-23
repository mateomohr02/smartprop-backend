import { POST_TABLE_COLUMNS } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import { POST_SQL_COLUMNS, buildPostFilter, buildPostSearch } from "./post.repository.js";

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
});

describe("D40 · diccionario SQL de la tabla del blog", () => {
  it("cubre exactamente las columnas de la lista blanca de shared", () => {
    expect(Object.keys(POST_SQL_COLUMNS).sort()).toEqual(Object.keys(POST_TABLE_COLUMNS).sort());
  });

  it("un filtro de idioma es un EXISTS sobre las traducciones del MISMO tenant", () => {
    const sql = buildPostSearch(TENANT, {
      sorts: [{ field: "updatedAt", dir: "desc" }],
      filters: { locale: { op: "in", values: ["es", "pt"] } },
      timeZone: "UTC",
      limit: 10,
      offset: 0,
    });
    expect(sql.countSql).toContain(`tl."locale" = ANY($2::text[])`);
    expect(sql.countSql).toContain(`tl."tenantId" = p."tenantId"`);
    expect(sql.countBind).toEqual([TENANT, ["es", "pt"]]);
    // La pagina y el conteo comparten los mismos parametros (ninguno sin usar).
    expect(sql.rowsBind).toEqual(sql.countBind);
  });
});
