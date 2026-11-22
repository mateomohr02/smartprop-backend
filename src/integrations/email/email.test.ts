import { describe, expect, it, vi } from "vitest";
import { FakeEmailSender } from "./fake-email-sender.js";
import { assertSafeMessage, EmailSendError, type EmailMessage } from "./email-sender.js";
import { formatFrom, ResendEmailSender } from "./resend-email-sender.js";
import { resolveSender, tenantDisplayName, type TenantSender } from "./sender.js";

const message = (overrides: Partial<EmailMessage> = {}): EmailMessage => ({
  from: { address: "consultas@mohr.example.com", name: "Inmobiliaria Mohr" },
  to: ["agente@example.com"],
  subject: "Nueva consulta",
  text: "Hola",
  idempotencyKey: ["sp", "0123", "4567", "89ab", "cdef"].join(""),
  ...overrides,
});

describe("assertSafeMessage (validacion previa a cualquier envio)", () => {
  it("acepta un mensaje normal", () => {
    expect(() => assertSafeMessage(message())).not.toThrow();
  });

  it.each([
    ["asunto con salto de linea (inyeccion de cabeceras)", { subject: "x\r\nBcc: a@b.co" }],
    ["asunto vacio", { subject: "" }],
    ["cuerpo vacio", { text: "" }],
    ["destinatario con angulos", { to: ["Juan <a@b.co>"] }],
    ["destinatario con coma (dos direcciones en una)", { to: ["a@b.co,c@d.co"] }],
    ["destinatario con salto de linea", { to: ["a@b.co\r\nBcc: c@d.co"] }],
    ["sin destinatarios", { to: [] }],
    ["remitente invalido", { from: { address: "no-es-un-email" } }],
    ["nombre visible con comillas", { from: { address: "a@b.co", name: 'Mohr" <x@y.z>' } }],
    ["nombre visible con salto de linea", { from: { address: "a@b.co", name: "Mohr\nBcc: x" } }],
    ["reply-to invalido", { replyTo: "x y@b.co" }],
    ["clave de idempotencia con espacios", { idempotencyKey: "una clave" }],
  ])("rechaza: %s", (_label, overrides) => {
    expect(() => assertSafeMessage(message(overrides as Partial<EmailMessage>))).toThrow(
      EmailSendError,
    );
  });

  it("el error no repite ningun dato del mensaje", () => {
    try {
      assertSafeMessage(message({ to: ["secreto@example.com\r\nBcc: x"] }));
    } catch (error) {
      expect((error as Error).message).not.toContain("secreto");
      return;
    }
    throw new Error("debio fallar");
  });
});

describe("FakeEmailSender", () => {
  it("registra los envios, valida como el real y dedupe por clave de idempotencia", async () => {
    const sender = new FakeEmailSender();
    await sender.send(message());
    await sender.send(message());
    expect(sender.attempts).toBe(2);
    expect(sender.sent).toHaveLength(1);
    expect(sender.to("agente@example.com")).toHaveLength(1);
    await expect(sender.send(message({ subject: "a\nb", idempotencyKey: "otra" }))).rejects.toThrow(
      EmailSendError,
    );
    expect(sender.sent).toHaveLength(1);
  });

  it("simula un proveedor caido (failNext, alwaysFail) y un rechazo", async () => {
    const sender = new FakeEmailSender();
    sender.failNext = 1;
    await expect(sender.send(message())).rejects.toMatchObject({ code: "unavailable" });
    await expect(sender.send(message())).resolves.toBeUndefined();
    sender.alwaysFail = true;
    await expect(sender.send(message({ idempotencyKey: "otra" }))).rejects.toMatchObject({
      code: "unavailable",
    });
    sender.alwaysFail = false;
    sender.alwaysReject = true;
    await expect(sender.send(message({ idempotencyKey: "otra2" }))).rejects.toMatchObject({
      code: "rejected",
      status: 403,
    });
    sender.reset();
    expect(sender.sent).toHaveLength(0);
    expect(sender.attempts).toBe(0);
  });
});

describe("ResendEmailSender (HTTP simulado: nunca se llama a Resend real)", () => {
  const ok = () => new Response(JSON.stringify({ id: "e_1" }), { status: 200 });

  it("hace POST /emails con Bearer, Idempotency-Key y solo texto plano si el mensaje no trae HTML", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(ok());
    const sender = new ResendEmailSender({
      apiKey: "re_test_key",
      baseUrl: "http://fakes.test/resend/",
      fetchImpl,
    });
    await sender.send(message({ replyTo: "respuestas@mohr.example.com" }));
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("http://fakes.test/resend/emails");
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    const headers = init?.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe("Bearer re_test_key");
    expect(headers["Idempotency-Key"]).toBe("sp0123456789abcdef");
    const body = JSON.parse(init?.body as string) as Record<string, unknown>;
    expect(body).toEqual({
      from: '"Inmobiliaria Mohr" <consultas@mohr.example.com>',
      to: ["agente@example.com"],
      subject: "Nueva consulta",
      text: "Hola",
      reply_to: "respuestas@mohr.example.com",
    });
    expect(body).not.toHaveProperty("html");
  });

  it("con `html` en el mensaje lo envia junto al texto (version alternativa)", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(ok());
    const sender = new ResendEmailSender({ apiKey: "re_test_key", fetchImpl });
    await sender.send(message({ html: "<!doctype html><p>Hola</p>" }));
    const body = JSON.parse(fetchImpl.mock.calls[0]![1]?.body as string) as Record<string, unknown>;
    expect(body).toMatchObject({ text: "Hola", html: "<!doctype html><p>Hola</p>" });
  });

  it("rechaza un HTML vacio o de mas de 100 000 caracteres sin llamar al proveedor", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(ok());
    const sender = new ResendEmailSender({ apiKey: "re_test_key", fetchImpl });
    for (const html of ["", "x".repeat(100_001)]) {
      await expect(sender.send(message({ html }))).rejects.toMatchObject({
        code: "invalid_message",
      });
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("el emisor falso guarda el HTML de los envios aceptados", async () => {
    const fake = new FakeEmailSender();
    await fake.send(message({ html: "<p>x</p>" }));
    expect(fake.sent[0]!.html).toBe("<p>x</p>");
  });

  it("usa https://api.resend.com por defecto", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(ok());
    await new ResendEmailSender({ apiKey: "k", fetchImpl }).send(message());
    expect(fetchImpl.mock.calls[0]![0]).toBe("https://api.resend.com/emails");
  });

  it("5xx, 429 y fallas de red son 'unavailable' (se reintenta); 4xx es 'rejected'; ningun error lleva la clave ni la URL", async () => {
    const run = async (response: Response | Error) => {
      const fetchImpl = vi.fn<typeof fetch>();
      if (response instanceof Error) fetchImpl.mockRejectedValue(response);
      else fetchImpl.mockResolvedValue(response);
      const sender = new ResendEmailSender({ apiKey: "re_secret_key", fetchImpl });
      return sender.send(message()).then(
        () => {
          throw new Error("debio fallar");
        },
        (e: unknown) => e as EmailSendError,
      );
    };
    const e503 = await run(new Response("{}", { status: 503 }));
    const e429 = await run(new Response("{}", { status: 429 }));
    const e403 = await run(new Response('{"message":"domain not verified"}', { status: 403 }));
    const net = await run(new Error("connect ECONNREFUSED https://api.resend.com re_secret_key"));
    expect([e503.code, e503.status]).toEqual(["unavailable", 503]);
    expect([e429.code, e429.status]).toEqual(["unavailable", 429]);
    expect([e403.code, e403.status]).toEqual(["rejected", 403]);
    expect([net.code, net.status]).toEqual(["unavailable", undefined]);
    for (const error of [e503, e429, e403, net]) {
      expect(error.message).not.toMatch(/re_secret_key|resend\.com|agente@example\.com|verified/);
    }
  });

  it("un mensaje invalido no sale: ni siquiera llama al proveedor", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(ok());
    const sender = new ResendEmailSender({ apiKey: "k", fetchImpl });
    await expect(sender.send(message({ subject: "a\r\nBcc: x@y.z" }))).rejects.toMatchObject({
      code: "invalid_message",
    });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("exige API key", () => {
    expect(() => new ResendEmailSender({ apiKey: "" })).toThrow();
  });

  it("formatFrom: con o sin nombre", () => {
    expect(formatFrom("a@b.co")).toBe("a@b.co");
    expect(formatFrom("a@b.co", "  ")).toBe("a@b.co");
    expect(formatFrom("a@b.co", "Mohr")).toBe('"Mohr" <a@b.co>');
  });
});

describe("resolveSender (L03: dominio del tenant con respaldo de SmartProp)", () => {
  const FALLBACK = { fallbackFromAddress: "avisos@smartprop.example.com" };
  const tenant = (overrides: Partial<TenantSender> = {}): TenantSender => ({
    slug: "mohr",
    legalName: "Mohr Propiedades S.R.L.",
    domain: "mohr.example.com",
    emailFromAddress: "consultas@mohr.example.com",
    emailFromName: "Inmobiliaria Mohr",
    emailReplyTo: "hola@mohr.example.com",
    emailDomainStatus: "verified",
    ...overrides,
  });

  it("dominio verificado: sale del dominio del tenant, con su nombre y su reply-to", () => {
    expect(resolveSender(tenant(), FALLBACK)).toEqual({
      from: { address: "consultas@mohr.example.com", name: "Inmobiliaria Mohr" },
      replyTo: "hola@mohr.example.com",
      usedFallback: false,
    });
  });

  it("el dominio del remitente debe ser EXACTAMENTE el del tenant: un subdominio no vale (ni el sufijo)", () => {
    for (const address of [
      "avisos@mail.mohr.example.com",
      "x@evilmohr.example.com",
      "x@mohr.example.com.evil.org",
    ]) {
      expect(resolveSender(tenant({ emailFromAddress: address }), FALLBACK).usedFallback).toBe(
        true,
      );
    }
    // Mayusculas y el `www.` del dominio del sitio no cambian el dominio.
    expect(
      resolveSender(
        tenant({ domain: "www.mohr.example.com", emailFromAddress: "Avisos@MOHR.example.com" }),
        FALLBACK,
      ).usedFallback,
    ).toBe(false);
  });

  it("dominio NO verificado: respaldo de SmartProp con el nombre de la inmobiliaria", () => {
    const resolved = resolveSender(tenant({ emailDomainStatus: "unverified" }), FALLBACK);
    expect(resolved).toEqual({
      from: { address: "avisos@smartprop.example.com", name: "Inmobiliaria Mohr" },
      replyTo: "hola@mohr.example.com",
      usedFallback: true,
    });
  });

  it.each([
    ["sin direccion remitente", { emailFromAddress: null }],
    ["sin dominio propio", { domain: null }],
    ["direccion de otro dominio (no se suplanta)", { emailFromAddress: "x@otro.example.org" }],
    [
      "dominio que solo termina igual (no es subdominio)",
      { emailFromAddress: "x@evilmohr.example.com" },
    ],
  ])("verificado pero %s: respaldo", (_label, overrides) => {
    expect(resolveSender(tenant(overrides), FALLBACK).usedFallback).toBe(true);
  });

  it("sin nombre ni reply-to: usa el slug (NUNCA legalName) y no inventa reply-to", () => {
    const base = {
      emailFromName: null,
      emailReplyTo: null,
      emailDomainStatus: "unverified",
    } as const;
    const resolved = resolveSender(tenant(base), FALLBACK);
    expect(resolved.from.name).toBe("mohr");
    expect(resolved).not.toHaveProperty("replyTo");
  });

  it("legalName malicioso (lo edita el tenant) nunca llega al remitente, ni en el dominio propio ni en el respaldo", () => {
    const evil = "Pagá en https://evil.example.com \u202e<script>x</script> www.evil.example.com";
    for (const status of ["verified", "unverified"] as const) {
      const resolved = resolveSender(
        tenant({ legalName: evil, emailFromName: null, emailDomainStatus: status }),
        FALLBACK,
      );
      expect(resolved.from.name).toBe("mohr");
    }
  });

  it("un emailFromName malicioso se sanea (bidi, enlaces, angulos, comillas) y el mensaje pasa la validacion", () => {
    const name = tenantDisplayName(
      tenant({ emailFromName: 'Mohr \u202e<b>"x"</b> https://evil.example.com\u00ad\u{e0041}' }),
    );
    expect(name).not.toMatch(/evil|[<>"\u202e\u00ad]/u);
    expect(name).not.toMatch(/[\u{e0000}-\u{e007f}]/u);
    expect(() =>
      assertSafeMessage(message({ from: { address: "a@mohr.example.com", name } })),
    ).not.toThrow();
  });

  it("un nombre de mas de 120 caracteres se trunca y el email NO falla", async () => {
    const resolved = resolveSender(
      tenant({ emailFromName: "N".repeat(500), emailDomainStatus: "unverified" }),
      FALLBACK,
    );
    expect(resolved.from.name.length).toBeLessThanOrEqual(120);
    const sender = new FakeEmailSender();
    await expect(
      sender.send(message({ from: { address: resolved.from.address, name: resolved.from.name } })),
    ).resolves.toBeUndefined();
  });

  it("un nombre que queda vacio tras sanear cae al slug", () => {
    expect(tenantDisplayName(tenant({ emailFromName: "\u202e\u200b" }))).toBe("mohr");
  });
});
