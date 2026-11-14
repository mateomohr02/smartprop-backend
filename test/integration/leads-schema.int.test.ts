import {
  LEAD_ACTIVITY_TYPES,
  LEAD_LOST_REASONS,
  LEAD_SOURCES,
  LEAD_STATUSES,
  TRAFFIC_CHANNELS,
  TRAFFIC_PLATFORMS,
  VISIT_STATUSES,
} from "@smartprop/shared";
import type { Client } from "pg";
import type { Sequelize } from "sequelize";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  ConsentModel,
  ContactModel,
  LeadActivityModel,
  LeadModel,
  VisitModel,
  initModels,
} from "../../src/db/models/index.js";
import { createMigrator } from "../../src/db/migrator.js";
import { TenantGuardError } from "../../src/db/tenant-guard.js";
import { withTenantContext } from "../../src/shared/tenancy/index.js";
import { expectSqlState, inContext } from "../../test-utils/db-context.js";
import { connectSequelize, migrationsFrom, revertedDownTo } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";

/**
 * Migraciones 018 y 019 · CRM (M5-02): `Contact`, `Consent`, `Lead`, `LeadActivity` y `Visit`. CHECKs desde los enums
 * de `@smartprop/shared`, unicos de deduplicacion, un lead abierto por contacto y publicacion, FK compuestas,
 * privilegios minimos (sin DELETE; actividad y consentimiento append-only), RLS con FORCE y guard del ORM.
 */
describe("migraciones 018 y 019 · CRM (Postgres real)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let app: Client;
  let sequelize: Sequelize;
  let appSequelize: Sequelize;
  let tenantA: string;
  let tenantB: string;
  let userB: string;
  let listingA: string;
  let listingB: string;
  let counter = 0;

  const id = async (sql: string, params: unknown[]): Promise<string> =>
    (await migrator.query<{ id: string }>(sql, params)).rows[0]!.id;
  const scalar = async <T>(sql: string, params: unknown[] = []): Promise<T> =>
    (await migrator.query<{ v: T }>(sql, params)).rows[0]!.v;

  async function violates(
    sql: string,
    params: unknown[],
    code: string,
    constraint?: string,
  ): Promise<void> {
    let error: { code?: string; constraint?: string; message?: string } | null = null;
    try {
      await migrator.query(sql, params);
    } catch (caught) {
      error = caught as { code?: string; constraint?: string; message?: string };
    }
    expect(error, `se esperaba el error ${code} ${constraint ?? ""}`).not.toBeNull();
    expect(error?.code, error?.message).toBe(code);
    if (constraint) expect(error?.constraint, error?.message).toBe(constraint);
  }

  const newTenant = (slug: string): Promise<string> =>
    id(
      `INSERT INTO "Tenant" ("slug","timezone") VALUES ($1,'America/Argentina/Cordoba') RETURNING "id"`,
      [slug],
    );
  const newUser = (tenantId: string, email: string): Promise<string> =>
    id(
      `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash")
       VALUES ($1,'agent',$2,$2,'Agente','hash-de-prueba') RETURNING "id"`,
      [tenantId, email],
    );
  async function newListing(tenantId: string): Promise<string> {
    const type = await id(
      `INSERT INTO "PropertyType" ("slug","name") VALUES ($1,'Casa') RETURNING "id"`,
      [`casa-${String(++counter)}`],
    );
    const property = await id(
      `INSERT INTO "Property" ("tenantId","propertyTypeId","address") VALUES ($1,$2,'Calle falsa 123') RETURNING "id"`,
      [tenantId, type],
    );
    return id(
      `INSERT INTO "Listing" ("tenantId","propertyId","operation","priceCurrency") VALUES ($1,$2,'sale','USD') RETURNING "id"`,
      [tenantId, property],
    );
  }
  const newContact = (tenantId: string, email: string | null, phone: string | null = null) =>
    id(
      `INSERT INTO "Contact" ("tenantId","name","emailNorm","phoneE164") VALUES ($1,'Juana Pérez',$2,$3) RETURNING "id"`,
      [tenantId, email, phone],
    );
  const newLead = (tenantId: string, contactId: string, extra = "") =>
    id(
      `INSERT INTO "Lead" ("tenantId","contactId","source" ${extra ? "," + extra.split("=")[0] : ""}) VALUES ($1,$2,'form' ${extra ? "," + extra.split("=")[1] : ""}) RETURNING "id"`,
      [tenantId, contactId],
    );

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    app = await pg.connect("app");
    sequelize = connectSequelize(pg.migratorUri);
    appSequelize = connectSequelize(pg.appUri);
    initModels(appSequelize);
    tenantA = await newTenant("crm-a");
    tenantB = await newTenant("crm-b");
    await newUser(tenantA, "agente-a@example.com");
    userB = await newUser(tenantB, "agente-b@example.com");
    listingA = await newListing(tenantA);
    listingB = await newListing(tenantB);
  });

  afterAll(async () => {
    await app?.end();
    await migrator?.end();
    await appSequelize?.close();
    await sequelize?.close();
    await pg?.stop();
  });

  const TABLES = ["Consent", "Contact", "Lead", "LeadActivity", "Visit"];

  describe("migracion: sube y baja", () => {
    it("deja las 5 tablas con RLS habilitado y FORZADO, tenantId NOT NULL con FK a Tenant e indice compuesto por tenantId", async () => {
      const { rows } = await migrator.query<{ relname: string; rls: boolean; force: boolean }>(
        `SELECT relname, relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class
         WHERE relkind = 'r' AND relname = ANY($1) ORDER BY 1`,
        [TABLES],
      );
      expect(rows.map((row) => [row.relname, row.rls, row.force])).toEqual(
        TABLES.map((table) => [table, true, true]),
      );
      for (const table of TABLES) {
        expect(
          await scalar<string>(
            `SELECT is_nullable AS v FROM information_schema.columns WHERE table_name = $1 AND column_name = 'tenantId'`,
            [table],
          ),
          table,
        ).toBe("NO");
        expect(
          await scalar<number>(
            `SELECT count(*)::int AS v FROM pg_constraint
             WHERE conrelid = format('%I', $1::text)::regclass AND contype = 'f' AND confrelid = '"Tenant"'::regclass`,
            [table],
          ),
          `${table} sin FK a Tenant`,
        ).toBe(1);
        expect(
          await scalar<number>(
            `SELECT count(*)::int AS v FROM pg_index x
             JOIN pg_class t ON t.oid = x.indrelid
             JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = x.indkey[0]
             WHERE t.relname = $1 AND a.attname = 'tenantId' AND x.indnatts > 1`,
            [table],
          ),
          `${table} sin indice compuesto por tenantId`,
        ).toBeGreaterThan(0);
      }
    });

    it("la unica politica de cada tabla es `tenant_isolation`: SIN politica de superadmin ni de system (D20, SEC-11)", async () => {
      const { rows } = await migrator.query<{ tablename: string; policyname: string }>(
        `SELECT tablename, policyname FROM pg_policies WHERE tablename = ANY($1) ORDER BY 1, 2`,
        [TABLES],
      );
      expect(rows.map((row) => `${row.tablename}.${row.policyname}`)).toEqual(
        TABLES.map((table) => `${table}.tenant_isolation`),
      );
    });

    it("privilegios minimos del rol app: sin DELETE en ninguna; actividad y consentimiento solo SELECT e INSERT; el contacto no se actualiza", async () => {
      const expected: Record<string, string[]> = {
        Contact: ["INSERT", "SELECT"],
        Consent: ["INSERT", "SELECT"],
        Lead: ["INSERT", "SELECT", "UPDATE"],
        LeadActivity: ["INSERT", "SELECT"],
        Visit: ["INSERT", "SELECT", "UPDATE"],
      };
      for (const [table, privileges] of Object.entries(expected)) {
        const granted = (
          await migrator.query<{ privilege_type: string }>(
            `SELECT privilege_type FROM information_schema.role_table_grants
             WHERE table_name = $1 AND grantee = 'app' ORDER BY 1`,
            [table],
          )
        ).rows.map((row) => row.privilege_type);
        expect(granted, table).toEqual(privileges);
        // El rol readonly no tiene acceso a datos personales.
        expect(
          await scalar<boolean>(
            `SELECT has_table_privilege('readonly', format('%I', $1::text), 'SELECT') AS v`,
            [table],
          ),
          `readonly ${table}`,
        ).toBe(false);
      }
    });

    it("down quita las 5 tablas (en orden inverso) y up las restaura", async () => {
      const api = createMigrator(sequelize);
      // Lo posterior a la 019 (metricas...) va encima: se revierte primero.
      const toRevert = revertedDownTo("018-crm-contacts-leads");
      const reverted = await api.down({ step: toRevert.length });
      expect(reverted.map((m) => m.name)).toEqual(toRevert);
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1)`,
          [TABLES],
        ),
      ).toBe(0);
      const applied = await api.up();
      expect(applied.map((m) => m.name)).toEqual(migrationsFrom("018-crm-contacts-leads"));
      expect(
        await scalar<number>(
          `SELECT count(*)::int AS v FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1)`,
          [TABLES],
        ),
      ).toBe(5);
    });
  });

  describe("Contact: deduplicacion por tenant (FUN-03, FUN-04)", () => {
    it("el mismo email en dos tenants es valido; en el mismo tenant, 23505", async () => {
      await newContact(tenantA, "dup@example.com");
      await newContact(tenantB, "dup@example.com");
      await violates(
        `INSERT INTO "Contact" ("tenantId","name","emailNorm") VALUES ($1,'Otra','dup@example.com')`,
        [tenantA],
        "23505",
        "Contact_tenant_emailNorm_key",
      );
    });

    it("el mismo telefono en dos tenants es valido; en el mismo tenant, 23505; varios contactos sin email ni telefono anonimizado conviven", async () => {
      await newContact(tenantA, null, "+5493434111111");
      await newContact(tenantB, null, "+5493434111111");
      await violates(
        `INSERT INTO "Contact" ("tenantId","name","phoneE164") VALUES ($1,'Otra','+5493434111111')`,
        [tenantA],
        "23505",
        "Contact_tenant_phoneE164_key",
      );
      for (const n of [1, 2]) {
        await migrator.query(
          `INSERT INTO "Contact" ("tenantId","name","anonymizedAt") VALUES ($1,$2,now())`,
          [tenantA, `Anonimo ${String(n)}`],
        );
      }
    });

    it("al menos email o telefono (salvo anonimizado); email en minusculas; telefono E.164; nombre de 1 a 120", async () => {
      await violates(
        `INSERT INTO "Contact" ("tenantId","name") VALUES ($1,'Sin datos')`,
        [tenantA],
        "23514",
        "Contact_email_or_phone_check",
      );
      await violates(
        `INSERT INTO "Contact" ("tenantId","name","emailNorm") VALUES ($1,'X','Mayus@Example.com')`,
        [tenantA],
        "23514",
        "Contact_emailNorm_check",
      );
      for (const phone of ["3434123456", "+0123456789", "+54 9 343", "+1234567"]) {
        await violates(
          `INSERT INTO "Contact" ("tenantId","name","phoneE164") VALUES ($1,'X',$2)`,
          [tenantA, phone],
          "23514",
          "Contact_phoneE164_check",
        );
      }
      for (const name of ["", "   ", "x".repeat(121)]) {
        await violates(
          `INSERT INTO "Contact" ("tenantId","name","emailNorm") VALUES ($1,$2,'n@example.com')`,
          [tenantA, name],
          "23514",
          "Contact_name_check",
        );
      }
    });

    it("`nameNorm` es una columna generada sin acentos ni mayusculas (busqueda del panel)", async () => {
      const contact = await id(
        `INSERT INTO "Contact" ("tenantId","name","emailNorm") VALUES ($1,'José Gómez','norm@example.com') RETURNING "id"`,
        [tenantA],
      );
      expect(
        await scalar<string>(`SELECT "nameNorm" AS v FROM "Contact" WHERE "id" = $1`, [contact]),
      ).toBe("jose gomez");
      await violates(`UPDATE "Contact" SET "nameNorm" = 'x' WHERE "id" = $1`, [contact], "428C9");
    });
  });

  describe("Lead: dominio, un lead abierto por contacto y publicacion, FK compuestas", () => {
    it("estado, motivo, origen, canal, plataforma y tipo de pagina salen de los enums de shared; el defecto es `new`", async () => {
      const contact = await newContact(tenantA, "enum@example.com");
      const lead = await newLead(tenantA, contact);
      expect(await scalar<string>(`SELECT "status" AS v FROM "Lead" WHERE "id" = $1`, [lead])).toBe(
        "new",
      );
      for (const status of LEAD_STATUSES) {
        const c = await newContact(tenantA, `${status}@example.com`);
        const reason = status === "lost" ? `'${LEAD_LOST_REASONS[0]}'` : "NULL";
        await migrator.query(
          `INSERT INTO "Lead" ("tenantId","contactId","source","status","lostReason") VALUES ($1,$2,'form',$3,${reason})`,
          [tenantA, c, status],
        );
      }
      for (const source of LEAD_SOURCES) {
        await migrator.query(
          `INSERT INTO "Lead" ("tenantId","contactId","source") VALUES ($1,$2,$3)`,
          [tenantA, await newContact(tenantA, `src-${source}@example.com`), source],
        );
      }
      for (const channel of TRAFFIC_CHANNELS) {
        await migrator.query(
          `INSERT INTO "Lead" ("tenantId","contactId","source","channel") VALUES ($1,$2,'form',$3)`,
          [tenantA, await newContact(tenantA, `ch-${channel}@example.com`), channel],
        );
      }
      for (const platform of TRAFFIC_PLATFORMS) {
        await migrator.query(
          `INSERT INTO "Lead" ("tenantId","contactId","source","platform") VALUES ($1,$2,'form',$3)`,
          [tenantA, await newContact(tenantA, `pl-${platform}@example.com`), platform],
        );
      }
      const c = await newContact(tenantA, "bad@example.com");
      for (const [column, value, constraint] of [
        ["status", "raro", "Lead_status_check"],
        ["source", "carta", "Lead_source_check"],
        ["channel", "paloma", "Lead_channel_check"],
        ["platform", "myspace", "Lead_platform_check"],
        ["landingPageType", "oficina", "Lead_landingPageType_check"],
        ["locale", "fr", "Lead_locale_check"],
      ] as const) {
        const cols = column === "source" ? `"source"` : `"source","${column}"`;
        const vals = column === "source" ? `$3` : `'form',$3`;
        await violates(
          `INSERT INTO "Lead" ("tenantId","contactId",${cols}) VALUES ($1,$2,${vals})`,
          [tenantA, c, value],
          "23514",
          constraint,
        );
      }
    });

    it("perder exige motivo y el motivo solo existe en un lead perdido (L04)", async () => {
      const c = await newContact(tenantA, "perder@example.com");
      await violates(
        `INSERT INTO "Lead" ("tenantId","contactId","source","status") VALUES ($1,$2,'form','lost')`,
        [tenantA, c],
        "23514",
        "Lead_lost_reason_check",
      );
      await violates(
        `INSERT INTO "Lead" ("tenantId","contactId","source","status","lostReason") VALUES ($1,$2,'form','contacted','price')`,
        [tenantA, c],
        "23514",
        "Lead_lost_reason_check",
      );
      await violates(
        `INSERT INTO "Lead" ("tenantId","contactId","source","status","lostReason") VALUES ($1,$2,'form','lost','nada')`,
        [tenantA, c],
        "23514",
        "Lead_lostReason_check",
      );
    });

    it("el hash diario es hex (no una IP) y la campania tiene tope", async () => {
      const c = await newContact(tenantA, "hash@example.com");
      await violates(
        `INSERT INTO "Lead" ("tenantId","contactId","source","visitorDayHash") VALUES ($1,$2,'form','203.0.113.7')`,
        [tenantA, c],
        "23514",
        "Lead_visitorDayHash_check",
      );
      await violates(
        `INSERT INTO "Lead" ("tenantId","contactId","source","campaign") VALUES ($1,$2,'form',$3)`,
        [tenantA, c, "x".repeat(101)],
        "23514",
        "Lead_campaign_check",
      );
    });

    it("un solo lead ABIERTO por contacto y publicacion (y por contacto en la consulta general); uno cerrado no cuenta", async () => {
      const c = await newContact(tenantA, "open@example.com");
      await migrator.query(
        `INSERT INTO "Lead" ("tenantId","contactId","listingId","source") VALUES ($1,$2,$3,'form')`,
        [tenantA, c, listingA],
      );
      await violates(
        `INSERT INTO "Lead" ("tenantId","contactId","listingId","source","status","firstResponseAt") VALUES ($1,$2,$3,'form','negotiating',now())`,
        [tenantA, c, listingA],
        "23505",
        "Lead_open_contact_listing_key",
      );
      // Consulta general: tambien uno solo.
      await migrator.query(
        `INSERT INTO "Lead" ("tenantId","contactId","source") VALUES ($1,$2,'form')`,
        [tenantA, c],
      );
      await violates(
        `INSERT INTO "Lead" ("tenantId","contactId","source") VALUES ($1,$2,'form')`,
        [tenantA, c],
        "23505",
        "Lead_open_contact_listing_key",
      );
      // Ganado o perdido no cuenta como abierto: se puede abrir otro.
      await migrator.query(
        `UPDATE "Lead" SET "status" = 'won' WHERE "contactId" = $1 AND "listingId" = $2`,
        [c, listingA],
      );
      await migrator.query(
        `INSERT INTO "Lead" ("tenantId","contactId","listingId","source") VALUES ($1,$2,$3,'form')`,
        [tenantA, c, listingA],
      );
    });

    it("FK COMPUESTAS: un lead de A no puede apuntar a un contacto, una publicacion ni un usuario de B (23503)", async () => {
      const contactA = await newContact(tenantA, "fk-a@example.com");
      const contactB = await newContact(tenantB, "fk-b@example.com");
      await violates(
        `INSERT INTO "Lead" ("tenantId","contactId","source") VALUES ($1,$2,'form')`,
        [tenantA, contactB],
        "23503",
        "Lead_contact_fkey",
      );
      await violates(
        `INSERT INTO "Lead" ("tenantId","contactId","listingId","source") VALUES ($1,$2,$3,'form')`,
        [tenantA, contactA, listingB],
        "23503",
        "Lead_listing_fkey",
      );
      await violates(
        `INSERT INTO "Lead" ("tenantId","contactId","assignedUserId","source") VALUES ($1,$2,$3,'form')`,
        [tenantA, contactA, userB],
        "23503",
        "Lead_assignedUser_fkey",
      );
    });

    it("ON DELETE: borrar la publicacion o el usuario deja el lead (solo se anula la columna); el contacto con leads no se borra", async () => {
      const contact = await newContact(tenantA, "ondelete@example.com");
      const listing = await newListing(tenantA);
      const user = await newUser(tenantA, "baja@example.com");
      const lead = await id(
        `INSERT INTO "Lead" ("tenantId","contactId","listingId","assignedUserId","source") VALUES ($1,$2,$3,$4,'form') RETURNING "id"`,
        [tenantA, contact, listing, user],
      );
      await migrator.query(`DELETE FROM "Listing" WHERE "id" = $1`, [listing]);
      await migrator.query(`DELETE FROM "User" WHERE "id" = $1`, [user]);
      const row = (
        await migrator.query<{
          listingId: string | null;
          assignedUserId: string | null;
          tenantId: string;
        }>(`SELECT "listingId","assignedUserId","tenantId" FROM "Lead" WHERE "id" = $1`, [lead])
      ).rows[0]!;
      expect(row).toEqual({ listingId: null, assignedUserId: null, tenantId: tenantA });
      await violates(
        `DELETE FROM "Contact" WHERE "id" = $1`,
        [contact],
        "23503",
        "Lead_contact_fkey",
      );
    });
  });

  describe("LeadActivity, Consent y Visit", () => {
    let lead: string;
    let contact: string;
    beforeAll(async () => {
      contact = await newContact(tenantA, "child@example.com");
      lead = await newLead(tenantA, contact);
    });

    it("LeadActivity: tipo del enum, texto de hasta 5.000, nota o llamada con texto, detalle obligatorio en cambio de estado, visita y email", async () => {
      for (const type of LEAD_ACTIVITY_TYPES) {
        const body = type === "note" || type === "call" ? "'texto'" : "NULL";
        const data = ["status_change", "visit", "email"].includes(type)
          ? `'{"a":1}'::jsonb`
          : "NULL";
        await migrator.query(
          `INSERT INTO "LeadActivity" ("tenantId","leadId","type","body","data") VALUES ($1,$2,$3,${body},${data})`,
          [tenantA, lead, type],
        );
      }
      await violates(
        `INSERT INTO "LeadActivity" ("tenantId","leadId","type") VALUES ($1,$2,'raro')`,
        [tenantA, lead],
        "23514",
        "LeadActivity_type_check",
      );
      await violates(
        `INSERT INTO "LeadActivity" ("tenantId","leadId","type","body") VALUES ($1,$2,'inquiry',$3)`,
        [tenantA, lead, "x".repeat(5001)],
        "23514",
        "LeadActivity_body_check",
      );
      await violates(
        `INSERT INTO "LeadActivity" ("tenantId","leadId","type") VALUES ($1,$2,'note')`,
        [tenantA, lead],
        "23514",
        "LeadActivity_note_call_body_check",
      );
      await violates(
        `INSERT INTO "LeadActivity" ("tenantId","leadId","type") VALUES ($1,$2,'status_change')`,
        [tenantA, lead],
        "23514",
        "LeadActivity_data_required_check",
      );
      await violates(
        `INSERT INTO "LeadActivity" ("tenantId","leadId","type","data") VALUES ($1,$2,'visit','[1]'::jsonb)`,
        [tenantA, lead],
        "23514",
        "LeadActivity_data_check",
      );
    });

    it("FK COMPUESTAS en actividad, consentimiento y visita: nada apunta a un padre de otro tenant (23503)", async () => {
      const leadB = await newLead(tenantB, await newContact(tenantB, "child-b@example.com"));
      const contactB = await newContact(tenantB, "child-b2@example.com");
      await violates(
        `INSERT INTO "LeadActivity" ("tenantId","leadId","type","body") VALUES ($1,$2,'note','x')`,
        [tenantA, leadB],
        "23503",
        "LeadActivity_lead_fkey",
      );
      await violates(
        `INSERT INTO "LeadActivity" ("tenantId","leadId","type","body","userId") VALUES ($1,$2,'note','x',$3)`,
        [tenantA, lead, userB],
        "23503",
        "LeadActivity_user_fkey",
      );
      await violates(
        `INSERT INTO "Consent" ("tenantId","contactId","textVersion") VALUES ($1,$2,1)`,
        [tenantA, contactB],
        "23503",
        "Consent_contact_fkey",
      );
      await violates(
        `INSERT INTO "Visit" ("tenantId","leadId","scheduledAt") VALUES ($1,$2,now())`,
        [tenantA, leadB],
        "23503",
        "Visit_lead_fkey",
      );
      await violates(
        `INSERT INTO "Visit" ("tenantId","leadId","listingId","scheduledAt") VALUES ($1,$2,$3,now())`,
        [tenantA, lead, listingB],
        "23503",
        "Visit_listing_fkey",
      );
      await violates(
        `INSERT INTO "Visit" ("tenantId","leadId","agentId","scheduledAt") VALUES ($1,$2,$3,now())`,
        [tenantA, lead, userB],
        "23503",
        "Visit_agent_fkey",
      );
    });

    it("Consent: la version del texto es un entero de 1 a 9999", async () => {
      await migrator.query(
        `INSERT INTO "Consent" ("tenantId","contactId","textVersion") VALUES ($1,$2,1),($1,$2,9999)`,
        [tenantA, contact],
      );
      for (const version of [0, -1, 10_000]) {
        await violates(
          `INSERT INTO "Consent" ("tenantId","contactId","textVersion") VALUES ($1,$2,$3)`,
          [tenantA, contact, version],
          "23514",
          "Consent_textVersion_check",
        );
      }
    });

    it("Visit: estado del enum (defecto `scheduled`) y las visitas y actividades se borran con su lead (CASCADE)", async () => {
      const own = await newLead(tenantA, await newContact(tenantA, "cascade@example.com"));
      for (const status of VISIT_STATUSES) {
        await migrator.query(
          `INSERT INTO "Visit" ("tenantId","leadId","status","scheduledAt") VALUES ($1,$2,$3,now())`,
          [tenantA, own, status],
        );
      }
      await violates(
        `INSERT INTO "Visit" ("tenantId","leadId","status","scheduledAt") VALUES ($1,$2,'raro',now())`,
        [tenantA, own],
        "23514",
        "Visit_status_check",
      );
      await migrator.query(
        `INSERT INTO "LeadActivity" ("tenantId","leadId","type","body") VALUES ($1,$2,'note','x')`,
        [tenantA, own],
      );
      await migrator.query(`DELETE FROM "Lead" WHERE "id" = $1`, [own]);
      expect(
        await scalar<number>(`SELECT count(*)::int AS v FROM "Visit" WHERE "leadId" = $1`, [own]),
      ).toBe(0);
      expect(
        await scalar<number>(`SELECT count(*)::int AS v FROM "LeadActivity" WHERE "leadId" = $1`, [
          own,
        ]),
      ).toBe(0);
    });
  });

  describe("privilegios y RLS con el rol app (SEC-10, SEC-11)", () => {
    it("actividad y consentimiento son append-only; un contacto no se actualiza; ningun CRM se borra (42501)", async () => {
      const contact = await newContact(tenantA, "priv@example.com");
      const lead = await newLead(tenantA, contact);
      const activity = await id(
        `INSERT INTO "LeadActivity" ("tenantId","leadId","type","body") VALUES ($1,$2,'note','x') RETURNING "id"`,
        [tenantA, lead],
      );
      const consent = await id(
        `INSERT INTO "Consent" ("tenantId","contactId","textVersion") VALUES ($1,$2,1) RETURNING "id"`,
        [tenantA, contact],
      );
      const attempts: Array<[string, unknown[]]> = [
        [`UPDATE "LeadActivity" SET "body" = 'editada' WHERE "id" = $1`, [activity]],
        [`DELETE FROM "LeadActivity" WHERE "id" = $1`, [activity]],
        [`UPDATE "Consent" SET "textVersion" = 2 WHERE "id" = $1`, [consent]],
        [`DELETE FROM "Consent" WHERE "id" = $1`, [consent]],
        [`UPDATE "Contact" SET "name" = 'otro' WHERE "id" = $1`, [contact]],
        [`DELETE FROM "Contact" WHERE "id" = $1`, [contact]],
        [`DELETE FROM "Lead" WHERE "id" = $1`, [lead]],
      ];
      for (const [sql, params] of attempts) {
        await inContext(app, { tenantId: tenantA }, async (c) => {
          await expectSqlState(c.query(sql, params), "42501");
        });
      }
    });

    it("SEC-10: sin `app.tenant_id` las cinco tablas devuelven 0 filas; con el tenant solo las propias", async () => {
      for (const table of TABLES) {
        await inContext(app, null, async (c) => {
          expect((await c.query(`SELECT 1 FROM "${table}"`)).rowCount, table).toBe(0);
        });
        await inContext(app, { tenantId: tenantB }, async (c) => {
          const { rows } = await c.query<{ tenantId: string }>(`SELECT "tenantId" FROM "${table}"`);
          expect(
            rows.every((row) => row.tenantId === tenantB),
            table,
          ).toBe(true);
        });
      }
    });

    it("SEC-11: ni el superadmin ni system (con o sin app.tenant_id) ven nada de estas tablas", async () => {
      for (const table of TABLES) {
        for (const ctx of [
          { role: "superadmin" as const },
          { role: "superadmin" as const, tenantId: tenantA },
          { role: "system" as const },
          { role: "system" as const, tenantId: tenantA },
        ]) {
          await inContext(app, ctx, async (c) => {
            expect(
              (await c.query(`SELECT 1 FROM "${table}"`)).rowCount,
              `${table} ${JSON.stringify(ctx)}`,
            ).toBe(0);
          });
        }
      }
    });

    it("el WITH CHECK de RLS impide insertar con el tenantId de otro tenant (42501)", async () => {
      await inContext(app, { tenantId: tenantA }, async (c) => {
        await expectSqlState(
          c.query(
            `INSERT INTO "Contact" ("tenantId","name","emailNorm") VALUES ($1,'X','rls@example.com')`,
            [tenantB],
          ),
          "42501",
        );
      });
    });
  });

  describe("guard del ORM", () => {
    it("falla cerrado: una consulta sin tenantId, o con el de otro tenant, lanza TenantGuardError", async () => {
      const finders: Array<[string, (options: object) => Promise<unknown>]> = [
        ["Contact", (options) => ContactModel.findAll(options)],
        ["Consent", (options) => ConsentModel.findAll(options)],
        ["Lead", (options) => LeadModel.findAll(options)],
        ["LeadActivity", (options) => LeadActivityModel.findAll(options)],
        ["Visit", (options) => VisitModel.findAll(options)],
      ];
      await withTenantContext(appSequelize, tenantA, async () => {
        for (const [table, find] of finders) {
          await expect(find({}), table).rejects.toBeInstanceOf(TenantGuardError);
          await expect(find({ where: { tenantId: tenantB } }), table).rejects.toBeInstanceOf(
            TenantGuardError,
          );
        }
        // Con el del contexto, funciona y solo trae lo propio.
        const own = await ContactModel.findAll({ where: { tenantId: tenantA } });
        expect(own.length).toBeGreaterThan(0);
        expect(own.every((row) => row.tenantId === tenantA)).toBe(true);
      });
    });
  });
});
