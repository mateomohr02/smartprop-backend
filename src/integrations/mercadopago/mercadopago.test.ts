import { describe, expect, it, vi } from "vitest";
import {
  FakeMercadoPagoClient,
  HttpMercadoPagoClient,
  MercadoPagoRejectedError,
  MercadoPagoUnavailableError,
  computeMercadoPagoSignature,
  createMercadoPagoClient,
  signMercadoPagoWebhook,
  verifyMercadoPagoSignature,
} from "./index.js";

const SECRET = ["secreto", "de", "prueba", "del", "webhook", "1"].join("-");
const OTHER = "otro-secreto-de-prueba-del-webhook";

describe("firma x-signature (SEC-03)", () => {
  const good = (overrides: Partial<Parameters<typeof signMercadoPagoWebhook>[0]> = {}) =>
    signMercadoPagoWebhook({
      secret: SECRET,
      dataId: "123456",
      requestId: "req-abc-1",
      ts: "1731600000",
      ...overrides,
    });
  const verify = (
    header: string | null | undefined,
    overrides: Partial<Parameters<typeof verifyMercadoPagoSignature>[0]> = {},
  ) =>
    verifyMercadoPagoSignature({
      secrets: [SECRET],
      header,
      dataId: "123456",
      requestId: "req-abc-1",
      ...overrides,
    });

  it("acepta una firma valida", () => {
    expect(verify(good())).toBe(true);
  });

  it("el HMAC cubre id, request-id y ts: cambiar cualquiera lo invalida", () => {
    const header = good();
    expect(verify(header, { dataId: "123457" })).toBe(false);
    expect(verify(header, { requestId: "req-abc-2" })).toBe(false);
    expect(verify(header.replace("ts=1731600000", "ts=1731600001"))).toBe(false);
    // Sin `data.id` el texto firmado cambia.
    expect(verify(header, { dataId: null })).toBe(false);
  });

  it("rechaza una firma de otro secreto, sin secretos o con un secreto vacio (falla cerrado)", () => {
    expect(verify(good({ secret: OTHER }))).toBe(false);
    expect(verify(good(), { secrets: [] })).toBe(false);
    expect(verify(good(), { secrets: [""] })).toBe(false);
  });

  it("durante una rotacion acepta el secreto anterior y el vigente, y ninguno mas", () => {
    expect(verify(good({ secret: OTHER }), { secrets: [SECRET, OTHER] })).toBe(true);
    expect(verify(good(), { secrets: [SECRET, OTHER] })).toBe(true);
    expect(
      verify(good({ secret: ["tercer", "secreto", "fuera", "de", "la", "lista"].join("-") }), {
        secrets: [SECRET, OTHER],
      }),
    ).toBe(false);
  });

  it("el id alfanumerico se firma en minusculas (regla de Mercado Pago)", () => {
    const header = good({ dataId: "ABC123" });
    expect(verify(header, { dataId: "ABC123" })).toBe(true);
    expect(verify(header, { dataId: "abc123" })).toBe(true);
  });

  it.each([
    ["header ausente", undefined],
    ["header vacio", ""],
    ["sin v1", "ts=1731600000"],
    ["sin ts", `v1=${"a".repeat(64)}`],
    ["clave repetida", `ts=1,ts=2,v1=${"a".repeat(64)}`],
    ["clave extra", `ts=1731600000,v1=${"a".repeat(64)},x=1`],
    ["v1 corto", "ts=1731600000,v1=abcd"],
    ["v1 no hexadecimal", `ts=1731600000,v1=${"z".repeat(64)}`],
    ["ts no numerico", `ts=ayer,v1=${"a".repeat(64)}`],
    ["demasiado largo", `ts=1731600000,v1=${"a".repeat(64)},${"x".repeat(300)}`],
  ])("una firma mal formada (%s) es invalida", (_name, header) => {
    expect(verify(header)).toBe(false);
  });

  it("datos con `;` o `:` (inyeccion de campos en el texto firmado) invalidan sin lanzar", () => {
    const header = good();
    expect(verify(header, { dataId: "123456;request-id:otro" })).toBe(false);
    expect(verify(header, { requestId: "req;ts:1" })).toBe(false);
    expect(verify(header, { requestId: "" })).toBe(false);
    expect(verify(header, { requestId: null })).toBe(false);
  });

  it("firmar con datos invalidos lanza (los fakes no emiten firmas con inyeccion)", () => {
    expect(() => good({ dataId: "1;2" })).toThrow();
  });

  it("el HMAC es SHA-256 hexadecimal de 64 caracteres, determinista", () => {
    const a = computeMercadoPagoSignature(SECRET, "id:1;request-id:r;ts:1;");
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(a).toBe(computeMercadoPagoSignature(SECRET, "id:1;request-id:r;ts:1;"));
    expect(a).not.toBe(computeMercadoPagoSignature(OTHER, "id:1;request-id:r;ts:1;"));
  });
});

/** Respuesta JSON de `fetch` con el estado dado. */
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function client(fetchImpl: typeof fetch) {
  return new HttpMercadoPagoClient({ accessToken: "TEST-token-falso", fetchImpl });
}

describe("HttpMercadoPagoClient (fetch inyectado: nunca llama a Mercado Pago)", () => {
  const rawPayment = {
    id: 98765,
    status: "approved",
    transaction_amount: 1111,
    currency_id: "ARS",
    external_reference: "sub:11111111-1111-4111-8111-111111111111",
    date_created: "2026-11-10T12:00:00.000-03:00",
    date_approved: "2026-11-10T12:00:05.000-03:00",
    metadata: { preapproval_id: "pre-1" },
    payer: { email: "persona@example.com", identification: { number: "123" } },
    card: { last_four_digits: "1234" },
  };

  it("normaliza un pago: monto entero en la unidad minima, estado propio, sin datos del pagador ni de la tarjeta", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(rawPayment));
    const payment = await client(fetchImpl).getPayment("98765", "payment");
    expect(payment).toEqual({
      providerPaymentId: "98765",
      status: "approved",
      amount: 111_100,
      currency: "ARS",
      externalReference: "sub:11111111-1111-4111-8111-111111111111",
      providerSubscriptionId: "pre-1",
      createdAt: "2026-11-10T15:00:00.000Z",
      approvedAt: "2026-11-10T15:00:05.000Z",
    });
    expect(JSON.stringify(payment)).not.toMatch(/persona@|1234|123/);
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.mercadopago.com/v1/payments/98765");
    expect(init.redirect).toBe("error");
    expect((init.headers as Record<string, string>).Authorization).toBe("Bearer TEST-token-falso");
  });

  it("los estados crudos se normalizan; uno desconocido no se aplica (null)", async () => {
    const statusOf = async (status: string) =>
      (
        await client(vi.fn().mockResolvedValue(json({ ...rawPayment, status }))).getPayment(
          "1",
          "payment",
        )
      )?.status ?? null;
    expect(await statusOf("rejected")).toBe("rejected");
    expect(await statusOf("in_process")).toBe("pending");
    expect(await statusOf("authorized")).toBe("pending");
    expect(await statusOf("refunded")).toBe("refunded");
    expect(await statusOf("charged_back")).toBe("charged_back");
    expect(await statusOf("approved_por_las_dudas")).toBeNull();
  });

  it("un pago aprobado con una devolucion (parcial o total) se informa `refunded`: nunca se aplica como cobrado", async () => {
    const statusOf = async (patch: Record<string, unknown>) =>
      (
        await client(vi.fn().mockResolvedValue(json({ ...rawPayment, ...patch }))).getPayment(
          "1",
          "payment",
        )
      )?.status;
    expect(await statusOf({ transaction_amount_refunded: 0 })).toBe("approved");
    expect(await statusOf({ transaction_amount_refunded: null })).toBe("approved");
    expect(await statusOf({ transaction_amount_refunded: 0.01 })).toBe("refunded");
    expect(await statusOf({ transaction_amount_refunded: 1111 })).toBe("refunded");
    // Un pago ya rechazado o pendiente no cambia por ese campo.
    expect(await statusOf({ status: "pending", transaction_amount_refunded: 5 })).toBe("pending");
  });

  describe("MP_COLLECTOR_ID: cuenta vendedora y tipo de operacion (M7)", () => {
    const withPolicy = (fetchImpl: typeof fetch, onPolicyReject = vi.fn()) => ({
      onPolicyReject,
      http: new HttpMercadoPagoClient({
        accessToken: "TEST-token-falso",
        fetchImpl,
        collectorId: "5550001",
        onPolicyReject,
      }),
    });
    const owned = { ...rawPayment, collector_id: 5550001, operation_type: "regular_payment" };

    it("un pago de la cuenta vendedora y de un tipo valido se acepta (regular_payment y recurring_payment)", async () => {
      for (const operation_type of ["regular_payment", "recurring_payment"]) {
        const { http, onPolicyReject } = withPolicy(
          vi.fn().mockResolvedValue(json({ ...owned, operation_type })),
        );
        expect((await http.getPayment("1", "payment"))?.status).toBe("approved");
        expect(onPolicyReject).not.toHaveBeenCalled();
      }
    });

    it("de otra cuenta, sin collector_id, o de otro tipo de operacion: no se aplica (null) y avisa con el motivo", async () => {
      const cases: Array<[Record<string, unknown>, string]> = [
        [{ collector_id: 999 }, "collector"],
        [{ collector_id: null }, "collector"],
        [{ operation_type: "money_transfer" }, "operation_type"],
        [{ operation_type: null }, "operation_type"],
      ];
      for (const [patch, reason] of cases) {
        const { http, onPolicyReject } = withPolicy(
          vi.fn().mockResolvedValue(json({ ...owned, ...patch })),
        );
        expect(await http.getPayment("1", "payment"), JSON.stringify(patch)).toBeNull();
        expect(onPolicyReject).toHaveBeenCalledExactlyOnceWith(reason);
      }
    });

    it("la busqueda descarta los pagos ajenos y conserva los propios", async () => {
      const search = vi.fn().mockResolvedValue(
        json({
          results: [
            { ...owned, id: 1 },
            { ...owned, id: 2, collector_id: 777 },
            { ...owned, id: 3, operation_type: "payout" },
          ],
        }),
      );
      const { http, onPolicyReject } = withPolicy(search);
      const found = await http.searchPayments({
        externalReference: "sub:11111111-1111-4111-8111-111111111111",
        since: new Date("2026-11-01T00:00:00.000Z"),
      });
      expect(found.map((p) => p.providerPaymentId)).toEqual(["1"]);
      expect(onPolicyReject).toHaveBeenCalledTimes(2);
    });

    it("sin MP_COLLECTOR_ID no se exige nada (como antes)", async () => {
      const found = await client(vi.fn().mockResolvedValue(json(rawPayment))).getPayment(
        "1",
        "payment",
      );
      expect(found?.status).toBe("approved");
    });
  });

  it("un pago en otra moneda, con monto con mas de 2 decimales o ilegible es null (no se aplica nada)", async () => {
    const get = async (patch: Record<string, unknown>) =>
      client(vi.fn().mockResolvedValue(json({ ...rawPayment, ...patch }))).getPayment(
        "1",
        "payment",
      );
    expect(await get({ currency_id: "USD" })).toBeNull();
    expect(await get({ transaction_amount: 10.005 })).toBeNull();
    expect(await get({ transaction_amount: -5 })).toBeNull();
    expect(await get({ date_created: "no-es-fecha" })).toBeNull();
    expect(await get({ id: "con espacio;x" })).toBeNull();
    expect(
      await client(vi.fn().mockResolvedValue(json("raro"))).getPayment("1", "payment"),
    ).toBeNull();
  });

  it("un cobro recurrente toma el estado del PAGO que lo respalda; sin pago esta pendiente (nunca aprobado por su cuenta)", async () => {
    const authorized = {
      id: 555,
      preapproval_id: "pre-9",
      transaction_amount: 2222,
      currency_id: "ARS",
      external_reference: "sub:11111111-1111-4111-8111-111111111111",
      date_created: "2026-11-10T12:00:00.000Z",
      status: "processed",
      payment: { id: 777, status: "rejected" },
    };
    const rejected = await client(vi.fn().mockResolvedValue(json(authorized))).getPayment(
      "555",
      "authorized_payment",
    );
    expect(rejected).toMatchObject({
      providerPaymentId: "777",
      status: "rejected",
      amount: 222_200,
      providerSubscriptionId: "pre-9",
    });
    const without = await client(
      vi.fn().mockResolvedValue(json({ ...authorized, status: "processed", payment: null })),
    ).getPayment("555", "authorized_payment");
    expect(without).toMatchObject({ providerPaymentId: "ap_555", status: "pending" });
  });

  it("404 -> null; 429, 5xx, red y timeout -> no disponible; otro 4xx -> rechazado; JSON roto -> no disponible", async () => {
    expect(
      await client(vi.fn().mockResolvedValue(new Response("", { status: 404 }))).getPayment(
        "1",
        "payment",
      ),
    ).toBeNull();
    for (const status of [429, 500, 502, 503]) {
      await expect(
        client(vi.fn().mockResolvedValue(new Response("x", { status }))).getPayment("1", "payment"),
      ).rejects.toBeInstanceOf(MercadoPagoUnavailableError);
    }
    await expect(
      client(
        vi
          .fn()
          .mockRejectedValue(
            new TypeError("fetch failed https://api.mercadopago.com TEST-token-falso"),
          ),
      ).getPayment("1", "payment"),
    ).rejects.toBeInstanceOf(MercadoPagoUnavailableError);
    await expect(
      client(vi.fn().mockResolvedValue(new Response("401", { status: 401 }))).getPayment(
        "1",
        "payment",
      ),
    ).rejects.toBeInstanceOf(MercadoPagoRejectedError);
    await expect(
      client(vi.fn().mockResolvedValue(new Response("no json", { status: 200 }))).getPayment(
        "1",
        "payment",
      ),
    ).rejects.toBeInstanceOf(MercadoPagoUnavailableError);
  });

  it("ningun error lleva el token, la URL ni el cuerpo de la respuesta", async () => {
    const attempts = [
      client(vi.fn().mockRejectedValue(new Error("boom https://x TEST-token-falso"))).getPayment(
        "1",
        "payment",
      ),
      client(
        vi.fn().mockResolvedValue(new Response("cuerpo con persona@example.com", { status: 500 })),
      ).getPayment("1", "payment"),
      client(
        vi.fn().mockResolvedValue(new Response("cuerpo con persona@example.com", { status: 400 })),
      ).getPayment("1", "payment"),
    ];
    for (const attempt of attempts) {
      const error = (await attempt.catch((e: unknown) => e)) as Error;
      expect(error.message).not.toMatch(/TEST-token-falso|persona@|https?:/);
    }
  });

  it("un id con forma rara ni siquiera sale por la red", async () => {
    const fetchImpl = vi.fn();
    const mp = client(fetchImpl);
    expect(await mp.getPayment("../admin", "payment")).toBeNull();
    expect(await mp.getSubscription("a b")).toBeNull();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("consulta una suscripcion: estado, monto en unidad minima y dia del proximo cobro", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      json({
        id: "pre-1",
        status: "authorized",
        external_reference: "sub:11111111-1111-4111-8111-111111111111",
        next_payment_date: "2026-12-10T10:00:00.000-04:00",
        auto_recurring: { transaction_amount: 1111.5, currency_id: "ARS" },
      }),
    );
    expect(await client(fetchImpl).getSubscription("pre-1")).toEqual({
      providerSubscriptionId: "pre-1",
      status: "authorized",
      amount: 111_150,
      currency: "ARS",
      externalReference: "sub:11111111-1111-4111-8111-111111111111",
      nextPaymentDay: "2026-12-10",
    });
  });

  it("crea la suscripcion con monto decimal, referencia sub:<id>, idempotencia y fecha de inicio opcional", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      json({
        id: "pre-77",
        init_point: "https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=pre-77",
      }),
    );
    const created = await client(fetchImpl).createSubscription({
      externalReference: "sub:11111111-1111-4111-8111-111111111111",
      reason: "SmartProp Premium",
      amount: 222_200,
      currency: "ARS",
      payerEmail: "persona@example.com",
      backUrl: "https://smartbusiness.ar/smartprop/panel/billing",
      startsAt: new Date("2026-12-01T03:00:00.000Z"),
      idempotencyKey: "clave-1",
    });
    expect(created).toEqual({
      providerSubscriptionId: "pre-77",
      checkoutUrl: "https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=pre-77",
    });
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.mercadopago.com/preapproval");
    expect((init.headers as Record<string, string>)["X-Idempotency-Key"]).toBe("clave-1");
    expect(JSON.parse(init.body as string)).toMatchObject({
      external_reference: "sub:11111111-1111-4111-8111-111111111111",
      auto_recurring: {
        transaction_amount: 2222,
        currency_id: "ARS",
        frequency: 1,
        frequency_type: "months",
        start_date: "2026-12-01T03:00:00.000Z",
      },
    });
  });

  it("una respuesta de alta sin direccion de pago valida es una falla (no se redirige a nada raro)", async () => {
    await expect(
      client(
        vi.fn().mockResolvedValue(json({ id: "pre-1", init_point: "no-es-una-url" })),
      ).createSubscription({
        externalReference: "sub:x",
        reason: "r",
        amount: 100,
        currency: "ARS",
        payerEmail: "persona@example.com",
        backUrl: "https://smartbusiness.ar",
        startsAt: null,
        idempotencyKey: "k",
      }),
    ).rejects.toBeInstanceOf(MercadoPagoUnavailableError);
  });

  it("cancela la suscripcion (PUT status cancelled) y busca pagos por referencia, descartando los inutilizables", async () => {
    const put = vi.fn().mockResolvedValue(json({ id: "pre-1", status: "cancelled" }));
    await client(put).cancelSubscription("pre-1");
    const [putUrl, putInit] = put.mock.calls[0] as [string, RequestInit];
    expect(putUrl).toBe("https://api.mercadopago.com/preapproval/pre-1");
    expect(putInit.method).toBe("PUT");
    expect(JSON.parse(putInit.body as string)).toEqual({ status: "cancelled" });

    const search = vi
      .fn()
      .mockResolvedValue(
        json({ results: [rawPayment, { ...rawPayment, id: 2, currency_id: "USD" }, "basura"] }),
      );
    const found = await client(search).searchPayments({
      externalReference: "sub:11111111-1111-4111-8111-111111111111",
      since: new Date("2026-10-01T00:00:00Z"),
    });
    expect(found.map((p) => p.providerPaymentId)).toEqual(["98765"]);
    const [searchUrl] = search.mock.calls[0] as [string];
    expect(searchUrl).toContain("/v1/payments/search?");
    expect(searchUrl).toContain("external_reference=sub%3A11111111");
  });

  it("exige un access token y respeta la URL base configurada (servidor de fakes en E2E)", async () => {
    expect(() => new HttpMercadoPagoClient({ accessToken: "" })).toThrow();
    const fetchImpl = vi.fn().mockResolvedValue(new Response("", { status: 404 }));
    await new HttpMercadoPagoClient({
      accessToken: "t",
      baseUrl: "http://localhost:9999/",
      fetchImpl,
    }).getPayment("1", "payment");
    expect((fetchImpl.mock.calls[0] as [string])[0]).toBe("http://localhost:9999/v1/payments/1");
  });
});

describe("FakeMercadoPagoClient", () => {
  it("registra las llamadas, crea suscripciones con https y devuelve lo sembrado", async () => {
    const fake = new FakeMercadoPagoClient();
    const created = await fake.createSubscription({
      externalReference: "sub:x",
      reason: "r",
      amount: 100,
      currency: "ARS",
      payerEmail: "persona@example.com",
      backUrl: "https://smartbusiness.ar",
      startsAt: null,
      idempotencyKey: "k",
    });
    expect(created.checkoutUrl.startsWith("https://")).toBe(true);
    expect(fake.subscription(created.providerSubscriptionId)?.status).toBe("pending");
    expect(await fake.getPayment("nada", "payment")).toBeNull();
    expect(fake.calls.map((call) => call.method)).toEqual(["createSubscription", "getPayment"]);
    await fake.cancelSubscription(created.providerSubscriptionId);
    expect(fake.subscription(created.providerSubscriptionId)?.status).toBe("cancelled");
  });

  it("`unavailable` falla como una caida transitoria en todas las llamadas", async () => {
    const fake = new FakeMercadoPagoClient();
    fake.unavailable = true;
    await expect(fake.getPayment("1", "payment")).rejects.toBeInstanceOf(
      MercadoPagoUnavailableError,
    );
    await expect(fake.getSubscription("1")).rejects.toBeInstanceOf(MercadoPagoUnavailableError);
    await expect(
      fake.searchPayments({ externalReference: "x", since: new Date() }),
    ).rejects.toBeInstanceOf(MercadoPagoUnavailableError);
  });

  it("la fabrica devuelve el falso sin credenciales y el real con ellas", () => {
    expect(createMercadoPagoClient(undefined)).toBeInstanceOf(FakeMercadoPagoClient);
    expect(createMercadoPagoClient({ accessToken: "t" })).toBeInstanceOf(HttpMercadoPagoClient);
  });
});
