import { signMercadoPagoWebhook } from "../../../src/integrations/mercadopago/index.js";
import type { IsolationWorld } from "../../../test-utils/isolation-world.js";
import { diffSnapshots, snapshotTenant } from "../../../test-utils/isolation-world.js";
import type { AdminCase, CustomCase, PanelCase, RouteCase } from "../engine/cases.js";
import { tenantMarkers } from "../engine/routes-engine.js";
import request from "supertest";

/**
 * FACTURACION (M8-03): SEC-01 con las rutas REALES de P8 y el webhook de Mercado Pago (SEC-03).
 *  - `GET /billing/subscription` y `/billing/payments` listan SOLO lo del tenant de la sesion: el estado de A trae su plan
 *    y su pago, y ninguna respuesta contiene un id de suscripcion, de pago o del proveedor de B.
 *  - `GET /billing/plans` es el catalogo global (el mismo para todos): sin datos de ningun tenant.
 *  - `POST /billing/checkout` opera sobre la suscripcion del tenant de la sesion; B no cambia.
 *  - `POST /webhooks/mercadopago` (publico, sin sesion ni firma del sitio): sin la firma de Mercado Pago, 4xx (caso generico
 *    del motor) y, con firma valida, el pago de A cambia SOLO a A (caso propio).
 * El comportamiento fino (idempotencia, estados, referencia cruzada) esta en `billing-webhook.int.test.ts`.
 */
const webhookCase: CustomCase = {
  kind: "custom",
  covers: ["SEC-03", "SEC-09"],
  async run(world: IsolationWorld, route) {
    const out: string[] = [];
    const key = `${route.method.toUpperCase()} ${route.path}`;
    const { provider, webhookSecret } = world.billing;
    const send = (
      dataId: string,
      options: { secret?: string | null; requestId?: string } = {},
    ): request.Test => {
      const requestId = options.requestId ?? "req-iso-1";
      const ts = String(Math.floor(world.clock.now().getTime() / 1000));
      let req = request(world.app).post(`${route.path}?data.id=${encodeURIComponent(dataId)}`);
      if (options.secret !== null) {
        req = req.set(
          "x-signature",
          signMercadoPagoWebhook({
            secret: options.secret ?? webhookSecret,
            dataId,
            requestId,
            ts,
          }),
        );
      }
      return req
        .set("x-request-id", requestId)
        .send({ type: "payment", action: "payment.updated", data: { id: dataId } });
    };
    const priceOf = async (tenant: "a" | "b"): Promise<number> =>
      (
        await world.migrator.query<{ priceSnapshot: number }>(
          `SELECT "priceSnapshot" FROM "Subscription" WHERE "tenantId" = $1`,
          [world.seed[tenant].id],
        )
      ).rows[0]!.priceSnapshot;

    // Estado de partida: A vencido, con el pago aprobado esperando en el proveedor.
    await world.migrator.query("BEGIN");
    try {
      await world.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await world.migrator.query(`UPDATE "Tenant" SET "status" = 'past_due' WHERE "id" = $1`, [
        world.seed.a.id,
      ]);
      await world.migrator.query("COMMIT");
    } catch (error) {
      await world.migrator.query("ROLLBACK");
      throw error;
    }
    await world.migrator.query(
      `UPDATE "Subscription" SET "currentPeriodEnd" = '2026-11-10' WHERE "tenantId" = $1`,
      [world.seed.a.id],
    );
    const payment = {
      providerPaymentId: "mp-pay-iso-a-1",
      status: "approved" as const,
      amount: await priceOf("a"),
      currency: "ARS" as const,
      externalReference: `sub:${world.seed.a.subscriptionId}`,
      providerSubscriptionId: world.seed.a.providerSubscriptionId,
      createdAt: world.clock.now().toISOString(),
      approvedAt: world.clock.now().toISOString(),
    };
    provider.setPayment(payment);
    provider.setSubscription({
      providerSubscriptionId: world.seed.a.providerSubscriptionId,
      status: "authorized",
      amount: payment.amount,
      currency: "ARS",
      externalReference: payment.externalReference,
      nextPaymentDay: "2026-12-10",
    });

    const beforeB = await snapshotTenant(world.migrator, world.seed.b.id);
    // Sin firma o con la de otro secreto: 401 y NO se consulta a Mercado Pago.
    for (const secret of [null, "secreto-que-no-es-el-de-mercado-pago"]) {
      const res = await send(payment.providerPaymentId, { secret });
      if (res.status !== 401)
        out.push(`${key}: firma invalida respondio ${res.status}, se esperaba 401`);
    }
    if (provider.calls.length > 0)
      out.push(`${key}: se consulto a Mercado Pago con una firma invalida`);
    // El pago de A cambia solo a A.
    const ok = await send(payment.providerPaymentId);
    if (ok.status !== 200)
      out.push(`${key}: el webhook firmado respondio ${ok.status}, se esperaba 200`);
    const status = (
      await world.migrator.query<{ status: string }>(
        `SELECT "status" FROM "Tenant" WHERE "id" = $1`,
        [world.seed.a.id],
      )
    ).rows[0]!.status;
    if (status !== "active") out.push(`${key}: el pago aprobado de A no reactivo a A (${status})`);
    const changed = diffSnapshots(beforeB, await snapshotTenant(world.migrator, world.seed.b.id));
    if (changed.length > 0)
      out.push(`${key}: el tenant B CAMBIO tras el pago de A: ${changed.join(", ")}`);
    // La respuesta al proveedor no contiene datos de ningun tenant.
    const leaked = [...tenantMarkers(world, "a"), ...tenantMarkers(world, "b")].filter((marker) =>
      ok.text.includes(marker),
    );
    if (leaked.length > 0)
      out.push(`${key}: la respuesta contiene datos de un tenant: ${leaked.join(", ")}`);
    return out;
  },
};

/**
 * D43 · COBROS (Charge): el superadmin genera y bonifica la configuracion de UN tenant y el dueño cancela SU cambio pendiente;
 * en ningun caso cambia el otro tenant ni se filtran sus cobros. Casos propios: cada uno parte de `world.reset()`.
 */
const clearCharges = (world: IsolationWorld, tenant: "a" | "b") =>
  world.migrator.query(`DELETE FROM "Charge" WHERE "tenantId" = $1`, [world.seed[tenant].id]);

const setupChargeCase: CustomCase = {
  kind: "custom",
  covers: ["SEC-01", "SEC-11", "SEC-15"],
  async run(world, route) {
    await world.reset();
    const out: string[] = [];
    const key = `${route.method.toUpperCase()} ${route.path}`;
    const waive = route.path.endsWith("/waive");
    const validBody = waive
      ? { reason: "Prueba de aislamiento" }
      : { planId: world.seed.plans.premium, variant: "list" };
    const call = (tenantId: string, token: string, body: object) =>
      request(world.app)
        .post(route.path.replace(":id", tenantId))
        .set("Authorization", `Bearer ${token}`)
        .send(body);
    // Un token de un tenant (aunque sea el dueño) nunca opera el backoffice.
    const denied = await call(world.seed.a.id, world.panelToken("a", "owner"), validBody);
    if (denied.status !== 403) {
      out.push(`${key}: el dueño de A respondio ${denied.status}, se esperaba 403`);
    }
    // Un monto, un tenantId o un campo de mas no se aceptan: el monto sale del servidor.
    const extra = await call(world.seed.a.id, world.superadminToken(), {
      ...validBody,
      tenantId: world.seed.b.id,
      amount: 1,
    });
    if (extra.status !== 422) {
      out.push(`${key}: un cuerpo con campos de mas respondio ${extra.status}, se esperaba 422`);
    }

    for (const [target, other] of [
      ["a", "b"],
      ["b", "a"],
    ] as const) {
      await clearCharges(world, target);
      const beforeOther = await snapshotTenant(world.migrator, world.seed[other].id);
      const res = await call(world.seed[target].id, world.superadminToken(), validBody);
      const expected = waive ? 200 : 201;
      if (res.status !== expected) {
        out.push(`${key} [${target}]: respondio ${res.status}, se esperaba ${expected}`);
        continue;
      }
      for (const marker of [...tenantMarkers(world, other), world.seed[other].chargePreferenceId]) {
        if (res.text.includes(marker)) {
          out.push(`${key} [${target}]: la respuesta contiene datos de ${other}: ${marker}`);
        }
      }
      const changed = diffSnapshots(
        beforeOther,
        await snapshotTenant(world.migrator, world.seed[other].id),
      );
      if (changed.length > 0) {
        out.push(`${key} [${target}]: el tenant ${other} CAMBIO: ${changed.join(", ")}`);
      }
      // El cobro quedo SOLO en el tenant de la ruta.
      const { rows } = await world.migrator.query<{ tenantId: string }>(
        `SELECT "tenantId" FROM "Charge" WHERE "tenantId" = $1 AND "status" IN ('pending','waived')`,
        [world.seed[target].id],
      );
      if (rows.length !== 1) {
        out.push(`${key} [${target}]: se esperaba 1 cobro nuevo y hay ${String(rows.length)}`);
      }
    }
    // Un tenant inexistente es 404.
    const missing = await call(
      "00000000-0000-4000-8000-00000000dead",
      world.superadminToken(),
      validBody,
    );
    if (missing.status !== 404) {
      out.push(`${key}: un tenant inexistente respondio ${missing.status}, se esperaba 404`);
    }
    return out;
  },
};

const pendingChangeCase: CustomCase = {
  kind: "custom",
  covers: ["SEC-01"],
  async run(world, route) {
    await world.reset();
    const out: string[] = [];
    const key = `${route.method.toUpperCase()} ${route.path}`;
    // B tiene un prorrateo pendiente; A, nada.
    const { rows } = await world.migrator.query<{ id: string }>(
      `INSERT INTO "Charge" ("tenantId","kind","status","planId","billingCycle","amount","targetAmount",
         "providerPreferenceId","checkoutUrl","expiresAt")
       VALUES ($1,'proration','pending',$2,'monthly',500,1000,'pref-iso-pend-b','https://www.mercadopago.com.ar/x', now() + interval '1 day')
       RETURNING "id"`,
      [world.seed.b.id, world.seed.plans.premium],
    );
    const beforeB = await snapshotTenant(world.migrator, world.seed.b.id);
    const del = (tenant: "a" | "b", role: "owner" | "agent" = "owner") =>
      request(world.app)
        .delete(route.path)
        .set("Authorization", `Bearer ${world.panelToken(tenant, role)}`);
    // A no tiene nada pendiente: 404 (como si B no existiera); el cobro de B queda intacto.
    const none = await del("a");
    if (none.status !== 404) {
      out.push(`${key}: A sin pendientes respondio ${none.status}, se esperaba 404`);
    }
    for (const marker of [...tenantMarkers(world, "b"), rows[0]!.id, "pref-iso-pend-b"]) {
      if (none.text.includes(marker)) {
        out.push(`${key}: la respuesta de A contiene datos de B: ${marker}`);
      }
    }
    const changed = diffSnapshots(beforeB, await snapshotTenant(world.migrator, world.seed.b.id));
    if (changed.length > 0) out.push(`${key}: B cambio por un pedido de A: ${changed.join(", ")}`);
    // Un agente no cancela (D10).
    const agent = await del("a", "agent");
    if (agent.status !== 403) {
      out.push(`${key}: el agente respondio ${agent.status}, se esperaba 403`);
    }
    // B cancela SU prorrateo; A no cambia.
    const beforeA = await snapshotTenant(world.migrator, world.seed.a.id);
    const own = await del("b");
    if (own.status !== 200) {
      out.push(`${key}: B cancelando lo suyo respondio ${own.status}, se esperaba 200`);
    }
    const aChanged = diffSnapshots(beforeA, await snapshotTenant(world.migrator, world.seed.a.id));
    if (aChanged.length > 0) {
      out.push(`${key}: A cambio por un pedido de B: ${aChanged.join(", ")}`);
    }
    return out;
  },
};

/**
 * D45 (SEC-01): el estado «bonificada» sale SOLO del tenant de la sesion. A queda bonificada (con la marca del superadmin, suscripcion sin id del
 * proveedor, plan Premium) y B con suscripcion confirmada: A ve su plan, B ve que NO esta bonificada y nada de A; ni un
 * `tenantId` en la URL ni un header ajeno cambia el resultado; leer no cambia ninguno de los dos.
 */
const overviewCase: CustomCase = {
  kind: "custom",
  covers: ["SEC-01"],
  async run(world, route) {
    await world.reset();
    const out: string[] = [];
    const key = `${route.method.toUpperCase()} ${route.path}`;
    await world.migrator.query(
      `UPDATE "Subscription" SET "providerSubscriptionId" = NULL WHERE "tenantId" = $1`,
      [world.seed.a.id],
    );
    // La marca de bonificada (D45.1) solo la escribe el superadmin: se siembra con su contexto.
    await world.migrator.query("BEGIN");
    try {
      await world.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await world.migrator.query(
        `UPDATE "Tenant" SET "complimentaryReason" = 'Demo de SmartBusiness', "complimentarySince" = now()
          WHERE "id" = $1`,
        [world.seed.a.id],
      );
      await world.migrator.query("COMMIT");
    } catch (error) {
      await world.migrator.query("ROLLBACK");
      throw error;
    }
    const beforeA = await snapshotTenant(world.migrator, world.seed.a.id);
    const beforeB = await snapshotTenant(world.migrator, world.seed.b.id);
    const get = (tenant: "a" | "b", suffix = ""): request.Test =>
      request(world.app)
        .get(`${route.path}${suffix}`)
        .set("Authorization", `Bearer ${world.panelToken(tenant, "owner")}`);
    const own = await get("a");
    if (
      own.status !== 200 ||
      !own.text.includes("premium") ||
      !own.text.includes('"complimentary":true')
    ) {
      out.push(
        `${key} [a]: respondio ${own.status} ${own.text}, se esperaba bonificada con premium`,
      );
    }
    const foreign = get("b", `?tenantId=${world.seed.a.id}`).set("X-Tenant-Id", world.seed.a.id);
    for (const [label, res] of [
      ["b", await get("b")],
      ["b con el tenantId de A en la URL y en un header", await foreign],
    ] as const) {
      if (
        res.status !== 200 ||
        !res.text.includes('"complimentary":false') ||
        /premium/i.test(res.text)
      ) {
        out.push(
          `${key} [${label}]: ${res.status} ${res.text}, se esperaba no bonificada sin datos de A`,
        );
      }
      for (const marker of tenantMarkers(world, "a")) {
        if (res.text.includes(marker))
          out.push(`${key} [${label}]: contiene datos de A: ${marker}`);
      }
    }
    const changedA = diffSnapshots(beforeA, await snapshotTenant(world.migrator, world.seed.a.id));
    const changedB = diffSnapshots(beforeB, await snapshotTenant(world.migrator, world.seed.b.id));
    if (changedA.length > 0 || changedB.length > 0) {
      out.push(`${key}: una lectura cambio datos: ${[...changedA, ...changedB].join(", ")}`);
    }
    return out;
  },
};

const panelBilling = (extra: Partial<PanelCase> = {}): PanelCase => ({
  kind: "panel",
  ownStatus: [200],
  ...extra,
});

export const BILLING_CASES: Record<string, RouteCase> = {
  "GET /api/v1/billing/overview": overviewCase,
  "GET /api/v1/billing/subscription": panelBilling({ expectOwnMarkers: () => ["Premium"] }),
  "GET /api/v1/billing/payments": panelBilling({
    expectOwnMarkers: (world) => [world.seed.a.providerPaymentId],
  }),
  "GET /api/v1/billing/plans": panelBilling(),
  "POST /api/v1/billing/checkout": panelBilling({
    body: { planSlug: "base" },
    // Repetido por varios roles: el primero crea el cambio programado y los siguientes reciben 409 (un cambio por vez, D43.5).
    ownStatus: [201, 409],
  }),
  "GET /api/v1/billing/charges": panelBilling({
    expectOwnMarkers: (world) => [world.seed.a.chargeId],
  }),
  "DELETE /api/v1/billing/pending-change": pendingChangeCase,
  "POST /api/v1/webhooks/mercadopago": webhookCase,
};

/** D43 · backoffice de la configuracion (rutas `admin`). */
export const BILLING_ADMIN_CASES: Record<string, RouteCase> = {
  // Catalogo global (sin datos de tenant): trae los planes con sus aranceles y nunca un dato de A ni de B.
  "GET /api/v1/admin/plans": {
    kind: "admin",
    expectMarkers: (world) => [world.seed.plans.premium, "setupCallAmount"],
    forbidMarkers: (world) => [
      world.seed.a.id,
      world.seed.b.id,
      world.seed.a.chargeId,
      world.seed.b.chargeId,
    ],
  } satisfies AdminCase,
  "GET /api/v1/admin/tenants/:id/charges": {
    kind: "admin",
    params: (world) => ({ id: world.seed.a.id }),
    expectMarkers: (world) => [world.seed.a.chargeId],
    forbidMarkers: (world) => [world.seed.b.chargeId, world.seed.b.chargePreferenceId],
  } satisfies AdminCase,
  "POST /api/v1/admin/tenants/:id/setup-charge": setupChargeCase,
  "POST /api/v1/admin/tenants/:id/setup-charge/waive": setupChargeCase,
};
