import type { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { countRows, expectSqlState, inContext } from "../../test-utils/db-context.js";
import { startPostgres, type TestPostgres } from "../../test-utils/postgres.js";
import { seedTwoTenants, type SeedResult } from "../../test-utils/seed.js";

/**
 * Aislamiento de `Charge` (D43, migracion 055; D20 y su ampliacion): RLS + FORCE, lectura puntual de `system` SOLO por id
 * (`app.charge_id`), escrituras acotadas del contexto de tenant y del superadmin, estados finales inmutables y la exclusividad
 * de `Payment` (suscripcion O cobro del MISMO tenant). Postgres real, rol `app`, dos tenants.
 */
describe("aislamiento · Charge (D43)", () => {
  let pg: TestPostgres;
  let app: Client;
  let migrator: Client;
  let seed: SeedResult;

  beforeAll(async () => {
    pg = await startPostgres();
    migrator = await pg.connect("migrator");
    app = await pg.connect("app");
    seed = await seedTwoTenants(migrator);
  }, 240_000);

  afterAll(async () => {
    await app?.end();
    await migrator?.end();
    await pg?.stop();
  });

  const charges = async (c: Client) =>
    (await c.query<{ id: string; tenantId: string }>(`SELECT "id", "tenantId" FROM "Charge"`)).rows;
  const byCharge = (chargeId: string) => ({ role: "system" as const, chargeId });
  // Un upgrade de B (Base, 111100) a Premium (222200): el plan, el ciclo y el objetivo cuadran con `PlanPrice` y la suscripcion
  // (migracion 057); el monto prorrateado (500) esta entre el minimo cobrable y la diferencia completa de precios.
  const NEW_PRORATION = `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","targetAmount",
      "providerPreferenceId","checkoutUrl","expiresAt")
     VALUES ($1,'proration','pending',$2,'monthly',500,222200,$3,'https://www.mercadopago.com.ar/x',now() + interval '1 day')`;
  const proration = (amount: number, targetAmount: number, planId: string, cycle = "monthly") =>
    `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","targetAmount",
      "providerPreferenceId","checkoutUrl","expiresAt")
     VALUES ('${seed.b.id}','proration','pending','${planId}','${cycle}',${String(amount)},${String(targetAmount)},
       'pref-iso-guard','https://www.mercadopago.com.ar/x',now() + interval '1 day')`;
  const NEW_SETUP_PENDING = `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","priceVariant",
      "providerPreferenceId","checkoutUrl","expiresAt")
     VALUES ($1,'setup','pending',$2,'monthly',1000,'list',$3,'https://www.mercadopago.com.ar/x',now() + interval '1 day')`;

  it("RLS habilitado y FORZADO; el contexto de tenant ve solo SUS cobros; sin contexto, ninguno (SEC-10)", async () => {
    const { rows } = await migrator.query<{ rls: boolean; force: boolean }>(
      `SELECT relrowsecurity AS rls, relforcerowsecurity AS force FROM pg_class WHERE relname = 'Charge'`,
    );
    expect(rows).toEqual([{ rls: true, force: true }]);
    await inContext(app, { tenantId: seed.a.id }, async (c) => {
      expect(await charges(c)).toEqual([{ id: seed.a.chargeId, tenantId: seed.a.id }]);
    });
    await inContext(app, { tenantId: seed.b.id }, async (c) => {
      expect(await charges(c)).toEqual([{ id: seed.b.chargeId, tenantId: seed.b.id }]);
    });
    await inContext(app, null, async (c) => {
      expect(await charges(c)).toEqual([]);
    });
  });

  it("system sin app.charge_id no ve ningun cobro (falla cerrado); con el id de A ve SOLO esa fila; con el de B, solo la de B", async () => {
    await inContext(app, { role: "system" }, async (c) => {
      expect(await charges(c)).toEqual([]);
    });
    await inContext(app, byCharge(seed.a.chargeId), async (c) => {
      expect(await charges(c)).toEqual([{ id: seed.a.chargeId, tenantId: seed.a.id }]);
    });
    await inContext(app, byCharge(seed.b.chargeId), async (c) => {
      expect(await charges(c)).toEqual([{ id: seed.b.chargeId, tenantId: seed.b.id }]);
    });
  });

  it("un id inexistente no devuelve nada; la preferencia del proveedor NO es una clave de busqueda para system", async () => {
    await inContext(app, byCharge("11111111-1111-4111-8111-111111111111"), async (c) => {
      expect(await charges(c)).toEqual([]);
    });
    await inContext(app, byCharge(seed.a.chargeId), async (c) => {
      const { rows } = await c.query(
        `SELECT "id" FROM "Charge" WHERE "providerPreferenceId" = $1`,
        [seed.b.chargePreferenceId],
      );
      expect(rows).toEqual([]);
    });
  });

  it("el id del cobro sin el rol system no concede nada: tenant plano ve solo lo suyo; sin contexto, nada", async () => {
    await inContext(app, { tenantId: seed.a.id, chargeId: seed.b.chargeId }, async (c) => {
      expect((await charges(c)).map((row) => row.tenantId)).toEqual([seed.a.id]);
    });
    await inContext(app, { chargeId: seed.b.chargeId }, async (c) => {
      expect(await charges(c)).toEqual([]);
    });
    // Ni el superadmin hereda el id: ve todo por su propia politica de lectura, nunca por esta.
    await inContext(app, { role: "superadmin", chargeId: seed.b.chargeId }, async (c) => {
      expect((await charges(c)).map((row) => row.tenantId).sort()).toEqual(
        [seed.a.id, seed.b.id].sort(),
      );
    });
  });

  it("con el id del cobro, system NO escribe Charge (UPDATE 0 filas, INSERT y DELETE rechazados) ni ve Payment, Subscription ni nada mas", async () => {
    await inContext(app, byCharge(seed.a.chargeId), async (c) => {
      expect((await c.query(`UPDATE "Charge" SET "updatedAt" = now()`)).rowCount).toBe(0);
      for (const table of ["Payment", "Subscription", "TenantFeature", "Contact", "Lead", "User"]) {
        expect(await countRows(c, table), table).toBe(0);
      }
    });
    await inContext(app, byCharge(seed.a.chargeId), (c) =>
      expectSqlState(c.query(`DELETE FROM "Charge"`), "42501"),
    );
    await inContext(app, byCharge(seed.a.chargeId), (c) =>
      expectSqlState(
        c.query(NEW_PRORATION, [seed.a.id, seed.plans.premium, "pref-system"]),
        "42501",
      ),
    );
  });

  it("el contexto de tenant solo INSERTA un prorrateo pendiente propio: ni configuracion, ni bonificada, ni del tenant ajeno", async () => {
    await inContext(app, { tenantId: seed.b.id }, async (c) => {
      const ok = await c.query(NEW_PRORATION, [seed.b.id, seed.plans.premium, "pref-iso-a"]);
      expect(ok.rowCount).toBe(1);
    });
    await inContext(app, { tenantId: seed.a.id }, (c) =>
      expectSqlState(
        c.query(NEW_PRORATION, [seed.b.id, seed.plans.premium, "pref-iso-x"]),
        "42501",
      ),
    );
    await inContext(app, { tenantId: seed.a.id }, (c) =>
      expectSqlState(
        c.query(
          `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","priceVariant","waivedReason")
           VALUES ($1,'setup','waived',$2,'monthly',0,'list','me lo bonifico yo')`,
          [seed.a.id, seed.plans.premium],
        ),
        "42501",
      ),
    );
    await inContext(app, { tenantId: seed.a.id }, (c) =>
      expectSqlState(
        c.query(NEW_SETUP_PENDING, [seed.a.id, seed.plans.premium, "pref-iso-s"]),
        "42501",
      ),
    );
  });

  it("el tenant no puede dejar su cobro waived, ni cambiar su monto, plan, link o vencimiento; un cobro cerrado no se reabre ni se borra", async () => {
    await migrator.query(NEW_PRORATION, [seed.b.id, seed.plans.premium, "pref-iso-edit"]);
    try {
      await inContext(app, { tenantId: seed.b.id }, (c) =>
        expectSqlState(
          c.query(
            `UPDATE "Charge" SET "status" = 'waived', "waivedReason" = 'gratis' WHERE "providerPreferenceId" = 'pref-iso-edit'`,
          ),
          "42501",
        ),
      );
      for (const set of [
        `"amount" = 1`,
        `"planId" = '${seed.plans.base}'`,
        `"checkoutUrl" = 'https://www.mercadopago.com.ar/otro'`,
        `"expiresAt" = now() + interval '30 days'`,
        `"billingCycle" = 'annual'`,
        `"targetAmount" = 1`,
      ]) {
        await inContext(app, { tenantId: seed.b.id }, (c) =>
          expectSqlState(
            c.query(`UPDATE "Charge" SET ${set} WHERE "providerPreferenceId" = 'pref-iso-edit'`),
            "42501",
          ),
        );
      }
      // Estado final: no se reabre ni se borra.
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(
          c.query(`UPDATE "Charge" SET "status" = 'pending', "paidAt" = NULL WHERE "id" = $1`, [
            seed.a.chargeId,
          ]),
          "42501",
        ),
      );
      await inContext(app, { tenantId: seed.a.id }, (c) =>
        expectSqlState(c.query(`DELETE FROM "Charge"`), "42501"),
      );
      // Pasa a paid solo con un pago aprobado del mismo monto (lo inserta el webhook antes, en el contexto del tenant).
      await inContext(app, { tenantId: seed.b.id, paymentWriter: true }, async (c) => {
        await c.query(
          `INSERT INTO "Payment" ("tenantId","chargeId","providerPaymentId","status","amount","appliedKey")
           SELECT "tenantId","id",'mp-iso-edit','approved',500,'mp-iso-edit:approved'
             FROM "Charge" WHERE "providerPreferenceId" = 'pref-iso-edit'`,
        );
        const paid = await c.query(
          `UPDATE "Charge" SET "status" = 'paid', "paidAt" = now() WHERE "providerPreferenceId" = 'pref-iso-edit'`,
        );
        expect(paid.rowCount).toBe(1);
      });
      // Un tenant no toca el cobro de otro.
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        const other = await c.query(`UPDATE "Charge" SET "updatedAt" = now() WHERE "id" = $1`, [
          seed.b.chargeId,
        ]);
        expect(other.rowCount).toBe(0);
      });
    } finally {
      await migrator.query(`DELETE FROM "Charge" WHERE "providerPreferenceId" = 'pref-iso-edit'`);
    }
  });

  it("el superadmin LEE todos los cobros; escribe SOLO configuracion (INSERT pending o waived; UPDATE de un pending a canceled o waived)", async () => {
    await inContext(app, { role: "superadmin" }, async (c) => {
      expect((await charges(c)).map((row) => row.tenantId).sort()).toEqual(
        [seed.a.id, seed.b.id].sort(),
      );
    });
    try {
      // Cierra la configuracion de B para poder crear un pendiente (la sembrada esta paid).
      await migrator.query(`DELETE FROM "Charge" WHERE "id" = $1`, [seed.b.chargeId]);
      await inContext(app, { role: "superadmin" }, async (c) => {
        expect(
          (await c.query(NEW_SETUP_PENDING, [seed.b.id, seed.plans.base, "pref-iso-su"])).rowCount,
        ).toBe(1);
      });
      // Un prorrateo, o un cobro `paid`, no los crea el superadmin.
      await inContext(app, { role: "superadmin" }, (c) =>
        expectSqlState(
          c.query(NEW_PRORATION, [seed.b.id, seed.plans.premium, "pref-iso-su2"]),
          "42501",
        ),
      );
      await inContext(app, { role: "superadmin" }, (c) =>
        expectSqlState(
          c.query(
            `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","priceVariant","paidAt")
             VALUES ($1,'setup','paid',$2,'monthly',1,'list',now())`,
            [seed.b.id, seed.plans.base],
          ),
          "42501",
        ),
      );
      // `inContext` termina en ROLLBACK: el pendiente que usan los UPDATE de abajo se siembra aparte.
      await migrator.query(NEW_SETUP_PENDING, [seed.b.id, seed.plans.base, "pref-iso-su"]);
      // UPDATE: solo status/canceledAt/waivedReason/updatedAt de un pending de configuracion.
      await inContext(app, { role: "superadmin" }, (c) =>
        expectSqlState(
          c.query(`UPDATE "Charge" SET "amount" = 1 WHERE "providerPreferenceId" = 'pref-iso-su'`),
          "42501",
        ),
      );
      await inContext(app, { role: "superadmin" }, (c) =>
        expectSqlState(
          c.query(
            `UPDATE "Charge" SET "status" = 'paid', "paidAt" = now() WHERE "providerPreferenceId" = 'pref-iso-su'`,
          ),
          "42501",
        ),
      );
      await inContext(app, { role: "superadmin" }, async (c) => {
        const canceled = await c.query(
          `UPDATE "Charge" SET "status" = 'canceled', "canceledAt" = now() WHERE "providerPreferenceId" = 'pref-iso-su'`,
        );
        expect(canceled.rowCount).toBe(1);
      });
      // Nunca DELETE ni un cobro ya cerrado (la configuracion pagada de A no se toca).
      await inContext(app, { role: "superadmin" }, (c) =>
        expectSqlState(c.query(`DELETE FROM "Charge"`), "42501"),
      );
      await inContext(app, { role: "superadmin" }, async (c) => {
        const closed = await c.query(`UPDATE "Charge" SET "updatedAt" = now() WHERE "id" = $1`, [
          seed.a.chargeId,
        ]);
        expect(closed.rowCount).toBe(0);
      });
    } finally {
      await migrator.query(`DELETE FROM "Charge" WHERE "providerPreferenceId" LIKE 'pref-iso-su%'`);
      await migrator.query(
        `INSERT INTO "Charge" ("id","tenantId","kind","status","planId","billingCycle","amount","priceVariant",
           "providerPreferenceId","checkoutUrl","expiresAt","paidAt")
         VALUES ($1,$2,'setup','paid',$3,'monthly',1000,'list',$4,'https://www.mercadopago.com.ar/x',now(),now())
         ON CONFLICT DO NOTHING`,
        [seed.b.chargeId, seed.b.id, seed.plans.base, seed.b.chargePreferenceId],
      );
    }
  });

  it("el contexto de tenant NO puede pasar su cobro pending a paid sin un Payment aprobado, no retenido y del mismo monto (migracion 057)", async () => {
    await migrator.query(NEW_PRORATION, [seed.b.id, seed.plans.premium, "pref-iso-paid"]);
    const toPaid = `UPDATE "Charge" SET "status" = 'paid', "paidAt" = now() WHERE "providerPreferenceId" = 'pref-iso-paid'`;
    const payment = (status: string, amount: number, key: string, id: string) =>
      `INSERT INTO "Payment" ("tenantId","chargeId","providerPaymentId","status","amount","appliedKey")
       SELECT "tenantId","id",'${id}','${status}',${String(amount)},'${key}'
         FROM "Charge" WHERE "providerPreferenceId" = 'pref-iso-paid'`;
    try {
      // Sin ningun pago.
      await inContext(app, { tenantId: seed.b.id }, (c) =>
        expectSqlState(c.query(toPaid), "42501"),
      );
      // Con pagos que NO sirven: pendiente, rechazado, aprobado por otro monto, aprobado pero retenido.
      for (const [index, [status, amount, key]] of (
        [
          ["pending", 500, "k1"],
          ["rejected", 500, "k2"],
          ["approved", 499, "k3:approved"],
          ["approved", 500, "k4:approved:held"],
        ] as const
      ).entries()) {
        await inContext(app, { tenantId: seed.b.id, paymentWriter: true }, async (c) => {
          await c.query(payment(status, amount, key, `mp-iso-bad-${String(index)}`));
          await expectSqlState(c.query(toPaid), "42501");
        });
      }
      // El aprobado de OTRO cobro del mismo tenant tampoco vale (el seed de A no se ve ni se puede colgar).
      await inContext(app, { tenantId: seed.b.id, paymentWriter: true }, async (c) => {
        await c.query(
          `INSERT INTO "Payment" ("tenantId","chargeId","providerPaymentId","status","amount","appliedKey")
           VALUES ($1,$2,'mp-iso-otro','approved',500,'mp-iso-otro:approved')`,
          [seed.b.id, seed.b.chargeId],
        );
        await expectSqlState(c.query(toPaid), "42501");
      });
      // Con el pago aprobado, del mismo monto y no retenido, si.
      await inContext(app, { tenantId: seed.b.id, paymentWriter: true }, async (c) => {
        await c.query(payment("approved", 500, "ok:approved", "mp-iso-ok-paid"));
        expect((await c.query(toPaid)).rowCount).toBe(1);
      });
      // Ni el superadmin ni otro tenant lo pasan a paid.
      await inContext(app, { role: "superadmin" }, async (c) => {
        expect((await c.query(toPaid)).rowCount).toBe(0); // el prorrateo no es suyo (D26): ni lo ve para actualizar
      });
      await inContext(app, { tenantId: seed.a.id }, async (c) => {
        expect((await c.query(toPaid)).rowCount).toBe(0);
      });
    } finally {
      await migrator.query(`DELETE FROM "Payment" WHERE "providerPaymentId" LIKE 'mp-iso-%'`);
      await migrator.query(`DELETE FROM "Charge" WHERE "providerPreferenceId" = 'pref-iso-paid'`);
    }
  });

  it("el contexto de tenant NO inserta un prorrateo con un monto, plan o ciclo arbitrarios: debe cuadrar con PlanPrice y su suscripcion (migracion 057)", async () => {
    const insert = (sql: string) => (c: Client) => expectSqlState(c.query(sql), "42501");
    // B (Base, 111100, mensual) pasa a Premium (222200 mensual): el unico caso valido es 100 <= monto <= 111100.
    await inContext(app, { tenantId: seed.b.id }, async (c) => {
      expect((await c.query(proration(500, 222_200, seed.plans.premium))).rowCount).toBe(1);
    });
    await inContext(app, { tenantId: seed.b.id }, async (c) => {
      expect((await c.query(proration(111_100, 222_200, seed.plans.premium))).rowCount).toBe(1);
    });
    for (const [label, sql] of [
      [
        "monto por encima de la diferencia de precios",
        proration(111_101, 222_200, seed.plans.premium),
      ],
      ["monto bajo el minimo cobrable", proration(99, 222_200, seed.plans.premium)],
      ["objetivo distinto del precio de lista", proration(500, 1_000, seed.plans.premium)],
      ["el mismo plan que ya tiene", proration(500, 111_100, seed.plans.base)],
      [
        "otro ciclo que el de la suscripcion",
        proration(500, 222_200 * 12, seed.plans.premium, "annual"),
      ],
      [
        "un plan sin precio en PlanPrice",
        proration(500, 222_200, "11111111-1111-4111-8111-111111111111"),
      ],
    ] as const) {
      await inContext(app, { tenantId: seed.b.id }, async (c) => {
        await insert(sql)(c);
      }).catch((error: unknown) => {
        throw new Error(`${label}: ${String(error)}`);
      });
    }
    // Premium (A) no "sube" a Premium: el plan debe ser distinto del vigente.
    await inContext(app, { tenantId: seed.a.id }, (c) =>
      expectSqlState(
        c.query(NEW_PRORATION, [seed.a.id, seed.plans.premium, "pref-iso-same"]),
        "42501",
      ),
    );
  });

  it("una request de tenant (sin app.payment_writer) NO inserta ni modifica un Payment: no puede inventar un pago aprobado ni pasar un cobro a paid (migracion 059)", async () => {
    await migrator.query(NEW_PRORATION, [seed.b.id, seed.plans.premium, "pref-iso-forge"]);
    try {
      const [{ id: chargeId }] = (
        await migrator.query<{ id: string }>(
          `SELECT "id" FROM "Charge" WHERE "providerPreferenceId" = 'pref-iso-forge'`,
        )
      ).rows as [{ id: string }];
      const forged = (status: string) =>
        `INSERT INTO "Payment" ("tenantId","chargeId","providerPaymentId","status","amount","appliedKey")
         VALUES ('${seed.b.id}','${chargeId}','mp-iso-forged','${status}',500,'mp-iso-forged:${status}')`;
      // El contexto de un request (tenant plano): INSERT rechazado, sea cual sea el estado.
      for (const status of ["approved", "pending", "refunded"]) {
        await inContext(app, { tenantId: seed.b.id }, (c) =>
          expectSqlState(c.query(forged(status)), "42501"),
        );
      }
      // Sin pago no hay `paid`: el cobro sigue pendiente aunque lo intente en el mismo request.
      await inContext(app, { tenantId: seed.b.id }, async (c) => {
        await expectSqlState(c.query(forged("approved")), "42501");
      });
      await inContext(app, { tenantId: seed.b.id }, (c) =>
        expectSqlState(
          c.query(
            `UPDATE "Charge" SET "status" = 'paid', "paidAt" = now() WHERE "providerPreferenceId" = 'pref-iso-forge'`,
          ),
          "42501",
        ),
      );
      // UPDATE de estado, `appliedKey` o monto de un pago propio: 0 filas (la politica no lo deja ver para escribir).
      await inContext(app, { tenantId: seed.b.id }, async (c) => {
        for (const set of [`"status" = 'refunded'`, `"appliedKey" = 'otra'`, `"amount" = 1`]) {
          const res = await c.query(`UPDATE "Payment" SET ${set} WHERE "id" = $1`, [
            seed.b.paymentId,
          ]);
          expect(res.rowCount, set).toBe(0);
        }
        // Lee lo suyo (SELECT intacto).
        expect(await countRows(c, "Payment")).toBe(1);
      });
      // system y superadmin tampoco escriben pagos, ni con la variable.
      for (const role of ["system", "superadmin"] as const) {
        await inContext(app, { role, paymentWriter: true }, async (c) => {
          await expectSqlState(c.query(forged("approved")), "42501");
        });
      }
      // Quien aplica pagos (webhook y cron) si, y solo en SU tenant.
      await inContext(app, { tenantId: seed.b.id, paymentWriter: true }, async (c) => {
        expect((await c.query(forged("approved"))).rowCount).toBe(1);
      });
      await inContext(app, { tenantId: seed.a.id, paymentWriter: true }, (c) =>
        expectSqlState(c.query(forged("approved")), "42501"),
      );
    } finally {
      await migrator.query(`DELETE FROM "Payment" WHERE "providerPaymentId" = 'mp-iso-forged'`);
      await migrator.query(`DELETE FROM "Charge" WHERE "providerPreferenceId" = 'pref-iso-forge'`);
    }
  });

  it("un Payment pertenece a una suscripcion O a un cobro del MISMO tenant (CHECK y FK compuesta)", async () => {
    await inContext(app, { tenantId: seed.a.id, paymentWriter: true }, (c) =>
      expectSqlState(
        c.query(
          `INSERT INTO "Payment" ("tenantId","chargeId","providerPaymentId","status","amount","appliedKey")
           VALUES ($1,$2,'mp-iso-cross','approved',1,'k')`,
          [seed.a.id, seed.b.chargeId],
        ),
        "23503",
      ),
    );
    await inContext(app, { tenantId: seed.a.id, paymentWriter: true }, (c) =>
      expectSqlState(
        c.query(
          `INSERT INTO "Payment" ("tenantId","subscriptionId","chargeId","providerPaymentId","status","amount","appliedKey")
           VALUES ($1,$2,$3,'mp-iso-both','approved',1,'k')`,
          [seed.a.id, seed.a.subscriptionId, seed.a.chargeId],
        ),
        "23514",
      ),
    );
    await inContext(app, { tenantId: seed.a.id, paymentWriter: true }, (c) =>
      expectSqlState(
        c.query(
          `INSERT INTO "Payment" ("tenantId","providerPaymentId","status","amount","appliedKey")
           VALUES ($1,'mp-iso-none','approved',1,'k')`,
          [seed.a.id],
        ),
        "23514",
      ),
    );
    await inContext(app, { tenantId: seed.a.id, paymentWriter: true }, async (c) => {
      const ok = await c.query(
        `INSERT INTO "Payment" ("tenantId","chargeId","providerPaymentId","status","amount","appliedKey")
         VALUES ($1,$2,'mp-iso-ok','approved',1,'k')`,
        [seed.a.id, seed.a.chargeId],
      );
      expect(ok.rowCount).toBe(1);
    });
  });

  it("un solo cobro de configuracion pendiente, un solo prorrateo pendiente y una sola configuracion cerrada por tenant", async () => {
    await expect(
      migrator.query(
        `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","priceVariant","waivedReason")
         VALUES ($1,'setup','waived',$2,'monthly',0,'list','otra')`,
        [seed.a.id, seed.plans.base],
      ),
    ).rejects.toMatchObject({ code: "23505" });
    await migrator.query(NEW_PRORATION, [seed.a.id, seed.plans.premium, "pref-iso-one"]);
    try {
      await expect(
        migrator.query(NEW_PRORATION, [seed.a.id, seed.plans.premium, "pref-iso-two"]),
      ).rejects.toMatchObject({ code: "23505" });
    } finally {
      await migrator.query(`DELETE FROM "Charge" WHERE "providerPreferenceId" = 'pref-iso-one'`);
    }
  });

  it("los CHECK de coherencia: estado <-> fechas, variante solo de la configuracion, link https y ciclo valido", async () => {
    const bad = (sql: string, params: unknown[]) =>
      expect(migrator.query(sql, params)).rejects.toMatchObject({ code: "23514" });
    // paid sin paidAt; canceled sin canceledAt; waived sin motivo; pending sin link; proration con variante; setup sin variante.
    await bad(
      `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","priceVariant")
       VALUES ($1,'setup','paid',$2,'monthly',1,'list')`,
      [seed.b.id, seed.plans.base],
    );
    await bad(
      `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","priceVariant")
       VALUES ($1,'setup','canceled',$2,'monthly',1,'list')`,
      [seed.b.id, seed.plans.base],
    );
    await bad(
      `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","priceVariant")
       VALUES ($1,'setup','waived',$2,'monthly',1,'list')`,
      [seed.b.id, seed.plans.base],
    );
    await bad(
      `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","priceVariant")
       VALUES ($1,'setup','pending',$2,'monthly',1,'list')`,
      [seed.b.id, seed.plans.base],
    );
    await bad(
      `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","priceVariant","targetAmount",
         "providerPreferenceId","checkoutUrl","expiresAt")
       VALUES ($1,'proration','pending',$2,'monthly',1,'list',5,'p-x','https://www.mercadopago.com.ar/x',now())`,
      [seed.b.id, seed.plans.base],
    );
    await bad(
      `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount")
       VALUES ($1,'setup','expired',$2,'monthly',1)`,
      [seed.b.id, seed.plans.base],
    );
    await bad(
      `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","priceVariant",
         "providerPreferenceId","checkoutUrl","expiresAt")
       VALUES ($1,'setup','pending',$2,'monthly',1,'list','p-y','http://www.mercadopago.com.ar/x',now())`,
      [seed.b.id, seed.plans.base],
    );
    await bad(
      `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","priceVariant","waivedReason")
       VALUES ($1,'setup','waived',$2,'weekly',1,'list','motivo')`,
      [seed.b.id, seed.plans.base],
    );
    await bad(
      `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","priceVariant","waivedReason")
       VALUES ($1,'setup','waived',$2,'monthly',1000000001,'list','motivo')`,
      [seed.b.id, seed.plans.base],
    );
  });

  it("PlanPrice es un catalogo global de solo lectura para app (como Plan): nadie del tenant lo modifica", async () => {
    await inContext(app, { tenantId: seed.a.id }, async (c) => {
      expect(await countRows(c, "PlanPrice")).toBeGreaterThan(0);
    });
    await inContext(app, { tenantId: seed.a.id }, (c) =>
      expectSqlState(c.query(`UPDATE "PlanPrice" SET "amount" = 1`), "42501"),
    );
    await inContext(app, { tenantId: seed.a.id }, (c) =>
      expectSqlState(c.query(`DELETE FROM "PlanPrice"`), "42501"),
    );
    await inContext(app, { role: "superadmin" }, (c) =>
      expectSqlState(c.query(`UPDATE "PlanPrice" SET "amount" = 1`), "42501"),
    );
  });
});
