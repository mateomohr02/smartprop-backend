import { describe, expect, it, vi } from "vitest";
import {
  FakeMercadoPagoClient,
  HttpMercadoPagoClient,
  MercadoPagoRejectedError,
  MercadoPagoUnavailableError,
  type CreateProviderPreferenceInput,
} from "./index.js";
import { minorUnitsToDecimal, toPreferenceDate } from "./http-mercadopago-client.js";

/**
 * D43 · cliente de Mercado Pago: preferencias de Checkout Pro, actualizacion del monto de la preaprobacion, frecuencia por
 * ciclo, conversion de centavos y validacion del link. `fetch` inyectado: nunca se llama a Mercado Pago.
 */
const TOKEN = "TEST-token-falso-d43";
const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const client = (fetchImpl: typeof fetch, baseUrl?: string) =>
  new HttpMercadoPagoClient({
    accessToken: TOKEN,
    fetchImpl,
    ...(baseUrl ? { baseUrl } : {}),
  });

const INPUT: CreateProviderPreferenceInput = {
  externalReference: "chg:11111111-1111-4111-8111-111111111111",
  title: "SmartProp - Configuracion del sitio (Base)",
  amount: 333_330,
  currency: "ARS",
  backUrls: {
    success: "https://smartbusiness.ar/smartprop/panel/billing?resultado=exito",
    pending: "https://smartbusiness.ar/smartprop/panel/billing?resultado=pendiente",
    failure: "https://smartbusiness.ar/smartprop/panel/billing?resultado=fallido",
  },
  notificationUrl: "https://api.smartbusiness.ar/api/v1/webhooks/mercadopago",
  validFrom: new Date("2026-11-11T12:00:00.000Z"),
  expiresAt: new Date("2026-11-13T12:00:00.000Z"),
  statementDescriptor: "SMARTPROP",
  idempotencyKey: "chg:11111111-1111-4111-8111-111111111111",
};
const CREATED = {
  id: "1234-abcd",
  init_point: "https://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=1234-abcd",
  sandbox_init_point: "https://sandbox.mercadopago.com.ar/checkout/v1/redirect?pref_id=1234-abcd",
};

describe("minorUnitsToDecimal · centavos enteros -> decimal de la API, sin acumular flotantes", () => {
  it("arma el decimal exacto desde enteros", () => {
    expect(minorUnitsToDecimal(0)).toBe(0);
    expect(minorUnitsToDecimal(1)).toBe(0.01);
    expect(minorUnitsToDecimal(99)).toBe(0.99);
    expect(minorUnitsToDecimal(100)).toBe(1);
    expect(minorUnitsToDecimal(111_100)).toBe(1111);
    expect(minorUnitsToDecimal(111_150)).toBe(1111.5);
    expect(minorUnitsToDecimal(35_839)).toBe(358.39);
    // El JSON lleva el decimal mas corto que vuelve al mismo valor: nunca 1111.4999999.
    for (const cents of [1, 7, 29, 33, 57, 115, 1_005, 99_999_999, 1_000_000_000]) {
      const text = JSON.stringify(minorUnitsToDecimal(cents));
      expect(Math.round(Number(text) * 100)).toBe(cents);
      expect(text).not.toMatch(/\.\d{3,}/);
    }
  });

  it("rechaza lo que no es un entero seguro entre 0 y el tope", () => {
    for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1_000_000_001]) {
      expect(() => minorUnitsToDecimal(bad), String(bad)).toThrow(RangeError);
    }
  });

  it("toPreferenceDate: ISO con milisegundos y desplazamiento explicito (UTC)", () => {
    expect(toPreferenceDate(new Date("2026-11-13T12:00:00.000Z"))).toBe(
      "2026-11-13T12:00:00.000+00:00",
    );
  });
});

describe("HttpMercadoPagoClient.createPreference (Checkout Pro, D43.1)", () => {
  it("manda el cuerpo EXACTO: un item en ARS, referencia chg:, retorno, vencimientos, sin binary_mode, con X-Idempotency-Key", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(CREATED, 201));
    const result = await client(fetchImpl).createPreference(INPUT);
    expect(result).toEqual({
      providerPreferenceId: "1234-abcd",
      checkoutUrl: CREATED.init_point,
    });
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.mercadopago.com/checkout/preferences");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    const headers = init.headers as Record<string, string>;
    expect(headers["X-Idempotency-Key"]).toBe("chg:11111111-1111-4111-8111-111111111111");
    expect(headers.Authorization).toBe(`Bearer ${TOKEN}`);
    expect(JSON.parse(init.body as string)).toEqual({
      items: [
        {
          title: "SmartProp - Configuracion del sitio (Base)",
          quantity: 1,
          unit_price: 3333.3,
          currency_id: "ARS",
        },
      ],
      external_reference: "chg:11111111-1111-4111-8111-111111111111",
      back_urls: INPUT.backUrls,
      auto_return: "approved",
      notification_url: "https://api.smartbusiness.ar/api/v1/webhooks/mercadopago",
      statement_descriptor: "SMARTPROP",
      expires: true,
      expiration_date_from: "2026-11-11T12:00:00.000+00:00",
      expiration_date_to: "2026-11-13T12:00:00.000+00:00",
      date_of_expiration: "2026-11-13T12:00:00.000+00:00",
    });
    expect(init.body as string).not.toContain("binary_mode");
    // El vencimiento del ticket nunca supera el del link.
    const body = JSON.parse(init.body as string) as Record<string, string>;
    expect(new Date(body.date_of_expiration!).getTime()).toBeLessThanOrEqual(
      new Date(body.expiration_date_to!).getTime(),
    );
  });

  it("SOLO usa init_point: nunca el sandbox_init_point, aunque venga primero o sea el unico valido", async () => {
    const onlySandbox = vi
      .fn()
      .mockResolvedValue(json({ id: "p-1", sandbox_init_point: CREATED.sandbox_init_point }, 201));
    await expect(client(onlySandbox).createPreference(INPUT)).rejects.toBeInstanceOf(
      MercadoPagoUnavailableError,
    );
    const both = await client(vi.fn().mockResolvedValue(json(CREATED, 201))).createPreference(
      INPUT,
    );
    expect(both.checkoutUrl).not.toContain("sandbox");
  });

  it("sin notification_url, sin descriptor y sin pagador no los manda; auto_return solo con back_urls.success https", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(CREATED, 201));
    await client(fetchImpl).createPreference({
      ...INPUT,
      notificationUrl: null,
      statementDescriptor: null,
      backUrls: {
        success: "http://localhost:3001/billing?resultado=exito",
        pending: "http://localhost:3001/billing?resultado=pendiente",
        failure: "http://localhost:3001/billing?resultado=fallido",
      },
    });
    const body = JSON.parse((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body).not.toHaveProperty("notification_url");
    expect(body).not.toHaveProperty("statement_descriptor");
    expect(body).not.toHaveProperty("auto_return");
    expect(body).not.toHaveProperty("payer");
  });

  it("el email del pagador, si se informa, viaja solo en payer.email", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json(CREATED, 201));
    await client(fetchImpl).createPreference({ ...INPUT, payerEmail: "persona@example.com" });
    const body = JSON.parse((fetchImpl.mock.calls[0] as [string, RequestInit])[1].body as string);
    expect(body.payer).toEqual({ email: "persona@example.com" });
  });

  it("un monto invalido o con decimales no llega a Mercado Pago", async () => {
    const fetchImpl = vi.fn();
    for (const amount of [-1, 10.5, Number.NaN]) {
      await expect(client(fetchImpl).createPreference({ ...INPUT, amount })).rejects.toThrow(
        RangeError,
      );
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("valida el init_point: https, sin usuario ni puerto y del dominio de Mercado Pago; cualquier otro es inutilizable y NO se devuelve", async () => {
    for (const init_point of [
      "http://www.mercadopago.com.ar/checkout/v1/redirect?pref_id=1",
      "https://evil.example.com/checkout?x=mercadopago.com.ar",
      "https://www.mercadopago.com.ar.evil.example.com/x",
      "https://user:clave@www.mercadopago.com.ar/x",
      "https://www.mercadopago.com.ar:8443/x",
      "javascript:alert(1)",
      "",
    ]) {
      const fetchImpl = vi.fn().mockResolvedValue(json({ id: "p-1", init_point }, 201));
      await expect(client(fetchImpl).createPreference(INPUT), init_point).rejects.toBeInstanceOf(
        MercadoPagoUnavailableError,
      );
    }
    // El mismo punto de validacion protege las preaprobaciones.
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(json({ id: "pre-1", init_point: "https://evil.example.com/p" }, 201));
    await expect(
      client(fetchImpl).createSubscription({
        externalReference: "sub:11111111-1111-4111-8111-111111111111",
        reason: "SmartProp Base",
        amount: 111_100,
        currency: "ARS",
        payerEmail: "persona@example.com",
        backUrl: "https://smartbusiness.ar/smartprop/panel/billing",
        startsAt: null,
        idempotencyKey: "k",
      }),
    ).rejects.toBeInstanceOf(MercadoPagoUnavailableError);
  });

  it("los errores nunca llevan el token, el cuerpo ni el email: 5xx/429 -> no disponible; 4xx (monto minimo) -> rechazado", async () => {
    for (const status of [429, 500, 503]) {
      const err = await client(
        vi.fn().mockResolvedValue(json({ message: "persona@example.com TEST-secreto" }, status)),
      )
        .createPreference({ ...INPUT, payerEmail: "persona@example.com" })
        .catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MercadoPagoUnavailableError);
      expect(String((err as Error).message)).not.toMatch(/persona@|TEST-|chg:/);
    }
    const rejected = await client(
      vi
        .fn()
        .mockResolvedValue(
          json({ message: "unit_price menor al minimo persona@example.com" }, 400),
        ),
    )
      .createPreference(INPUT)
      .catch((e: unknown) => e);
    expect(rejected).toBeInstanceOf(MercadoPagoRejectedError);
    expect((rejected as Error).message).toBe("Mercado Pago rechazo el pedido (HTTP 400)");
    const network = await client(vi.fn().mockRejectedValue(new Error(`fallo ${TOKEN}`)))
      .createPreference(INPUT)
      .catch((e: unknown) => e);
    expect(network).toBeInstanceOf(MercadoPagoUnavailableError);
    expect(String((network as Error).message)).not.toContain(TOKEN);
  });
});

describe("HttpMercadoPagoClient.expirePreference / updateSubscriptionAmount / createSubscription", () => {
  it("expirePreference: PUT /checkout/preferences/{id} con expiration_date_to = ahora; una preferencia inexistente (404) no es un error", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({}));
    await client(fetchImpl).expirePreference("1234-abcd", new Date("2026-11-12T10:00:00.000Z"));
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.mercadopago.com/checkout/preferences/1234-abcd");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({
      expires: true,
      expiration_date_to: "2026-11-12T10:00:00.000+00:00",
    });
    await expect(
      client(vi.fn().mockResolvedValue(new Response("", { status: 404 }))).expirePreference(
        "1234-abcd",
        new Date(),
      ),
    ).resolves.toBeUndefined();
    // Un id raro no llega a la URL.
    const never = vi.fn();
    await client(never).expirePreference("../x?y=1", new Date());
    expect(never).not.toHaveBeenCalled();
  });

  it("updateSubscriptionAmount: PUT /preapproval/{id} con transaction_amount decimal y currency_id", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(json({ id: "pre-1" }));
    await client(fetchImpl).updateSubscriptionAmount("pre-1", 222_250, "ARS");
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.mercadopago.com/preapproval/pre-1");
    expect(init.method).toBe("PUT");
    expect(JSON.parse(init.body as string)).toEqual({
      auto_recurring: { transaction_amount: 2222.5, currency_id: "ARS" },
    });
  });

  it("updateSubscriptionAmount: preaprobacion inexistente o id invalido -> rechazado; caida -> no disponible (reintentable)", async () => {
    await expect(
      client(vi.fn().mockResolvedValue(new Response("", { status: 404 }))).updateSubscriptionAmount(
        "pre-1",
        100,
        "ARS",
      ),
    ).rejects.toBeInstanceOf(MercadoPagoRejectedError);
    await expect(
      client(vi.fn()).updateSubscriptionAmount("x y", 100, "ARS"),
    ).rejects.toBeInstanceOf(MercadoPagoRejectedError);
    await expect(
      client(vi.fn().mockResolvedValue(json({}, 503))).updateSubscriptionAmount(
        "pre-1",
        100,
        "ARS",
      ),
    ).rejects.toBeInstanceOf(MercadoPagoUnavailableError);
  });

  it("createSubscription: la frecuencia sale del ciclo (1, 3, 6 o 12 meses), con notification_url y start_date; sin frecuencia es mensual", async () => {
    const base = {
      externalReference: "sub:11111111-1111-4111-8111-111111111111",
      reason: "SmartProp Premium",
      amount: 633_270,
      currency: "ARS" as const,
      payerEmail: "persona@example.com",
      backUrl: "https://smartbusiness.ar/smartprop/panel/billing",
      idempotencyKey: "k-1",
    };
    const created = {
      id: "pre-1",
      init_point: "https://www.mercadopago.com.ar/subscriptions/checkout?preapproval_id=pre-1",
    };
    for (const [frequencyMonths, expected] of [
      [1, 1],
      [3, 3],
      [6, 6],
      [12, 12],
      [undefined, 1],
    ] as const) {
      const fetchImpl = vi.fn().mockResolvedValue(json(created, 201));
      await client(fetchImpl).createSubscription({
        ...base,
        startsAt: new Date("2026-11-21T03:00:00.000Z"),
        notificationUrl: "https://api.smartbusiness.ar/api/v1/webhooks/mercadopago",
        ...(frequencyMonths ? { frequencyMonths } : {}),
      });
      const [, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
      const body = JSON.parse(init.body as string);
      expect(body.auto_recurring).toEqual({
        frequency: expected,
        frequency_type: "months",
        transaction_amount: 6332.7,
        currency_id: "ARS",
        start_date: "2026-11-21T03:00:00.000Z",
      });
      expect(body.notification_url).toBe(
        "https://api.smartbusiness.ar/api/v1/webhooks/mercadopago",
      );
      expect(body.status).toBe("pending");
      expect(body.external_reference).toBe("sub:11111111-1111-4111-8111-111111111111");
    }
  });

  it("searchPayments por la referencia chg: manda la referencia exacta y devuelve pagos normalizados", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(
      json({
        results: [
          {
            id: 5,
            status: "in_process",
            transaction_amount: 3333.3,
            currency_id: "ARS",
            external_reference: "chg:11111111-1111-4111-8111-111111111111",
            date_created: "2026-11-12T10:00:00.000-03:00",
          },
        ],
      }),
    );
    const found = await client(fetchImpl).searchPayments({
      externalReference: "chg:11111111-1111-4111-8111-111111111111",
      since: new Date("2026-11-10T00:00:00.000Z"),
    });
    expect(found).toEqual([
      expect.objectContaining({
        providerPaymentId: "5",
        status: "pending",
        amount: 333_330,
        externalReference: "chg:11111111-1111-4111-8111-111111111111",
      }),
    ]);
    const [url] = fetchImpl.mock.calls[0] as [string];
    expect(new URL(url).searchParams.get("external_reference")).toBe(
      "chg:11111111-1111-4111-8111-111111111111",
    );
  });

  it("apuntar a un servidor de fakes (baseUrl) sigue exigiendo un init_point de Mercado Pago", async () => {
    const fetchImpl = vi
      .fn()
      .mockResolvedValue(
        json({ id: "p-1", init_point: "http://127.0.0.1:9999/checkout/p-1" }, 201),
      );
    await expect(
      client(fetchImpl, "http://127.0.0.1:9999").createPreference(INPUT),
    ).rejects.toBeInstanceOf(MercadoPagoUnavailableError);
  });
});

describe("FakeMercadoPagoClient · preferencias, pagos demorados, vencimiento y monto", () => {
  const input = INPUT;

  it("createPreference devuelve un link con host de Mercado Pago; la misma clave de idempotencia devuelve la misma preferencia", async () => {
    const fake = new FakeMercadoPagoClient();
    const a = await fake.createPreference(input);
    const b = await fake.createPreference(input);
    expect(a).toEqual(b);
    expect(a.checkoutUrl).toMatch(/^https:\/\/www\.mercadopago\.com\.ar\//);
    expect(fake.preferences.size).toBe(1);
    const c = await fake.createPreference({ ...input, idempotencyKey: "otra" });
    expect(c.providerPreferenceId).not.toBe(a.providerPreferenceId);
  });

  it("payPreference + approveLater simulan la aprobacion demorada; searchPayments y getPayment la ven", async () => {
    const fake = new FakeMercadoPagoClient();
    await fake.createPreference(input);
    const payment = fake.payPreference(input.externalReference, {
      createdAt: new Date("2026-11-11T13:00:00.000Z"),
    });
    expect(payment).toMatchObject({ status: "pending", amount: 333_330, approvedAt: null });
    expect(await fake.getPayment(payment.providerPaymentId, "payment")).toMatchObject({
      status: "pending",
    });
    fake.approveLater(payment.providerPaymentId, new Date("2026-11-11T18:00:00.000Z"));
    const found = await fake.searchPayments({
      externalReference: input.externalReference,
      since: new Date("2026-11-11T00:00:00.000Z"),
    });
    expect(found).toEqual([
      expect.objectContaining({ status: "approved", approvedAt: "2026-11-11T18:00:00.000Z" }),
    ]);
    expect(() => fake.setPaymentStatus("no-existe", "approved")).toThrow();
  });

  it("expirePreference marca la preferencia y updateSubscriptionAmount registra el monto; ambos pueden fallar a pedido", async () => {
    const fake = new FakeMercadoPagoClient();
    const pref = await fake.createPreference(input);
    await fake.expirePreference(pref.providerPreferenceId, new Date());
    expect(fake.preferences.get(pref.providerPreferenceId)?.expired).toBe(true);
    fake.expireFails = true;
    await expect(
      fake.expirePreference(pref.providerPreferenceId, new Date()),
    ).rejects.toBeInstanceOf(MercadoPagoUnavailableError);
    await fake.updateSubscriptionAmount("pre-1", 5_000, "ARS");
    expect(fake.amountUpdates).toEqual([{ id: "pre-1", amount: 5_000 }]);
    fake.updateAmountFails = true;
    await expect(fake.updateSubscriptionAmount("pre-1", 6_000, "ARS")).rejects.toBeInstanceOf(
      MercadoPagoUnavailableError,
    );
    expect(fake.amountUpdates).toHaveLength(1);
  });

  it("un monto bajo el minimo del proveedor se rechaza (4xx) y una caida es transitoria", async () => {
    const fake = new FakeMercadoPagoClient();
    fake.preferenceMinimumAmount = 500_000;
    await expect(fake.createPreference(input)).rejects.toBeInstanceOf(MercadoPagoRejectedError);
    fake.preferenceMinimumAmount = null;
    fake.unavailable = true;
    await expect(fake.createPreference(input)).rejects.toBeInstanceOf(MercadoPagoUnavailableError);
    fake.reset();
    expect(fake.preferences.size).toBe(0);
    expect((await fake.createPreference(input)).providerPreferenceId).toBe("fake-pref-1");
  });
});
