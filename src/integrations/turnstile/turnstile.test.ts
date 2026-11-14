import { describe, expect, it, vi } from "vitest";
import {
  CLOUDFLARE_TEST_TOKEN,
  CloudflareTurnstileVerifier,
  FAKE_TURNSTILE_TOKENS,
  FakeTurnstileVerifier,
  TURNSTILE_VERIFY_URL,
  createTurnstileVerifier,
} from "./index.js";

/**
 * Verificador de Turnstile (M5-02). Las pruebas NUNCA llaman a Cloudflare: el real recibe un `fetch` falso. Resultado
 * `valid` | `invalid` (token malo: 200 simulado) | `unavailable` (Cloudflare caido o mal configurado: 503).
 */

const SECRET = ["ts", "secreto", "de", "prueba", "0123456789"].join("-");
const TOKEN = ["token", "del", "visitante", "0123456789"].join("-");

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function verifierWith(fetchImpl: typeof fetch, timeoutMs?: number) {
  return new CloudflareTurnstileVerifier({
    secret: SECRET,
    fetchImpl,
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  });
}

describe("CloudflareTurnstileVerifier", () => {
  it("success=true -> valid, y el pedido es el documentado (POST form a siteverify, solo secret y response)", async () => {
    const fetchImpl = vi.fn<typeof fetch>(() => Promise.resolve(json({ success: true })));
    expect(await verifierWith(fetchImpl).verify(TOKEN)).toBe("valid");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(TURNSTILE_VERIFY_URL);
    expect(init?.method).toBe("POST");
    expect(init?.redirect).toBe("error");
    const sent = new URLSearchParams(String(init?.body));
    // NO manda la IP del visitante (`remoteip`): la IP solo vive en memoria para el rate limit.
    expect([...sent.keys()].sort()).toEqual(["response", "secret"]);
    expect(sent.get("response")).toBe(TOKEN);
    expect(sent.get("secret")).toBe(SECRET);
  });

  it.each([
    ["invalid-input-response"],
    ["missing-input-response"],
    ["timeout-or-duplicate"],
    ["invalid-input-response", "timeout-or-duplicate"],
  ])("success=false con %s -> invalid (el token no sirve)", async (...codes) => {
    const fetchImpl = (): Promise<Response> =>
      Promise.resolve(json({ success: false, "error-codes": codes }));
    expect(await verifierWith(fetchImpl).verify(TOKEN)).toBe("invalid");
  });

  it.each([
    [["invalid-input-secret"]],
    [["missing-input-secret"]],
    [["internal-error"]],
    [["bad-request"]],
    [["codigo-nuevo-de-cloudflare"]],
    [["invalid-input-response", "invalid-input-secret"]],
    [[]],
  ])(
    "success=false con codigos %j que no son del token -> unavailable (no se castiga al visitante)",
    async (codes) => {
      const fetchImpl = (): Promise<Response> =>
        Promise.resolve(json({ success: false, "error-codes": codes }));
      expect(await verifierWith(fetchImpl).verify(TOKEN)).toBe("unavailable");
    },
  );

  it("success=false sin el campo de codigos -> unavailable", async () => {
    expect(await verifierWith(() => Promise.resolve(json({ success: false }))).verify(TOKEN)).toBe(
      "unavailable",
    );
  });

  it.each([
    ["HTTP 500", () => Promise.resolve(new Response("boom", { status: 500 }))],
    ["HTTP 429", () => Promise.resolve(new Response("slow", { status: 429 }))],
    ["HTTP 403", () => Promise.resolve(new Response("no", { status: 403 }))],
    ["cuerpo que no es JSON", () => Promise.resolve(new Response("<html>", { status: 200 }))],
    ["JSON que no es un objeto", () => Promise.resolve(json("ok"))],
    ["JSON null", () => Promise.resolve(json(null))],
    ["forma inesperada (sin success)", () => Promise.resolve(json({ hola: 1 }))],
    ["success que no es booleano", () => Promise.resolve(json({ success: "true" }))],
    ["red caida", () => Promise.reject(new TypeError("fetch failed"))],
    ["redireccion rechazada", () => Promise.reject(new TypeError("redirect"))],
  ])("%s -> unavailable (nunca lanza)", async (_label, fetchImpl) => {
    expect(await verifierWith(fetchImpl as typeof fetch).verify(TOKEN)).toBe("unavailable");
  });

  it("timeout: si Cloudflare no responde a tiempo, unavailable", async () => {
    const hang = vi.fn<typeof fetch>(
      (_url, init) =>
        new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener("abort", () =>
            reject(new DOMException("t", "TimeoutError")),
          );
        }),
    );
    expect(await verifierWith(hang, 20).verify(TOKEN)).toBe("unavailable");
  });

  it("ni el token ni el secreto aparecen en ningun resultado (solo la etiqueta)", async () => {
    const result = await verifierWith(() =>
      Promise.reject(new Error(`falla ${SECRET} ${TOKEN}`)),
    ).verify(TOKEN);
    expect(result).toBe("unavailable");
    expect(result).not.toContain(SECRET);
  });

  it("sin clave secreta no se puede construir", () => {
    expect(() => new CloudflareTurnstileVerifier({ secret: "" })).toThrow();
  });
});

describe("FakeTurnstileVerifier", () => {
  it("solo el token valido del falso pasa; el de caida simula Cloudflare caido; todo lo demas es invalido", async () => {
    const fake = new FakeTurnstileVerifier();
    expect(await fake.verify(FAKE_TURNSTILE_TOKENS.valid)).toBe("valid");
    expect(await fake.verify(FAKE_TURNSTILE_TOKENS.invalid)).toBe("invalid");
    expect(await fake.verify(FAKE_TURNSTILE_TOKENS.unavailable)).toBe("unavailable");
    expect(await fake.verify("cualquier-otro")).toBe("invalid");
    // El token que da el widget con las claves de sitio de PRUEBA de Cloudflare (lo usa el E2E del sitio) tambien es valido.
    expect(await fake.verify(CLOUDFLARE_TEST_TOKEN)).toBe("valid");
    expect(fake.calls).toHaveLength(5);
  });

  it("`forced` fija el resultado de todas las llamadas y `reset` lo limpia", async () => {
    const fake = new FakeTurnstileVerifier();
    fake.forced = "unavailable";
    expect(await fake.verify(FAKE_TURNSTILE_TOKENS.valid)).toBe("unavailable");
    fake.reset();
    expect(fake.calls).toEqual([]);
    expect(await fake.verify(FAKE_TURNSTILE_TOKENS.valid)).toBe("valid");
  });
});

describe("createTurnstileVerifier", () => {
  it("con clave devuelve el real; sin clave, el falso", () => {
    expect(createTurnstileVerifier(SECRET)).toBeInstanceOf(CloudflareTurnstileVerifier);
    expect(createTurnstileVerifier(undefined)).toBeInstanceOf(FakeTurnstileVerifier);
  });
});
