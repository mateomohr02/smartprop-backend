import {
  LEAD_TABLE_COLUMNS,
  LISTING_TABLE_COLUMNS,
  PAYMENT_TABLE_COLUMNS,
  UNMET_DEMAND_TABLE_COLUMNS,
  listingTable,
  type TableColumns,
} from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import { LEAD_SQL_COLUMNS, buildLeadSearch } from "./repositories/lead.repository.js";
import { UNMET_SQL_COLUMNS } from "./repositories/metric-query.repository.js";
import { PAYMENT_SQL_COLUMNS, buildPaymentList } from "./repositories/payment-list.repository.js";
import { createBinder, createTableSql, lazy, type SqlDictionary } from "./table-query.sql.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const OTHER_TENANT = "22222222-2222-4222-8222-222222222222";
const EVIL = `x"; DROP TABLE "Lead"; --`;

const COLUMNS = {
  name: { type: "text" },
  state: { type: "enum", values: ["a", "b"] },
  owner: { type: "id" },
  amount: { type: "number", min: 0, max: 1_000_000 },
  at: { type: "date" },
  flag: { type: "boolean" },
  total: { type: "number", min: 0, max: 1_000_000 },
} as const satisfies TableColumns;

const DICTIONARY: SqlDictionary = {
  name: { expr: `t."name"`, sortExpr: `catalog_norm(t."name")` },
  state: { expr: `t."state"` },
  owner: { expr: `t."ownerId"` },
  amount: { expr: `t."amount"` },
  at: { expr: `t."at"` },
  flag: { expr: `t."flag"` },
  total: {
    expr: `COALESCE(agg."n", 0)`,
    join: { key: "agg", sql: (param) => `LEFT JOIN agg ON agg."k" = ${param("k", "text")}` },
  },
};

function builder(timeZone = "America/Argentina/Cordoba") {
  const { bind, param } = createBinder([TENANT]);
  return {
    bind,
    table: createTableSql({ columns: COLUMNS, dictionary: DICTIONARY, param, bind, timeZone }),
  };
}

describe("D40 · armado SQL de filtros y orden (createTableSql)", () => {
  it("cada operador usa su cast y el valor viaja como parametro, nunca en el SQL", () => {
    const { bind, table } = builder();
    const conditions = table.filters({
      state: { op: "in", values: ["a", "b"] },
      owner: { op: "in", values: [OTHER_TENANT] },
      amount: { op: "between", min: 5, max: 10 },
      flag: { op: "eq", value: true },
    });
    expect(conditions).toEqual([
      `t."state" = ANY($2::text[])`,
      `t."ownerId" = ANY($3::uuid[])`,
      `t."amount" >= $4::bigint`,
      `t."amount" <= $5::bigint`,
      `t."flag" = $6::boolean`,
    ]);
    expect(bind).toEqual([TENANT, ["a", "b"], [OTHER_TENANT], 5, 10, true]);
  });

  it("un rango abierto agrega solo el extremo dado", () => {
    const { bind, table } = builder();
    expect(table.filters({ amount: { op: "between", min: 7 } })).toEqual([
      `t."amount" >= $2::bigint`,
    ]);
    expect(table.filters({ amount: { op: "between", max: 9 } })).toEqual([
      `t."amount" <= $3::bigint`,
    ]);
    expect(bind).toEqual([TENANT, 7, 9]);
  });

  it("contains: escapa \\ % _ ANTES de armar el patron, compara sin acentos y declara ESCAPE", () => {
    const { bind, table } = builder();
    const [sql] = table.filters({
      name: { op: "contains", value: `50%_off\\"; DROP TABLE x; --` },
    });
    expect(sql).toBe(
      `catalog_norm(t."name") ILIKE '%' || catalog_norm($2::text) || '%' ESCAPE '\\'`,
    );
    expect(bind[1]).toBe(`50\\%\\_off\\\\"; DROP TABLE x; --`);
    expect(sql).not.toContain("DROP");
  });

  it("las fechas cortan el dia en la zona del tenant (parametro, una sola vez), ambos dias inclusive", () => {
    const { bind, table } = builder("America/Sao_Paulo");
    const conditions = table.filters({
      at: { op: "between", min: "2026-01-01", max: "2026-01-31" },
    });
    expect(conditions).toEqual([
      `t."at" >= ($2::date)::timestamp AT TIME ZONE $3::text`,
      `t."at" < (($4::date) + 1)::timestamp AT TIME ZONE $3::text`,
    ]);
    expect(bind).toEqual([TENANT, "2026-01-01", "America/Sao_Paulo", "2026-01-31"]);
  });

  it("una columna fuera del diccionario NO se interpola: es un error de programacion (filtro y orden)", () => {
    const { table } = builder();
    for (const field of [EVIL, "password", "__proto__", "constructor", "toString", ""]) {
      expect(() => table.filters({ [field]: { op: "contains", value: "a" } }), field).toThrow(
        /sin diccionario SQL|fuera de la lista blanca/,
      );
      expect(() => table.order([{ field, dir: "asc" }], `t."id"`), field).toThrow(
        /sin diccionario SQL/,
      );
    }
  });

  it("la direccion se MAPEA (nunca se copia): un valor raro termina en DESC, no en SQL", () => {
    const { table } = builder();
    const order = table.order(
      [
        { field: "name", dir: "asc" },
        { field: "amount", dir: `asc; DROP TABLE x` as never },
      ],
      `t."id"`,
    );
    expect(order).toBe(`catalog_norm(t."name") ASC NULLS LAST, t."amount" DESC NULLS LAST, t."id"`);
    expect(order).not.toContain("DROP");
  });

  it("el desempate fijo siempre cierra el orden y el orden adicional va antes", () => {
    const { table } = builder();
    expect(table.order([], `t."id"`)).toBe(`t."id"`);
    expect(table.order([{ field: "amount", dir: "asc" }], `t."id"`, `t."at" DESC`)).toBe(
      `t."amount" ASC NULLS LAST, t."at" DESC, t."id"`,
    );
  });

  it("las uniones de un agregado se agregan una vez y solo si la columna se usa", () => {
    const unused = builder();
    unused.table.filters({ amount: { op: "between", min: 1 } });
    unused.table.order([{ field: "amount", dir: "asc" }], `t."id"`);
    expect(unused.table.joins()).toEqual([]);

    const used = builder();
    used.table.filters({ total: { op: "between", min: 1 } });
    const afterFilters = used.table.joins();
    used.table.order([{ field: "total", dir: "desc" }], `t."id"`);
    // Usada por el filtro Y por el orden: una sola union, con sus parametros registrados una sola vez.
    expect(used.table.joins()).toEqual(afterFilters);
    expect(afterFilters).toHaveLength(1);
    expect(used.bind).toEqual([TENANT, "k", 1]);
  });

  it("si el agregado solo se usa para ordenar, la fase de filtros no lo lleva (el conteo no paga la union)", () => {
    const { table, bind } = builder();
    table.filters({ amount: { op: "between", min: 1 } });
    expect(table.joins()).toEqual([]);
    const boundary = bind.length;
    table.order([{ field: "total", dir: "desc" }], `t."id"`);
    expect(table.joins()).toHaveLength(1);
    expect(bind.length).toBeGreaterThan(boundary);
  });

  it("lazy: la expresion registra sus parametros solo al usarse y una sola vez", () => {
    let calls = 0;
    const expr = lazy(() => {
      calls += 1;
      return "x";
    });
    expect(calls).toBe(0);
    expect(expr()).toBe("x");
    expect(expr()).toBe("x");
    expect(calls).toBe(1);
  });
});

describe("D40 · cada diccionario SQL cubre exactamente su lista blanca de shared", () => {
  it.each([
    ["leads", LEAD_SQL_COLUMNS, LEAD_TABLE_COLUMNS],
    ["pagos", PAYMENT_SQL_COLUMNS, PAYMENT_TABLE_COLUMNS],
    ["demanda insatisfecha", UNMET_SQL_COLUMNS, UNMET_DEMAND_TABLE_COLUMNS],
  ])("%s", (_name, dictionary, columns) => {
    expect(Object.keys(dictionary).sort()).toEqual(Object.keys(columns).sort());
  });

  it("las expresiones son SQL fijo: ninguna contiene un parametro ni un nombre del cliente", () => {
    for (const dictionary of [LEAD_SQL_COLUMNS, PAYMENT_SQL_COLUMNS, UNMET_SQL_COLUMNS]) {
      for (const column of Object.values(dictionary)) expect(column.expr).not.toMatch(/\$\d/);
    }
  });
});

describe("D40 · consultas de leads y pagos (sin base)", () => {
  const leadPlan = (overrides: Record<string, unknown> = {}) => ({
    timeZone: "America/Argentina/Cordoba",
    sorts: [{ field: "createdAt" as const, dir: "desc" as const }],
    filters: {},
    limit: 20,
    offset: 0,
    ...overrides,
  });

  it("leads: el tenant del contexto va en $1 y los filtros por columna se suman con AND a los anteriores", () => {
    const built = buildLeadSearch(
      TENANT,
      leadPlan({
        status: "new",
        filters: {
          assignedUser: { op: "in", values: [OTHER_TENANT] },
          campaign: { op: "contains", value: "50%" },
          createdAt: { op: "between", min: "2026-11-01" },
        },
      }),
    );
    expect(built.countSql).toContain(`l."tenantId" = $1::uuid AND l."status" = $2::text AND`);
    expect(built.countSql).toContain(`l."assignedUserId" = ANY(`);
    expect(built.countSql).toContain(`catalog_norm(l."campaign") ILIKE`);
    expect(built.countBind[0]).toBe(TENANT);
    // El id ajeno es un parametro mas: filtra DENTRO del tenant (no existe fuera), no abre otra consulta.
    expect(built.countBind).toContainEqual([OTHER_TENANT]);
    expect(built.rowsBind).toEqual(built.countBind);
    expect(built.rowsSql).toContain(`ORDER BY l."createdAt" DESC NULLS LAST, l."id"`);
  });

  it("leads: sin columnas personales del contacto en el orden ni en los filtros", () => {
    for (const personal of ["name", "email", "phone", "emailNorm", "phoneE164", "contactName"]) {
      expect(Object.keys(LEAD_SQL_COLUMNS)).not.toContain(personal);
    }
    expect(() =>
      buildLeadSearch(TENANT, leadPlan({ sorts: [{ field: "contactName", dir: "asc" }] })),
    ).toThrow(/sin diccionario SQL/);
  });

  it("pagos: filtros y orden como parametros y el tenant siempre en $1", () => {
    const built = buildPaymentList(TENANT, {
      sorts: [{ field: "paidAt", dir: "desc" }],
      filters: {
        status: { op: "in", values: ["approved"] },
        reference: { op: "contains", value: "mp_1" },
      },
      timeZone: "America/Argentina/Cordoba",
      limit: 10,
      offset: 20,
    });
    expect(built.countSql).toContain(`p."tenantId" = $1::uuid AND p."status" = ANY($2::text[])`);
    expect(built.countBind).toEqual([TENANT, ["approved"], "mp\\_1"]);
    expect(built.rowsSql).toContain(`ORDER BY p."paidAt" DESC NULLS LAST, p."id"`);
    expect(built.rowsSql).toContain("LIMIT 10 OFFSET 20");
  });

  it("el estado por defecto de la tabla de publicaciones es el de la lista blanca (updatedAt desc)", () => {
    expect(listingTable.defaultSort).toEqual({ field: "updatedAt", dir: "desc" });
    expect(Object.keys(LISTING_TABLE_COLUMNS)).toContain("visits30d");
  });
});
