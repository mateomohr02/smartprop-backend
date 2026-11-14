import express, { type Request } from "express";
import type { Client } from "pg";
import { DataTypes, Model, Op, type Sequelize } from "sequelize";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AppError } from "../../src/shared/errors/AppError.js";
import { createErrorHandler } from "../../src/shared/middlewares/errorHandler.js";
import {
  AuditLogModel,
  ErrorLogModel,
  OutboxJobModel,
  RefreshTokenModel,
  TenantModel,
  UserModel,
  initModels,
} from "../../src/db/models/index.js";
import { createSequelize } from "../../src/db/sequelize.js";
import { installTenantGuard, TenantGuardError } from "../../src/db/tenant-guard.js";
import { MODEL_REGISTRY, tenantColumnTables } from "../../src/db/tenant-models.js";
import {
  createTenantTransactionMiddleware,
  getContext,
  openContext,
  requireContext,
  requireTenantId,
  TenancyError,
  withSuperadminContext,
  withSystemContext,
  withTenantContext,
} from "../../src/shared/tenancy/index.js";
import { execRowCount, selectRows } from "../../test-utils/db-context.js";
import { connectSequelize } from "../../test-utils/migrations.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

const NO_TENANT_WHERE = /el where debe incluir tenantId/;
const OTHER_TENANT_WHERE = /coincidir con el del contexto/;

describe("aislamiento · contexto de transaccion, guard del ORM y SEC-12 (Postgres real, rol app)", () => {
  let pg: TestPostgres;
  let migrator: Client;
  let sequelize: Sequelize;
  let seed: SeedResult;

  const asA = <T>(fn: () => Promise<T>) => withTenantContext(sequelize, seed.a.id, fn);

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    sequelize = connectSequelize(pg.appUri);
    initModels(sequelize);
    seed = await seedTwoTenants(migrator);
  });

  afterAll(async () => {
    await sequelize?.close();
    await migrator?.end();
    await pg?.stop();
  });

  describe("registro de modelos de tenant", () => {
    it("coincide con el catalogo: toda tabla con tenantId esta registrada como tenant-column", async () => {
      const { rows } = await migrator.query<{ relname: string }>(
        `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
         WHERE n.nspname = 'public' AND c.relkind IN ('r','p') AND NOT c.relispartition
           AND EXISTS (SELECT 1 FROM pg_attribute a
                       WHERE a.attrelid = c.oid AND a.attname = 'tenantId' AND NOT a.attisdropped)
         ORDER BY c.relname`,
      );
      expect(tenantColumnTables()).toEqual(rows.map((row) => row.relname));
    });

    it("todo modelo inicializado esta registrado y los de tenant-column tienen el atributo tenantId", () => {
      for (const model of Object.values(sequelize.models)) {
        const entry = (MODEL_REGISTRY as Record<string, { scope: string }>)[model.tableName];
        expect(entry, model.tableName).toBeDefined();
        if (entry?.scope === "tenant-column") {
          expect(Object.keys(model.getAttributes()), model.tableName).toContain("tenantId");
        }
      }
    });

    it("un modelo sin registrar hace fallar la instalacion del guard", () => {
      const scratch = createSequelize("postgresql://x:y@localhost:1/none");
      class Mystery extends Model {}
      Mystery.init(
        { id: { type: DataTypes.UUID, primaryKey: true } },
        { sequelize: scratch, tableName: "Mystery" },
      );
      expect(() => installTenantGuard([Mystery])).toThrow(TenantGuardError);
      expect(() => installTenantGuard([Mystery])).toThrow(/MODEL_REGISTRY/);
    });
  });

  describe("guard del ORM · falla cerrado", () => {
    it("fuera de un contexto toda consulta a un modelo de tenant lanza", async () => {
      await expect(UserModel.findAll({ where: { tenantId: seed.a.id } })).rejects.toThrow(
        /fuera de un contexto/,
      );
      await expect(TenantModel.findAll()).rejects.toThrow(/fuera de un contexto/);
      await expect(
        OutboxJobModel.max("attempts", { where: { tenantId: seed.a.id } }),
      ).rejects.toThrow(/fuera de un contexto/);
    });

    it("una consulta sin tenantId en el where lanza, en todas sus formas", async () => {
      await asA(async () => {
        await expect(UserModel.findAll()).rejects.toThrow(NO_TENANT_WHERE);
        await expect(UserModel.findAll({ where: {} })).rejects.toThrow(NO_TENANT_WHERE);
        await expect(UserModel.findAll({ where: { role: "owner" } })).rejects.toThrow(
          NO_TENANT_WHERE,
        );
        await expect(UserModel.findOne({ where: { id: seed.a.ownerId } })).rejects.toThrow(
          NO_TENANT_WHERE,
        );
        await expect(UserModel.findByPk(seed.a.ownerId)).rejects.toThrow(NO_TENANT_WHERE);
        await expect(UserModel.count()).rejects.toThrow(NO_TENANT_WHERE);
        await expect(UserModel.findAndCountAll({ where: {} })).rejects.toThrow(NO_TENANT_WHERE);
        await expect(UserModel.update({ isActive: false }, { where: {} })).rejects.toThrow(
          NO_TENANT_WHERE,
        );
        await expect(UserModel.destroy({ where: {} })).rejects.toThrow(NO_TENANT_WHERE);
        await expect(UserModel.destroy({ truncate: true })).rejects.toThrow(NO_TENANT_WHERE);
        await expect(UserModel.truncate()).rejects.toThrow(NO_TENANT_WHERE);
        await expect(OutboxJobModel.max("attempts")).rejects.toThrow(NO_TENANT_WHERE);
        await expect(OutboxJobModel.min("attempts")).rejects.toThrow(NO_TENANT_WHERE);
        await expect(OutboxJobModel.sum("attempts")).rejects.toThrow(NO_TENANT_WHERE);
        await expect(OutboxJobModel.increment("attempts", { by: 1, where: {} })).rejects.toThrow(
          NO_TENANT_WHERE,
        );
        await expect(OutboxJobModel.decrement("attempts", { by: 1, where: {} })).rejects.toThrow(
          NO_TENANT_WHERE,
        );
      });
    });

    it("un tenantId distinto al del contexto lanza (lectura, escritura y agregados)", async () => {
      await asA(async () => {
        const other = { tenantId: seed.b.id };
        await expect(UserModel.findAll({ where: other })).rejects.toThrow(OTHER_TENANT_WHERE);
        await expect(
          UserModel.findOne({ where: { id: seed.b.ownerId, ...other } }),
        ).rejects.toThrow(OTHER_TENANT_WHERE);
        await expect(UserModel.count({ where: other })).rejects.toThrow(OTHER_TENANT_WHERE);
        await expect(UserModel.update({ isActive: false }, { where: other })).rejects.toThrow(
          OTHER_TENANT_WHERE,
        );
        await expect(UserModel.destroy({ where: other })).rejects.toThrow(OTHER_TENANT_WHERE);
        await expect(OutboxJobModel.max("attempts", { where: other })).rejects.toThrow(
          OTHER_TENANT_WHERE,
        );
        await expect(
          OutboxJobModel.increment("attempts", { by: 1, where: { ...other, id: seed.b.outboxId } }),
        ).rejects.toThrow(OTHER_TENANT_WHERE);
        // Contradiccion dentro de un Op.and: basta una restriccion ajena.
        await expect(
          UserModel.findAll({
            where: { [Op.and]: [{ tenantId: seed.a.id }, { tenantId: seed.b.id }] },
          }),
        ).rejects.toThrow(OTHER_TENANT_WHERE);
      });
    });

    it("formas que no son igualdad exacta (in, ne, null, or, literal) no cuentan como restriccion", async () => {
      await asA(async () => {
        const bad = [
          { tenantId: { [Op.in]: [seed.a.id, seed.b.id] } },
          { tenantId: { [Op.ne]: seed.b.id } },
          { tenantId: null },
          { tenantId: undefined },
          { [Op.or]: [{ tenantId: seed.a.id }, { tenantId: seed.b.id }] },
          { tenantId: { [Op.like]: "%" } },
        ];
        for (const where of bad) {
          await expect(
            UserModel.findAll({ where: where as never }),
            JSON.stringify(where),
          ).rejects.toThrow(/el where debe incluir tenantId/);
        }
      });
    });

    it("con el tenantId correcto (directo, Op.eq o dentro de Op.and) lee solo filas del tenant", async () => {
      await asA(async () => {
        const direct = await UserModel.findAll({ where: { tenantId: seed.a.id } });
        expect(direct.map((user) => user.id).sort()).toEqual(
          [seed.a.ownerId, seed.a.agentId].sort(),
        );
        const viaEq = await UserModel.findAll({ where: { tenantId: { [Op.eq]: seed.a.id } } });
        expect(viaEq).toHaveLength(2);
        const viaAnd = await UserModel.findAll({
          where: { [Op.and]: [{ tenantId: seed.a.id }, { role: "owner" }] },
        });
        expect(viaAnd.map((user) => user.id)).toEqual([seed.a.ownerId]);
        expect(await UserModel.count({ where: { tenantId: seed.a.id } })).toBe(2);
        const counted = await UserModel.findAndCountAll({ where: { tenantId: seed.a.id } });
        expect(counted.count).toBe(2);
        expect(await OutboxJobModel.max("attempts", { where: { tenantId: seed.a.id } })).toBe(0);
      });
    });

    it("un recurso de otro tenant no existe para el tenant del contexto (RLS aun con el id correcto)", async () => {
      await asA(async () => {
        const found = await UserModel.findOne({
          where: { id: seed.b.ownerId, tenantId: seed.a.id },
        });
        expect(found).toBeNull();
      });
    });

    it("escrituras: crear, actualizar, borrar y upsert exigen el tenant del contexto", async () => {
      await asA(async () => {
        const base = {
          role: "agent" as const,
          passwordHash: "h",
          totpSecretEnc: null,
          name: "Nombre",
        };
        await expect(
          UserModel.create({
            ...base,
            tenantId: seed.b.id,
            email: "x@example.com",
            emailNorm: "x@example.com",
          }),
        ).rejects.toThrow(/no pertenece al tenant del contexto/);
        await expect(
          UserModel.create({
            ...base,
            tenantId: null,
            email: "x@example.com",
            emailNorm: "x@example.com",
          }),
        ).rejects.toThrow(/no pertenece al tenant del contexto/);
        await expect(
          UserModel.bulkCreate([
            { ...base, tenantId: seed.a.id, email: "ok@example.com", emailNorm: "ok@example.com" },
            { ...base, tenantId: seed.b.id, email: "no@example.com", emailNorm: "no@example.com" },
          ]),
        ).rejects.toThrow(/no pertenece al tenant del contexto/);
        await expect(
          UserModel.upsert({
            ...base,
            tenantId: seed.b.id,
            email: "u@example.com",
            emailNorm: "u@example.com",
          }),
        ).rejects.toThrow(/no pertenece al tenant del contexto/);

        const user = await UserModel.create({
          ...base,
          tenantId: seed.a.id,
          email: "creado@example.com",
          emailNorm: "creado@example.com",
        });
        const [updated] = await UserModel.update(
          { isActive: false },
          { where: { id: user.id, tenantId: seed.a.id } },
        );
        expect(updated).toBe(1);
        await expect(
          UserModel.update(
            { tenantId: seed.b.id },
            { where: { id: user.id, tenantId: seed.a.id } },
          ),
        ).rejects.toThrow(/no se puede cambiar el tenantId/);

        const loaded = await UserModel.findOne({ where: { id: user.id, tenantId: seed.a.id } });
        loaded!.tenantId = seed.b.id;
        await expect(loaded!.save()).rejects.toThrow(/no pertenece|no se puede cambiar/);

        const fresh = await UserModel.findOne({ where: { id: user.id, tenantId: seed.a.id } });
        await fresh!.update({ isActive: true });
        expect(await UserModel.destroy({ where: { id: user.id, tenantId: seed.a.id } })).toBe(1);
      });
    });

    it("una transaccion distinta a la del contexto es rechazada", async () => {
      const other = await sequelize.transaction();
      try {
        await asA(async () => {
          await expect(
            UserModel.findAll({ where: { tenantId: seed.a.id }, transaction: other }),
          ).rejects.toThrow(/transaccion distinta/);
        });
      } finally {
        await other.rollback();
      }
    });

    it("tenant: Tenant solo se consulta por el id propio", async () => {
      await asA(async () => {
        await expect(TenantModel.findAll()).rejects.toThrow(/el where debe incluir el id/);
        await expect(TenantModel.findAll({ where: { id: seed.b.id } })).rejects.toThrow(
          /el where debe incluir el id/,
        );
        await expect(TenantModel.findByPk(seed.b.id)).rejects.toThrow(
          /el where debe incluir el id/,
        );
        expect((await TenantModel.findOne({ where: { id: seed.a.id } }))?.slug).toBe(seed.a.slug);
        await expect(
          TenantModel.create({
            slug: "intruso",
            timezone: "America/Argentina/Cordoba",
            domain: null,
            siteUrl: null,
            legalName: null,
            cuit: null,
            brokerLicense: null,
            revalidateSecretEnc: null,
            siteApiKeyEnc: null,
            vercelProjectId: null,
            wave: null,
          }),
        ).rejects.toThrow(/solo el superadmin crea tenants/);
      });
    });

    it("contextos anidados no existen: un tenant por transaccion", async () => {
      await asA(async () => {
        await expect(withTenantContext(sequelize, seed.b.id, async () => 1)).rejects.toThrow(
          TenancyError,
        );
        await expect(withSystemContext(sequelize, async () => 1)).rejects.toThrow(/no se anidan/);
      });
    });

    it("un tenantId con forma invalida se rechaza antes de tocar la base (sin inyeccion)", async () => {
      for (const bad of [
        '\'; DROP TABLE "User"; --',
        "",
        "no-es-uuid",
        "11111111-1111-1111-1111-11111111111",
      ]) {
        await expect(
          withTenantContext(sequelize, bad, async () => 1),
          bad,
        ).rejects.toThrow(TenancyError);
      }
      await expect(
        withSuperadminContext(sequelize, async () => 1, { auditTenantId: "x'; --" }),
      ).rejects.toThrow(TenancyError);
      expect(await migrator.query(`SELECT 1 FROM "User" LIMIT 1`)).toBeDefined();
    });
  });

  describe("contextos system y superadmin sobre el ORM (D20)", () => {
    it("system lista tenants pero no toca datos de tenant ni escribe tenants", async () => {
      await withSystemContext(sequelize, async ({ transaction }) => {
        const tenants = await TenantModel.findAll();
        expect(tenants.map((tenant) => tenant.id)).toEqual(
          expect.arrayContaining([seed.a.id, seed.b.id]),
        );
        await expect(UserModel.findAll({ where: { tenantId: seed.a.id } })).rejects.toThrow(
          /system/,
        );
        await expect(OutboxJobModel.count({ where: { tenantId: seed.a.id } })).rejects.toThrow(
          /system/,
        );
        await expect(
          TenantModel.update({ wave: "w" }, { where: { id: seed.a.id } }),
        ).rejects.toThrow(/solo puede listar/);
        // Aunque el guard se esquive con SQL crudo, RLS no devuelve nada.
        const [rows] = await sequelize.query(`SELECT 1 FROM "User"`, { transaction });
        expect(rows).toHaveLength(0);
      });
    });

    it("superadmin lee ErrorLog de todos los tenants (D20) pero no escribe ni lee User", async () => {
      await withSuperadminContext(sequelize, async ({ transaction }) => {
        const logs = await ErrorLogModel.findAll();
        expect(logs.map((log) => log.fingerprint).sort()).toEqual(["fp-a", "fp-b", "fp-null"]);
        expect((await OutboxJobModel.findAll()).length).toBe(3);
        await expect(UserModel.findAll()).rejects.toThrow(/superadmin sin tenant/);
        await expect(ErrorLogModel.update({ status: "resolved" }, { where: {} })).rejects.toThrow(
          /superadmin sin tenant/,
        );
        const [users] = await sequelize.query(`SELECT 1 FROM "User"`, { transaction });
        expect(users).toHaveLength(0);
        const [tenants] = await sequelize.query(`SELECT 1 FROM "Tenant"`, { transaction });
        expect(tenants.length).toBeGreaterThanOrEqual(2);
      });
    });

    it("superadmin: solo sus propias filas de User y RefreshToken (guard y RLS)", async () => {
      await withSuperadminContext(
        sequelize,
        async ({ transaction }) => {
          const own = await UserModel.findOne({ where: { id: seed.superadminId } });
          expect(own?.email).toBe(seed.superadminEmail);
          await expect(UserModel.findOne({ where: { id: seed.a.ownerId } })).rejects.toThrow(
            /superadmin sin tenant/,
          );
          await expect(UserModel.findAll()).rejects.toThrow(/superadmin sin tenant/);
          await expect(UserModel.findAll({ where: { tenantId: seed.a.id } })).rejects.toThrow(
            /superadmin sin tenant/,
          );
          // Aunque se esquive el guard, RLS no deja ver a los usuarios de los tenants.
          const users = await selectRows<{ id: string }>(sequelize, `SELECT "id" FROM "User"`, {
            transaction,
          });
          expect(users.map((row) => row.id)).toEqual([seed.superadminId]);

          const [updated] = await UserModel.update(
            { name: "Root Renombrado" },
            { where: { id: seed.superadminId } },
          );
          expect(updated).toBe(1);
          await expect(
            UserModel.update({ name: "x" }, { where: { id: seed.a.ownerId } }),
          ).rejects.toThrow(/superadmin sin tenant/);
          await expect(
            UserModel.create({
              tenantId: null,
              role: "superadmin",
              email: "otro-root@example.com",
              emailNorm: "otro-root@example.com",
              name: "Otro",
              passwordHash: "h",
              totpSecretEnc: "enc",
            }),
          ).rejects.toThrow(/superadmin sin tenant/);
          await expect(UserModel.destroy({ where: { id: seed.superadminId } })).rejects.toThrow(
            /superadmin sin tenant/,
          );

          const tokens = await RefreshTokenModel.findAll({ where: { userId: seed.superadminId } });
          expect(tokens.map((token) => token.tokenHash)).toEqual([seed.superadminRefreshHash]);
          await expect(
            RefreshTokenModel.findAll({ where: { userId: seed.a.ownerId } }),
          ).rejects.toThrow(/superadmin sin tenant/);
          const rotated = await RefreshTokenModel.create({
            userId: seed.superadminId,
            tenantId: null,
            tokenHash: "rt-root-rotado",
            familyId: "44444444-4444-4444-8444-444444444444",
            expiresAt: new Date("2027-01-01T00:00:00Z"),
          });
          expect(rotated.tenantId).toBeNull();
          await expect(
            RefreshTokenModel.create({
              userId: seed.a.ownerId,
              tenantId: seed.a.id,
              tokenHash: "rt-ajeno",
              familyId: "55555555-5555-4555-8555-555555555555",
              expiresAt: new Date("2027-01-01T00:00:00Z"),
            }),
          ).rejects.toThrow(/superadmin sin tenant/);
          const [revoked] = await RefreshTokenModel.update(
            { revokedAt: new Date() },
            { where: { userId: seed.superadminId, id: tokens[0]!.id } },
          );
          expect(revoked).toBe(1);
        },
        { userId: seed.superadminId },
      );
    });

    it("superadmin sin app.user_id no accede ni a sus propias filas", async () => {
      await withSuperadminContext(sequelize, async ({ transaction }) => {
        await expect(UserModel.findOne({ where: { id: seed.superadminId } })).rejects.toThrow(
          /superadmin sin tenant/,
        );
        const users = await selectRows(sequelize, `SELECT 1 FROM "User"`, { transaction });
        expect(users).toHaveLength(0);
      });
    });

    it("superadmin: con auditTenantId solo escribe AuditLog (de ese tenant o sin tenant); no lee ni escribe usuarios del tenant", async () => {
      await withSuperadminContext(
        sequelize,
        async ({ transaction }) => {
          const audit = (tenantId: string | null) =>
            AuditLogModel.create({
              tenantId,
              userId: seed.superadminId,
              entity: "Tenant",
              entityId: seed.a.id,
              action: "update",
              before: null,
              after: null,
            });
          expect((await audit(seed.a.id)).tenantId).toBe(seed.a.id);
          expect((await audit(null)).tenantId).toBeNull();
          await expect(audit(seed.b.id)).rejects.toThrow(/superadmin sin tenant/);

          // Con un tenant en el contexto de auditoria sigue sin ver sus datos.
          await expect(UserModel.count({ where: { tenantId: seed.a.id } })).rejects.toThrow(
            /superadmin sin tenant/,
          );
          for (const table of ["User", "RefreshToken", "Invitation", "PasswordResetToken"]) {
            const rows = await selectRows<{ tenantId: string | null }>(
              sequelize,
              `SELECT "tenantId" FROM "${table}" WHERE "tenantId" IS NOT NULL`,
              { transaction },
            );
            expect(rows, table).toHaveLength(0);
          }
          const logs = await AuditLogModel.findAll();
          expect(logs.length).toBeGreaterThanOrEqual(4);
          await expect(AuditLogModel.update({ action: "x" }, { where: {} })).rejects.toThrow(
            /superadmin sin tenant/,
          );
          await expect(AuditLogModel.destroy({ where: {} })).rejects.toThrow(
            /superadmin sin tenant/,
          );
        },
        { userId: seed.superadminId, auditTenantId: seed.a.id },
      );
    });

    it("superadmin sin auditTenantId no puede registrar auditoria de un tenant", async () => {
      await withSuperadminContext(sequelize, async () => {
        await expect(
          AuditLogModel.create({
            tenantId: seed.a.id,
            userId: null,
            entity: "Tenant",
            entityId: seed.a.id,
            action: "update",
            before: null,
            after: null,
          }),
        ).rejects.toThrow(/superadmin sin tenant/);
      });
    });

    it("las opciones del superadmin y del tenant no se mezclan", async () => {
      await expect(
        openContext(sequelize, { kind: "tenant", tenantId: seed.a.id, auditTenantId: seed.a.id }),
      ).rejects.toThrow(TenancyError);
      await expect(
        openContext(sequelize, { kind: "superadmin", tenantId: seed.a.id }),
      ).rejects.toThrow(/Solo el contexto de tenant fija app.tenant_id/);
      await expect(
        openContext(sequelize, { kind: "system", userId: seed.a.ownerId }),
      ).rejects.toThrow(TenancyError);
      await expect(openContext(sequelize, { kind: "tenant" })).rejects.toThrow(TenancyError);
    });

    it("system inserta eventos sin tenant (sin leerlos) y nada mas", async () => {
      await withSystemContext(sequelize, async ({ transaction }) => {
        await ErrorLogModel.create(
          {
            fingerprint: "fp-system-global",
            source: "api",
            errorType: "Error",
            message: "evento global",
            stack: null,
            route: null,
            method: null,
            tenantId: null,
            userId: null,
            browser: null,
            release: null,
          },
          { returning: false },
        );
        await OutboxJobModel.create(
          { tenantId: null, type: "admin_alert", idempotencyKey: "system-global", payload: {} },
          { returning: false },
        );
        // No lee filas sin tenant ni de ningun tenant.
        await expect(ErrorLogModel.findAll({ where: {} })).rejects.toThrow(/system/);
        const rows = await selectRows(sequelize, `SELECT 1 FROM "ErrorLog"`, { transaction });
        expect(rows).toHaveLength(0);
        // Ni inserta filas de un tenant ni toca tablas sin permiso de insercion nula.
        await expect(
          OutboxJobModel.create(
            { tenantId: seed.a.id, type: "revalidate", idempotencyKey: "system-a", payload: {} },
            { returning: false },
          ),
        ).rejects.toThrow(/system/);
        await expect(
          UserModel.create({
            tenantId: null,
            role: "agent",
            email: "s@example.com",
            emailNorm: "s@example.com",
            name: "S",
            passwordHash: "h",
            totpSecretEnc: null,
          }),
        ).rejects.toThrow(/system/);
        await expect(
          OutboxJobModel.update({ status: "done" }, { where: { id: seed.a.outboxId } }),
        ).rejects.toThrow(/system/);
      });
      const { rows } = await migrator.query(
        `SELECT 1 FROM "ErrorLog" WHERE "fingerprint" = 'fp-system-global' AND "tenantId" IS NULL`,
      );
      expect(rows).toHaveLength(1);
    });
  });

  describe("SEC-12 · job system que procesa el tenant A", () => {
    it("lista tenants como system y trabaja una transaccion por tenant: A cambia, B no", async () => {
      const tenantIds = await withSystemContext(sequelize, async () =>
        (await TenantModel.findAll({ attributes: ["id"] })).map((tenant) => tenant.id),
      );
      expect(tenantIds).toEqual(expect.arrayContaining([seed.a.id, seed.b.id]));

      const seenByTenant: Record<string, string[]> = {};
      // El job procesa solo A, con datos de B presentes.
      await withTenantContext(sequelize, seed.a.id, async ({ transaction }) => {
        const pending = await OutboxJobModel.findAll({
          where: { tenantId: seed.a.id, status: "pending" },
        });
        expect(pending.map((job) => job.id)).toEqual([seed.a.outboxId]);
        for (const job of pending) await job.update({ status: "done" });

        const visible = await selectRows<{ tenantId: string }>(
          sequelize,
          `SELECT DISTINCT "tenantId" FROM "OutboxJob"`,
          { transaction },
        );
        seenByTenant[seed.a.id] = visible.map((row) => row.tenantId);

        // Lectura y escritura de filas de B desde la transaccion de A: no las ve, no las modifica.
        const bRows = await selectRows(
          sequelize,
          `SELECT * FROM "OutboxJob" WHERE "tenantId" = $1`,
          {
            bind: [seed.b.id],
            transaction,
          },
        );
        expect(bRows).toHaveLength(0);
        const touched = await execRowCount(
          sequelize,
          `UPDATE "OutboxJob" SET "status" = 'failed' WHERE "tenantId" = $1`,
          { bind: [seed.b.id], transaction },
        );
        expect(touched).toBe(0);
      });
      expect(seenByTenant[seed.a.id]).toEqual([seed.a.id]);

      const { rows } = await migrator.query<{ id: string; status: string; attempts: number }>(
        `SELECT "id","status","attempts" FROM "OutboxJob" WHERE "id" = ANY($1::uuid[])`,
        [[seed.a.outboxId, seed.b.outboxId]],
      );
      const byId = Object.fromEntries(rows.map((row) => [row.id, row]));
      expect(byId[seed.a.outboxId]?.status).toBe("done");
      expect(byId[seed.b.outboxId]).toMatchObject({ status: "pending", attempts: 0 });
    });

    it("cada tenant solo ve sus propias filas en cada tabla, uno por transaccion", async () => {
      for (const tenant of [seed.a, seed.b]) {
        await withTenantContext(sequelize, tenant.id, async ({ transaction }) => {
          for (const table of [
            "User",
            "RefreshToken",
            "Invitation",
            "PasswordResetToken",
            "AuditLog",
            "ErrorLog",
            "OutboxJob",
          ]) {
            const rows = await selectRows<{ tenantId: string }>(
              sequelize,
              `SELECT DISTINCT "tenantId" FROM "${table}"`,
              { transaction },
            );
            expect(
              rows.map((row) => row.tenantId),
              table,
            ).toEqual([tenant.id]);
          }
        });
      }
    });

    it("un job de A no puede escribir en B aunque conozca su id", async () => {
      await withTenantContext(sequelize, seed.a.id, async ({ transaction }) => {
        await expect(
          sequelize.query(
            `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey") VALUES ($1,'email','a-a-b')`,
            {
              bind: [seed.b.id],
              transaction,
            },
          ),
        ).rejects.toThrow(/row-level security/);
      });
    });
  });

  describe("SET LOCAL no se filtra entre transacciones del pool", () => {
    it("con una sola conexion en el pool, la transaccion siguiente no hereda tenant ni rol", async () => {
      const single = createSequelize(pg.appUri, { poolMax: 1 });
      try {
        const settings = async () => {
          const rows = await selectRows<{
            pid: number;
            tenant: string | null;
            role: string | null;
          }>(
            single,
            `SELECT pg_backend_pid() AS pid, current_setting('app.tenant_id', true) AS tenant,
                    current_setting('app.role', true) AS role`,
          );
          return rows[0]!;
        };
        const inside = await withTenantContext(single, seed.a.id, async ({ transaction }) => {
          const rows = await selectRows<{ pid: number; tenant: string; role: string }>(
            single,
            `SELECT pg_backend_pid() AS pid, current_setting('app.tenant_id') AS tenant, current_setting('app.role') AS role`,
            { transaction },
          );
          return rows[0]!;
        });
        expect(inside.tenant).toBe(seed.a.id);

        const after = await settings();
        expect(after.pid).toBe(inside.pid);
        expect(after.tenant ?? "").toBe("");
        expect(after.role ?? "").toBe("");

        const superInside = await withSuperadminContext(single, async ({ transaction }) => {
          const rows = await selectRows<{ role: string }>(
            single,
            `SELECT current_setting('app.role') AS role`,
            { transaction },
          );
          return rows[0]!.role;
        });
        expect(superInside).toBe("superadmin");
        expect((await settings()).role ?? "").toBe("");

        // Tambien tras un rollback por error.
        await expect(
          withTenantContext(single, seed.b.id, async () => {
            throw new Error("falla del job");
          }),
        ).rejects.toThrow("falla del job");
        expect((await settings()).tenant ?? "").toBe("");
      } finally {
        await single.close();
      }
    });

    it("si la funcion lanza, se hace rollback: no queda nada escrito", async () => {
      await expect(
        asA(async () => {
          await OutboxJobModel.create({
            tenantId: seed.a.id,
            type: "revalidate",
            idempotencyKey: "rollback-probe",
            payload: {},
          });
          throw new Error("falla");
        }),
      ).rejects.toThrow("falla");
      const { rows } = await migrator.query(
        `SELECT 1 FROM "OutboxJob" WHERE "idempotencyKey" = 'rollback-probe'`,
      );
      expect(rows).toHaveLength(0);
    });
  });

  describe("middleware de transaccion por request", () => {
    let server: express.Express;

    beforeAll(async () => {
      await migrator.query(`
        CREATE TABLE "DeferredProbe" ("n" int, CONSTRAINT "DeferredProbe_n_key" UNIQUE ("n") DEFERRABLE INITIALLY DEFERRED);
        GRANT SELECT, INSERT, DELETE ON "DeferredProbe" TO app;
      `);

      type TestRequest = Request & { sessionActor?: { tenantId?: string; superadmin?: boolean } };
      server = express();
      server.use(express.json());
      // Simula el middleware de autenticacion: el actor sale de una "sesion" del servidor, no del body.
      server.use((req: TestRequest, _res, next) => {
        const session = req.header("x-test-session");
        if (session === "A") req.sessionActor = { tenantId: seed.a.id };
        if (session === "B") req.sessionActor = { tenantId: seed.b.id };
        if (session === "root") req.sessionActor = { superadmin: true };
        next();
      });
      server.use(
        createTenantTransactionMiddleware({
          sequelize,
          resolveActor: (req: TestRequest) => {
            const actor = req.sessionActor;
            if (!actor) return undefined;
            if (actor.superadmin) return { kind: "superadmin", userId: seed.superadminId };
            return { kind: "tenant", tenantId: actor.tenantId! };
          },
        }),
      );
      server.get("/users", async (_req, res) => {
        const users = await UserModel.findAll({ where: { tenantId: requireTenantId() } });
        res.json({ emails: users.map((user) => user.email).sort() });
      });
      server.get("/users/:id", async (req, res) => {
        const user = await UserModel.findOne({
          where: { id: req.params.id, tenantId: requireTenantId() },
        });
        if (!user) throw new AppError("Recurso no encontrado", 404);
        res.json({ id: user.id });
      });
      // El tenantId del body se ignora: manda el del contexto.
      server.post("/echo", async (req, res) => {
        const users = await UserModel.count({ where: { tenantId: requireTenantId() } });
        res.json({ declared: req.body?.tenantId, effective: requireContext().tenantId, users });
      });
      server.post("/jobs", async (req, res) => {
        await OutboxJobModel.create({
          tenantId: requireTenantId(),
          type: "revalidate",
          idempotencyKey: String(req.body.key),
          payload: {},
        });
        res.status(201).json({ ok: true });
      });
      server.get("/jobs", async (_req, res) => {
        const jobs = await OutboxJobModel.findAll({ where: { tenantId: requireTenantId() } });
        res.json({ keys: jobs.map((job) => job.idempotencyKey).sort() });
      });
      server.post("/jobs-conflict", async (req) => {
        await OutboxJobModel.create({
          tenantId: requireTenantId(),
          type: "revalidate",
          idempotencyKey: String(req.body.key),
          payload: {},
        });
        throw new AppError("Conflicto", 409);
      });
      server.post("/jobs-boom", async (req, res) => {
        await OutboxJobModel.create({
          tenantId: requireTenantId(),
          type: "revalidate",
          idempotencyKey: String(req.body.key),
          payload: {},
        });
        res.status(200);
        throw new Error("boom");
      });
      server.post("/deferred-commit-failure", async (_req, res) => {
        const { transaction } = requireContext();
        await sequelize.query(`INSERT INTO "DeferredProbe" ("n") VALUES (1), (1)`, { transaction });
        res.status(201).json({ ok: true });
      });
      server.get("/unguarded", async (_req, res) => {
        res.json({ users: (await UserModel.findAll()).length });
      });
      server.get("/context", (_req, res) => {
        res.json({ kind: getContext()?.kind, tenantId: getContext()?.tenantId ?? null });
      });
      server.use(createErrorHandler({ nodeEnv: "test" }));
    });

    it("sin actor autenticado responde 401 y no abre transaccion", async () => {
      const res = await request(server).get("/users");
      expect(res.status).toBe(401);
    });

    it("el tenant A lista solo sus usuarios y el B solo los suyos", async () => {
      const a = await request(server).get("/users").set("x-test-session", "A");
      expect(a.status).toBe(200);
      expect(a.body.emails).toEqual([seed.a.ownerEmail, seed.a.agentEmail].sort());
      const b = await request(server).get("/users").set("x-test-session", "B");
      expect(b.body.emails).toEqual([seed.b.ownerEmail, seed.b.agentEmail].sort());
    });

    it("un recurso de otro tenant responde 404 y no filtra datos", async () => {
      const res = await request(server).get(`/users/${seed.b.ownerId}`).set("x-test-session", "A");
      expect(res.status).toBe(404);
      expect(JSON.stringify(res.body)).not.toContain(seed.b.ownerId);
      expect(JSON.stringify(res.body)).not.toContain(seed.b.ownerEmail);
      const own = await request(server).get(`/users/${seed.a.ownerId}`).set("x-test-session", "A");
      expect(own.status).toBe(200);
    });

    it("el tenantId declarado en el body, la URL o los headers se ignora (SEC-02)", async () => {
      const res = await request(server)
        .post(`/echo?tenantId=${seed.b.id}`)
        .set("x-test-session", "A")
        .set("x-tenant-id", seed.b.id)
        .send({ tenantId: seed.b.id });
      expect(res.status).toBe(200);
      expect(res.body.declared).toBe(seed.b.id);
      expect(res.body.effective).toBe(seed.a.id);
      expect(res.body.users).toBe(2);
    });

    it("2xx confirma antes de responder: el request siguiente ya ve el dato", async () => {
      const created = await request(server)
        .post("/jobs")
        .set("x-test-session", "A")
        .send({ key: "mw-ok" });
      expect(created.status).toBe(201);
      const listed = await request(server).get("/jobs").set("x-test-session", "A");
      expect(listed.body.keys).toContain("mw-ok");
      const other = await request(server).get("/jobs").set("x-test-session", "B");
      expect(other.body.keys).not.toContain("mw-ok");
    });

    it("una respuesta 4xx (409) o un error no controlado (500) hace rollback", async () => {
      const conflict = await request(server)
        .post("/jobs-conflict")
        .set("x-test-session", "A")
        .send({ key: "mw-409" });
      expect(conflict.status).toBe(409);
      const boom = await request(server)
        .post("/jobs-boom")
        .set("x-test-session", "A")
        .send({ key: "mw-500" });
      expect(boom.status).toBe(500);
      const { rows } = await migrator.query(
        `SELECT 1 FROM "OutboxJob" WHERE "idempotencyKey" IN ('mw-409','mw-500')`,
      );
      expect(rows).toHaveLength(0);
    });

    it("si el commit falla se responde 500 y no se confirma nada", async () => {
      const res = await request(server).post("/deferred-commit-failure").set("x-test-session", "A");
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ status: "error", message: "Error interno del servidor" });
      const { rows } = await migrator.query(`SELECT 1 FROM "DeferredProbe"`);
      expect(rows).toHaveLength(0);
    });

    it("una consulta sin tenantId dentro del request lanza (500), no devuelve filas", async () => {
      const res = await request(server).get("/unguarded").set("x-test-session", "A");
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain(seed.b.ownerEmail);
    });

    it("el superadmin recibe contexto sin tenant", async () => {
      const res = await request(server).get("/context").set("x-test-session", "root");
      expect(res.body).toEqual({ kind: "superadmin", tenantId: null });
    });

    it("no quedan transacciones abiertas ni contexto colgado tras los requests", async () => {
      expect(getContext()).toBeUndefined();
      const { rows } = await migrator.query(
        `SELECT 1 FROM pg_stat_activity WHERE usename = 'app' AND state = 'idle in transaction'`,
      );
      expect(rows).toHaveLength(0);
    });
  });
});
