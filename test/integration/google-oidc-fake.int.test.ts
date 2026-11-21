import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  endpointsFromBase,
  GoogleOidcProvider,
} from "../../src/integrations/google-oauth/index.js";
import { SystemClock } from "../../src/shared/clock/index.js";
import { startFakesServer, type FakesServer } from "../../test-utils/fakes-server.js";

/**
 * La implementacion REAL (`GoogleOidcProvider`) contra el proveedor OIDC falso del servidor de fakes: el mismo camino
 * que usan la demo y los E2E (`GOOGLE_OIDC_BASE_URL`). Ejerce de verdad la firma RS256 con JWKS, `iss`, `aud`, `exp`
 * y `nonce`, y el PKCE. No sale nada a internet.
 */
/** Credenciales PUBLICAS de prueba del servidor de fakes (infra/fakes/src/services.ts, TEST_KEYS); armadas aca porque la API no importa de infra. */
const TEST_KEYS = {
  googleClientId: ["smartprop-test", "apps", "googleusercontent", "fake"].join("."),
  googleClientSecret: ["test", "google", "client", "secret"].join("-"),
};

describe("proveedor OIDC falso del servidor de fakes (D28)", () => {
  let fakes: FakesServer;
  let base: string;
  const redirectUri = "http://127.0.0.1:7100/api/v1/auth/google/callback";
  const ana = { sub: "sub-ana-0001", email: "ana@example.com", name: "Ana", emailVerified: true };

  beforeAll(async () => {
    fakes = await startFakesServer();
    base = `${fakes.origin}/google`;
  });
  afterAll(async () => {
    await fakes?.stop();
  });
  beforeEach(async () => {
    await put({ accounts: [ana] });
  });

  async function put(body: object): Promise<void> {
    const res = await fetch(`${base}/__control/accounts`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    expect(res.status).toBe(200);
  }
  const fault = (name: string) =>
    fetch(`${base}/__control/token-fault`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ fault: name }),
    });

  const provider = (overrides: { clientSecret?: string } = {}) =>
    new GoogleOidcProvider({
      clientId: TEST_KEYS.googleClientId,
      clientSecret: overrides.clientSecret ?? TEST_KEYS.googleClientSecret,
      redirectUri,
      clock: new SystemClock(),
      endpoints: endpointsFromBase(base),
    });

  /** Navegador: pantalla de eleccion + eleccion de la cuenta. Devuelve el codigo y lo que hay que mandar al canje. */
  async function signIn(p = provider(), account = ana.email) {
    const verifier = randomBytes(32).toString("base64url");
    const nonce = randomBytes(16).toString("base64url");
    const state = randomBytes(16).toString("base64url");
    const authorizeUrl = p.authorizationUrl({
      state,
      nonce,
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    const page = await fetch(authorizeUrl);
    expect(page.status).toBe(200);
    const html = await page.text();
    expect(html).toContain("Elegir una cuenta");
    const chooseUrl = new URL(authorizeUrl.replace("/authorize", "/choose"));
    chooseUrl.searchParams.set("account", account);
    const chosen = await fetch(chooseUrl, { redirect: "manual" });
    expect(chosen.status).toBe(302);
    const back = new URL(chosen.headers.get("location")!);
    expect(back.origin + back.pathname).toBe(redirectUri);
    expect(back.searchParams.get("state")).toBe(state);
    return { code: back.searchParams.get("code")!, verifier, nonce, html };
  }

  it("flujo completo: pantalla de cuentas, eleccion, canje con PKCE y validacion del id_token", async () => {
    const { code, verifier, nonce, html } = await signIn();
    expect(html).toContain("Ana (ana@example.com)");
    const identity = await provider().exchangeCode({ code, codeVerifier: verifier, nonce });
    expect(identity).toEqual({ sub: ana.sub, email: ana.email, emailVerified: true });
  });

  it("el codigo se canjea una sola vez", async () => {
    const flow = await signIn();
    const input = { code: flow.code, codeVerifier: flow.verifier, nonce: flow.nonce };
    expect(await provider().exchangeCode(input)).not.toBeNull();
    expect(await provider().exchangeCode(input)).toBeNull();
  });

  it("PKCE: un verifier que no corresponde al challenge falla", async () => {
    const flow = await signIn();
    expect(
      await provider().exchangeCode({
        code: flow.code,
        codeVerifier: randomBytes(32).toString("base64url"),
        nonce: flow.nonce,
      }),
    ).toBeNull();
  });

  it("un secreto de cliente incorrecto falla", async () => {
    const flow = await signIn();
    expect(
      await provider({ clientSecret: "incorrecto" }).exchangeCode({
        code: flow.code,
        codeVerifier: flow.verifier,
        nonce: flow.nonce,
      }),
    ).toBeNull();
  });

  it.each(["bad_signature", "wrong_nonce", "wrong_audience", "expired", "email_unverified"])(
    "id_token con defecto %s: la API lo rechaza (y el defecto se consume)",
    async (name) => {
      expect((await fault(name)).status).toBe(201);
      const bad = await signIn();
      expect(
        await provider().exchangeCode({
          code: bad.code,
          codeVerifier: bad.verifier,
          nonce: bad.nonce,
        }),
      ).toBeNull();
      const good = await signIn();
      expect(
        await provider().exchangeCode({
          code: good.code,
          codeVerifier: good.verifier,
          nonce: good.nonce,
        }),
      ).not.toBeNull();
    },
  );

  it("cuenta con email sin verificar: el id_token lo dice y la API lo rechaza", async () => {
    await put({ accounts: [{ ...ana, emailVerified: false }] });
    const flow = await signIn();
    expect(
      await provider().exchangeCode({
        code: flow.code,
        codeVerifier: flow.verifier,
        nonce: flow.nonce,
      }),
    ).toBeNull();
  });

  it("la pantalla rechaza un client_id ajeno y un redirect_uri que no sea de loopback", async () => {
    const good = new URL(
      provider().authorizationUrl({ state: "s", nonce: "n", codeChallenge: "c" }),
    );
    expect((await fetch(good)).status).toBe(200);
    const foreignClient = new URL(good);
    foreignClient.searchParams.set("client_id", "otro");
    expect((await fetch(foreignClient)).status).toBe(400);
    const foreignRedirect = new URL(good);
    foreignRedirect.searchParams.set("redirect_uri", "https://evil.example/callback");
    expect((await fetch(foreignRedirect)).status).toBe(400);
  });

  it("cancelar vuelve al redirect_uri con error=access_denied y el mismo state", async () => {
    const url = new URL(
      provider().authorizationUrl({ state: "estado-1", nonce: "n", codeChallenge: "c" }),
    );
    const cancel = new URL(url.toString().replace("/authorize", "/choose"));
    cancel.searchParams.set("cancel", "1");
    const res = await fetch(cancel, { redirect: "manual" });
    const back = new URL(res.headers.get("location")!);
    expect(back.searchParams.get("error")).toBe("access_denied");
    expect(back.searchParams.get("state")).toBe("estado-1");
  });
});
