import { randomUUID } from "node:crypto";
import { afterAll, describe, expect, it } from "vitest";
import { MODEL_REGISTRY, type ModelRegistration } from "../../src/db/tenant-models.js";
import { listRoutes } from "../../src/shared/http/route-registry.js";
import { expectSqlState, inContext } from "../../test-utils/db-context.js";
import { startIsolationWorld } from "../../test-utils/isolation-world.js";
import { seedInquiry } from "./cases/commercial-cases.js";
import { readProductionSources } from "./engine/source-scan.js";

/**
 * CONTACTO COMERCIAL (M10-02), aislamiento de la tabla GLOBAL `CommercialInquiry`: sin tenant, con RLS por ROL (migracion 050;
 * excepcion registrada en `catalog.iso.test.ts`): un contexto de tenant lee 0 filas. Defensa en profundidad que se prueba aca:
 * RLS por rol, privilegios minimos del rol `app`, trigger por `app.role` (quien escribe que) y que NINGUN codigo de tenant la use.
 * Las rutas generadas (`routes.iso.test.ts`) y el cron (`jobs.iso.test.ts`) las cubren `commercial-cases.ts` y `job-cases.ts`.
 */
const world = await startIsolationWorld();

afterAll(async () => {
  await world.stop();
});

describe("CommercialInquiry · registro y privilegios", () => {
  it("esta registrada como tabla global sin tenantId y con RLS por rol (excepcion justificada) y sin permisos de DELETE ni TRUNCATE", async () => {
    const entry = (MODEL_REGISTRY as Record<string, ModelRegistration>).CommercialInquiry;
    expect(entry?.scope).toBe("global");
    // RLS por ROL (migracion 050): excepcion registrada en el catalogo como tabla global con RLS (`catalog.iso.test.ts`).
    expect(entry?.globalRls).toBe("commercial");
    const { rows: columns } = await world.migrator.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns WHERE table_name = 'CommercialInquiry'`,
    );
    expect(columns.map((c) => c.column_name)).not.toContain("tenantId");
    const { rows: rls } = await world.migrator.query<{ rls: boolean }>(
      `SELECT relrowsecurity AS rls FROM pg_class WHERE relname = 'CommercialInquiry' AND relkind = 'r'`,
    );
    expect(rls[0]?.rls).toBe(true);
    const has = async (privilege: string): Promise<boolean> =>
      (
        await world.migrator.query<{ ok: boolean }>(
          `SELECT has_table_privilege('app', '"CommercialInquiry"', $1) AS ok`,
          [privilege],
        )
      ).rows[0]!.ok;
    expect(await has("SELECT")).toBe(true);
    expect(await has("INSERT")).toBe(true);
    for (const privilege of ["DELETE", "TRUNCATE", "REFERENCES", "TRIGGER"]) {
      expect(await has(privilege), privilege).toBe(false);
    }
    // UPDATE solo de columnas: ni el id, ni la fecha de creacion, ni la version de consentimiento.
    const columnPrivilege = async (column: string): Promise<boolean> =>
      (
        await world.migrator.query<{ ok: boolean }>(
          `SELECT has_column_privilege('app', '"CommercialInquiry"', $1, 'UPDATE') AS ok`,
          [column],
        )
      ).rows[0]!.ok;
    for (const column of [
      "readAt",
      "archivedAt",
      "anonymizedAt",
      "name",
      "email",
      "phone",
      "message",
    ]) {
      expect(await columnPrivilege(column), column).toBe(true);
    }
    for (const column of ["id", "createdAt", "consentTextVersion"]) {
      expect(await columnPrivilege(column), column).toBe(false);
    }
    // `readonly` no la ve.
    const { rows: ro } = await world.migrator.query<{ ok: boolean }>(
      `SELECT has_table_privilege('readonly', '"CommercialInquiry"', 'SELECT') AS ok`,
    );
    expect(ro[0]!.ok).toBe(false);
  });

  it("RLS habilitado y FORCE con exactamente tres politicas por rol: SELECT y UPDATE de system y superadmin, INSERT solo de system", async () => {
    const { rows: flags } = await world.migrator.query<{ rls: boolean; force: boolean }>(
      `SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class WHERE relname = 'CommercialInquiry' AND relkind = 'r'`,
    );
    expect(flags[0]).toEqual({ rls: true, force: true });
    const { rows } = await world.migrator.query<{
      policyname: string;
      cmd: string;
      qual: string | null;
      with_check: string | null;
    }>(
      `SELECT policyname, cmd, qual, with_check FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'CommercialInquiry' ORDER BY policyname`,
    );
    expect(rows.map((p) => [p.policyname, p.cmd])).toEqual([
      ["commercial_insert", "INSERT"],
      ["commercial_select", "SELECT"],
      ["commercial_update", "UPDATE"],
    ]);
    const by = Object.fromEntries(rows.map((p) => [p.policyname, p]));
    expect(by.commercial_select!.qual).toMatch(/'system'.*'superadmin'|'superadmin'.*'system'/);
    expect(by.commercial_update!.qual).toMatch(/'system'.*'superadmin'|'superadmin'.*'system'/);
    expect(by.commercial_insert!.with_check).toContain("'system'");
    expect(by.commercial_insert!.with_check).not.toContain("superadmin");
    // Ninguna referencia a app.tenant_id: ningun tenant (ni con tenant fijado) abre esta tabla.
    for (const policy of rows) {
      expect(`${policy.qual ?? ""}${policy.with_check ?? ""}`).not.toContain("tenant_id");
    }
  });

  it("SEC-10/SEC-11 · con contexto de TENANT (o sin contexto) SELECT devuelve 0 filas aunque la tabla tenga datos; system y superadmin las ven", async () => {
    await seedInquiry(world);
    await seedInquiry(world);
    const count = (ctx: Parameters<typeof inContext>[1]) =>
      inContext(world.appClient, ctx, async (c) =>
        Number((await c.query(`SELECT count(*) AS n FROM "CommercialInquiry"`)).rows[0].n),
      );
    expect(await count(null)).toBe(0);
    expect(await count({ tenantId: world.seed.a.id })).toBe(0);
    expect(await count({ tenantId: world.seed.b.id })).toBe(0);
    expect(await count({ role: "system" })).toBeGreaterThanOrEqual(2);
    expect(await count({ role: "superadmin" })).toBeGreaterThanOrEqual(2);
    // Tampoco por id ni por la lectura de una columna.
    const id = await seedInquiry(world);
    await inContext(world.appClient, { tenantId: world.seed.a.id }, async (c) => {
      expect(
        (await c.query(`SELECT "email" FROM "CommercialInquiry" WHERE "id" = $1`, [id])).rowCount,
      ).toBe(0);
    });
  });

  it("SEC-13 · el trigger no es SECURITY DEFINER (corre con los derechos de quien escribe)", async () => {
    const { rows } = await world.migrator.query<{ prosecdef: boolean }>(
      `SELECT prosecdef FROM pg_proc WHERE proname = 'commercial_inquiry_guard'`,
    );
    expect(rows).toEqual([{ prosecdef: false }]);
  });
});

describe("CommercialInquiry · quien escribe que (trigger por app.role)", () => {
  const insert = (
    client: Parameters<typeof inContext>[2] extends (c: infer C) => unknown ? C : never,
  ) =>
    client.query(
      `INSERT INTO "CommercialInquiry" ("id","name","email","message","consentTextVersion") VALUES ($1,'N','n@example.com','Un mensaje de prueba',1)`,
      [randomUUID()],
    );

  it("un contexto de TENANT (con o sin app.tenant_id) no puede insertar ni modificar nada; el superadmin tampoco inserta", async () => {
    const id = await seedInquiry(world);
    for (const ctx of [null, { tenantId: world.seed.a.id }, { role: "superadmin" as const }]) {
      await inContext(world.appClient, ctx, async (c) => {
        await expectSqlState(insert(c), "42501");
      });
    }
    // Con RLS un tenant no ve la fila: su UPDATE afecta 0 filas (nada cambia).
    for (const ctx of [null, { tenantId: world.seed.a.id }]) {
      await inContext(world.appClient, ctx, async (c) => {
        const res = await c.query(
          `UPDATE "CommercialInquiry" SET "readAt" = now() WHERE "id" = $1`,
          [id],
        );
        expect(res.rowCount).toBe(0);
      });
    }
    const { rows } = await world.migrator.query(
      `SELECT "readAt" FROM "CommercialInquiry" WHERE "id" = $1`,
      [id],
    );
    expect(rows[0].readAt).toBeNull();
  });

  it("system inserta (solo consultas sin leer) y SOLO anonimiza, una vez; no cambia readAt ni archivedAt", async () => {
    const id = await seedInquiry(world);
    await inContext(world.appClient, { role: "system" }, async (c) => {
      expect((await insert(c)).rowCount).toBe(1);
      await c.query("SAVEPOINT s1");
      await expectSqlState(
        c.query(`UPDATE "CommercialInquiry" SET "readAt" = now() WHERE "id" = $1`, [id]),
        "42501",
      );
      await c.query("ROLLBACK TO s1");
      await expectSqlState(
        c.query(`UPDATE "CommercialInquiry" SET "name" = 'Otro' WHERE "id" = $1`, [id]),
        "42501",
      );
      await c.query("ROLLBACK TO s1");
      const done = await c.query(
        `UPDATE "CommercialInquiry" SET "name" = NULL, "email" = NULL, "phone" = NULL, "message" = NULL, "anonymizedAt" = now() WHERE "id" = $1`,
        [id],
      );
      expect(done.rowCount).toBe(1);
      await c.query("SAVEPOINT s2");
      await expectSqlState(
        c.query(`UPDATE "CommercialInquiry" SET "anonymizedAt" = now() WHERE "id" = $1`, [id]),
        "42501",
      );
    });
  });

  it("el superadmin SOLO cambia readAt y archivedAt: nunca nombre, email, telefono, mensaje ni anonymizedAt", async () => {
    const id = await seedInquiry(world);
    await inContext(world.appClient, { role: "superadmin" }, async (c) => {
      expect(
        (await c.query(`UPDATE "CommercialInquiry" SET "readAt" = now() WHERE "id" = $1`, [id]))
          .rowCount,
      ).toBe(1);
      await c.query("SAVEPOINT s1");
      for (const set of [
        `"name" = 'Otro'`,
        `"email" = 'otro@example.com'`,
        `"message" = 'Otro'`,
        `"anonymizedAt" = now()`,
      ]) {
        await expectSqlState(
          c.query(`UPDATE "CommercialInquiry" SET ${set} WHERE "id" = $1`, [id]),
          "42501",
        );
        await c.query("ROLLBACK TO s1");
      }
      // Ni el id, ni la fecha de creacion (privilegio de columna).
      await expectSqlState(
        c.query(`UPDATE "CommercialInquiry" SET "createdAt" = now() WHERE "id" = $1`, [id]),
        "42501",
      );
    });
  });

  it("nadie puede borrar (sin DELETE) ni dejar una consulta anonimizada con datos personales (CHECK)", async () => {
    const id = await seedInquiry(world);
    await inContext(world.appClient, { role: "superadmin" }, (c) =>
      expectSqlState(c.query(`DELETE FROM "CommercialInquiry" WHERE "id" = $1`, [id]), "42501"),
    );
    await world.migrator.query("BEGIN");
    try {
      await world.migrator.query(`SELECT set_config('app.role', 'system', true)`);
      await expect(
        world.migrator.query(
          `UPDATE "CommercialInquiry" SET "anonymizedAt" = now() WHERE "id" = $1`,
          [id],
        ),
      ).rejects.toMatchObject({ code: "23514" });
    } finally {
      await world.migrator.query("ROLLBACK");
    }
  });
});

describe("CommercialInquiry · ningun endpoint ni codigo de tenant la lee", () => {
  /** Archivos de produccion que SI pueden nombrar la tabla o su modelo. Cualquier otro (modulos de tenant, rutas, jobs de tenant) falla. */
  const ALLOWED = [
    "modules/commercial/",
    "db/repositories/commercial-inquiry.repository.ts",
    "db/models/commercial-inquiry.model.ts",
    "db/models/index.ts",
    "db/tenant-models.ts",
    "db/migrations/040-commercial-inquiry.ts",
    "db/migrations/041-commercial-inquiry-indexes.ts",
    "db/migrations/050-commercial-inquiry-rls.ts",
    "worker/jobs/anonymize-commercial-inquiries.ts",
    "worker/handlers/admin-alert.handler.ts",
    "worker/handlers/email-content.ts",
  ];
  const SOURCES = readProductionSources();

  it("solo el modulo `commercial`, su repositorio, el modelo, el job de retencion y el handler del aviso nombran la tabla", () => {
    const users = SOURCES.filter((source) =>
      /CommercialInquiry(?!ies)|CommercialInquiry"/.test(source.text),
    )
      .map((source) => source.file)
      .filter((file) => !ALLOWED.some((allowed) => file.includes(allowed)));
    expect(
      users,
      "Estos archivos nombran CommercialInquiry y no estan en la lista permitida (la tabla es global: ninguna ruta de tenant puede leerla)",
    ).toEqual([]);
  });

  it("los modulos de tenant (todo `modules/` salvo `commercial`) no importan el repositorio ni el modelo de consultas comerciales", () => {
    const offenders = SOURCES.filter(
      (source) =>
        source.file.startsWith("modules/") &&
        !source.file.startsWith("modules/commercial/") &&
        /commercial-inquiry\.(repository|model)|CommercialInquiryModel/.test(source.text),
    ).map((source) => source.file);
    expect(offenders).toEqual([]);
  });

  it("las unicas rutas de consultas comerciales son la publica (superficie `commercial`) y las cinco del superadmin (`admin`)", () => {
    const routes = listRoutes(world.buildApp().registry).filter((route) =>
      route.path.includes("commercial-inquiries"),
    );
    expect(
      routes
        .map((route) => `${route.method.toUpperCase()} ${route.path} [${route.surface}]`)
        .sort(),
    ).toEqual(
      [
        "GET /api/v1/admin/commercial-inquiries [admin]",
        "GET /api/v1/admin/commercial-inquiries/:id [admin]",
        "POST /api/v1/admin/commercial-inquiries/:id/archive [admin]",
        "POST /api/v1/admin/commercial-inquiries/:id/read [admin]",
        "POST /api/v1/admin/commercial-inquiries/:id/unarchive [admin]",
        "POST /api/v1/public/commercial-inquiries [commercial]",
      ].sort(),
    );
    // Ninguna ruta de panel o de sitio de tenant menciona las consultas comerciales.
    for (const route of listRoutes(world.buildApp().registry)) {
      if (route.surface === "panel" || route.surface === "public") {
        expect(route.path, route.path).not.toContain("commercial");
      }
    }
  });
});
