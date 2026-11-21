import { describe, expect, it, vi } from "vitest";
import {
  makeKeyPair,
  signToken,
  TEST_CLIENT_ID,
  TEST_ISSUER,
  validClaims,
} from "../../../test-utils/google-id-token.js";
import { FakeClock } from "../../shared/clock/index.js";
import { FakeGoogleOAuthProvider } from "./fake-google-oauth.js";
import { endpointsFromBase, GoogleOidcProvider } from "./google-oidc-provider.js";
import { JwksCache, verifyIdToken, type IdTokenRejection } from "./id-token.js";

const NOW = new Date("2026-11-21T12:00:00Z");
const nowSeconds = Math.floor(NOW.getTime() / 1000);
const key = makeKeyPair();
const otherKey = makeKeyPair("test-kid-1"); // misma kid, otra clave: la firma no corresponde
const lookup = async (kid: string) => (kid === key.kid ? key.publicKey : null);
const expected = {
  issuers: [TEST_ISSUER, "accounts.google.com"],
  clientId: TEST_CLIENT_ID,
  nonce: "nonce-de-prueba",
  now: NOW,
};

async function reject(token: string): Promise<IdTokenRejection | "ok"> {
  const result = await verifyIdToken(token, lookup, expected);
  return result.ok ? "ok" : result.reason;
}

describe("verifyIdToken (D28)", () => {
  it("acepta un id_token valido y devuelve solo sub, email y verificacion", async () => {
    const result = await verifyIdToken(signToken(validClaims(nowSeconds), key), lookup, expected);
    expect(result).toEqual({
      ok: true,
      identity: { sub: "google-sub-1234567890", email: "ana@example.com", emailVerified: true },
    });
  });

  it("acepta el iss sin esquema que tambien publica Google", async () => {
    const token = signToken(validClaims(nowSeconds, { iss: "accounts.google.com" }), key);
    expect(await reject(token)).toBe("ok");
  });

  it("email_verified como texto 'true': solo con el proveedor falso; por defecto (Google real) solo el booleano", async () => {
    const token = signToken(validClaims(nowSeconds, { email_verified: "true" }), key);
    expect(await reject(token)).toBe("email_unverified");
    const fake = await verifyIdToken(token, lookup, { ...expected, acceptTextEmailVerified: true });
    expect(fake.ok).toBe(true);
    // El texto "false" y cualquier otro valor siguen rechazados aun con el proveedor falso.
    for (const value of ["false", "yes", 1]) {
      const bad = signToken(validClaims(nowSeconds, { email_verified: value }), key);
      expect(
        (await verifyIdToken(bad, lookup, { ...expected, acceptTextEmailVerified: true })).ok,
      ).toBe(false);
    }
  });

  it("rechaza una firma invalida (otra clave con la misma kid)", async () => {
    expect(await reject(signToken(validClaims(nowSeconds), otherKey))).toBe("signature");
  });

  it("rechaza un payload alterado despues de firmar", async () => {
    const [header, , signature] = signToken(validClaims(nowSeconds), key).split(".");
    const forged = Buffer.from(
      JSON.stringify(validClaims(nowSeconds, { email: "otra@example.com" })),
    ).toString("base64url");
    expect(await reject(`${header}.${forged}.${signature}`)).toBe("signature");
  });

  it("rechaza aud distinto", async () => {
    expect(await reject(signToken(validClaims(nowSeconds, { aud: "otro-client" }), key))).toBe(
      "audience",
    );
  });

  it("con varias audiencias exige azp igual al client id", async () => {
    const aud = [TEST_CLIENT_ID, "otro"];
    expect(await reject(signToken(validClaims(nowSeconds, { aud, azp: "otro" }), key))).toBe(
      "audience",
    );
    expect(await reject(signToken(validClaims(nowSeconds, { aud }), key))).toBe("ok");
  });

  it("rechaza iss distinto", async () => {
    expect(
      await reject(signToken(validClaims(nowSeconds, { iss: "https://evil.example.com" }), key)),
    ).toBe("issuer");
  });

  it("rechaza nonce distinto o ausente", async () => {
    expect(await reject(signToken(validClaims(nowSeconds, { nonce: "otro" }), key))).toBe("nonce");
    expect(await reject(signToken(validClaims(nowSeconds, { nonce: undefined }), key))).toBe(
      "nonce",
    );
  });

  it("rechaza un token vencido (mas alla de la tolerancia de reloj) y tolera segundos de diferencia", async () => {
    expect(await reject(signToken(validClaims(nowSeconds, { exp: nowSeconds - 120 }), key))).toBe(
      "expired",
    );
    expect(await reject(signToken(validClaims(nowSeconds, { exp: nowSeconds - 10 }), key))).toBe(
      "ok",
    );
  });

  it("rechaza un token emitido en el futuro", async () => {
    expect(await reject(signToken(validClaims(nowSeconds, { iat: nowSeconds + 600 }), key))).toBe(
      "not_yet_valid",
    );
  });

  it("rechaza email_verified falso, ausente o de otro tipo", async () => {
    for (const value of [false, undefined, "false", 1, "yes"]) {
      expect(await reject(signToken(validClaims(nowSeconds, { email_verified: value }), key))).toBe(
        "email_unverified",
      );
    }
  });

  it("rechaza sin email o sin sub", async () => {
    expect(await reject(signToken(validClaims(nowSeconds, { email: undefined }), key))).toBe(
      "email",
    );
    expect(await reject(signToken(validClaims(nowSeconds, { sub: "" }), key))).toBe("subject");
  });

  it("solo admite RS256 (ni none ni HS256)", async () => {
    const claims = Buffer.from(JSON.stringify(validClaims(nowSeconds))).toString("base64url");
    for (const alg of ["none", "HS256", "RS512"]) {
      const header = Buffer.from(JSON.stringify({ alg, kid: key.kid })).toString("base64url");
      expect(await reject(`${header}.${claims}.firma`)).toBe("algorithm");
    }
  });

  it("rechaza una kid desconocida y un token mal formado", async () => {
    expect(await reject(signToken(validClaims(nowSeconds), { ...key, kid: "otra-kid" }))).toBe(
      "unknown_key",
    );
    for (const token of ["", "a.b", "a.b.c.d", "no es un jwt", "x".repeat(9000)]) {
      expect(await reject(token)).toBe("malformed");
    }
  });
});

function jwksResponse(keys: unknown[], headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify({ keys }), { status: 200, headers });
}

describe("JwksCache", () => {
  it("cachea las claves y no vuelve a descargar mientras no vencen", async () => {
    const clock = new FakeClock(NOW.toISOString());
    const fetchImpl = vi.fn(async () =>
      jwksResponse([key.jwk], { "cache-control": "max-age=600" }),
    );
    const cache = new JwksCache({ url: "https://jwks.test/keys", clock, fetchImpl });
    expect(await cache.lookup(key.kid)).not.toBeNull();
    expect(await cache.lookup(key.kid)).not.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    clock.advance(601_000);
    expect(await cache.lookup(key.kid)).not.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("una kid desconocida descarga una vez por ventana de enfriamiento (rotacion sin hammering)", async () => {
    const clock = new FakeClock(NOW.toISOString());
    const rotated = makeKeyPair("kid-nueva");
    let keys: unknown[] = [key.jwk];
    const fetchImpl = vi.fn(async () => jwksResponse(keys));
    const cache = new JwksCache({ url: "https://jwks.test/keys", clock, fetchImpl });
    await cache.lookup(key.kid);
    expect(await cache.lookup("kid-nueva")).toBeNull();
    expect(await cache.lookup("kid-nueva")).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    keys = [key.jwk, rotated.jwk];
    clock.advance(61_000);
    expect(await cache.lookup("kid-nueva")).not.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("una descarga fallida no borra las claves que ya tenia", async () => {
    const clock = new FakeClock(NOW.toISOString());
    let fail = false;
    const fetchImpl = vi.fn(async () => {
      if (fail) throw new Error("red caida");
      return jwksResponse([key.jwk], { "cache-control": "max-age=60" });
    });
    const cache = new JwksCache({ url: "https://jwks.test/keys", clock, fetchImpl });
    await cache.lookup(key.kid);
    fail = true;
    clock.advance(3_600_000);
    expect(await cache.lookup(key.kid)).not.toBeNull();
  });

  it("ignora claves que no son RSA de firma", async () => {
    const clock = new FakeClock(NOW.toISOString());
    const fetchImpl = vi.fn(async () =>
      jwksResponse([
        { kid: "x", kty: "EC" },
        { ...key.jwk, kid: "enc", use: "enc" },
      ]),
    );
    const cache = new JwksCache({ url: "https://jwks.test/keys", clock, fetchImpl });
    expect(await cache.lookup("x")).toBeNull();
    expect(await cache.lookup("enc")).toBeNull();
  });
});

describe("GoogleOidcProvider", () => {
  const options = {
    clientId: TEST_CLIENT_ID,
    clientSecret: "secreto-de-prueba",
    redirectUri: "http://127.0.0.1:7100/api/v1/auth/google/callback",
  };

  function provider(fetchImpl: typeof fetch) {
    return new GoogleOidcProvider({
      ...options,
      clock: new FakeClock(NOW.toISOString()),
      fetchImpl,
    });
  }

  /** Google falso: JWKS y token en un solo `fetch`. */
  function googleFetch(idToken: () => string, tokenStatus = 200): typeof fetch {
    return vi.fn(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.includes("googleapis.com/oauth2/v3/certs")) return jwksResponse([key.jwk]);
      if (url.includes("oauth2.googleapis.com/token")) {
        return tokenStatus === 200
          ? new Response(JSON.stringify({ id_token: idToken(), access_token: "a" }))
          : new Response("{}", { status: tokenStatus });
      }
      throw new Error(`URL inesperada ${url}`);
    }) as unknown as typeof fetch;
  }

  it("arma la URL con authorization code + PKCE S256, scope openid email y sin el secreto", () => {
    const url = new URL(
      provider(vi.fn() as unknown as typeof fetch).authorizationUrl({
        state: "S",
        nonce: "N",
        codeChallenge: "C",
      }),
    );
    expect(url.origin + url.pathname).toBe("https://accounts.google.com/o/oauth2/v2/auth");
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      client_id: TEST_CLIENT_ID,
      redirect_uri: options.redirectUri,
      response_type: "code",
      scope: "openid email",
      state: "S",
      nonce: "N",
      code_challenge: "C",
      code_challenge_method: "S256",
    });
    expect(url.toString()).not.toContain("secreto-de-prueba");
  });

  it("canjea el codigo con el verifier y valida el id_token", async () => {
    const fetchImpl = googleFetch(() => signToken(validClaims(nowSeconds), key));
    const identity = await provider(fetchImpl).exchangeCode({
      code: "codigo",
      codeVerifier: "verifier",
      nonce: "nonce-de-prueba",
    });
    expect(identity).toEqual({
      sub: "google-sub-1234567890",
      email: "ana@example.com",
      emailVerified: true,
    });
    const tokenCall = (fetchImpl as unknown as ReturnType<typeof vi.fn>).mock.calls.find(([url]) =>
      String(url).includes("/token"),
    );
    const body = new URLSearchParams(String((tokenCall?.[1] as RequestInit).body));
    expect(body.get("code_verifier")).toBe("verifier");
    expect(body.get("grant_type")).toBe("authorization_code");
    expect((tokenCall?.[1] as RequestInit).redirect).toBe("error");
  });

  it("devuelve null (sin lanzar) ante nonce distinto, token invalido, error HTTP o red caida", async () => {
    const input = { code: "c", codeVerifier: "v", nonce: "nonce-de-prueba" };
    expect(
      await provider(googleFetch(() => signToken(validClaims(nowSeconds), key))).exchangeCode({
        ...input,
        nonce: "otro",
      }),
    ).toBeNull();
    expect(
      await provider(googleFetch(() => signToken(validClaims(nowSeconds), otherKey))).exchangeCode(
        input,
      ),
    ).toBeNull();
    expect(await provider(googleFetch(() => "", 400)).exchangeCode(input)).toBeNull();
    const down = vi.fn(async () => {
      throw new Error("ECONNRESET con datos sensibles");
    }) as unknown as typeof fetch;
    expect(await provider(down).exchangeCode(input)).toBeNull();
  });

  it("el texto 'true' en email_verified se rechaza con Google real y se admite con endpoints propios (proveedor falso)", async () => {
    const input = { code: "c", codeVerifier: "v", nonce: "nonce-de-prueba" };
    const fetchFor = (iss: string) =>
      vi.fn(async (url: string | URL | Request) =>
        String(url).includes("/token")
          ? new Response(
              JSON.stringify({
                id_token: signToken(validClaims(nowSeconds, { email_verified: "true", iss }), key),
              }),
            )
          : jwksResponse([key.jwk]),
      ) as unknown as typeof fetch;
    const real = new GoogleOidcProvider({
      ...options,
      clock: new FakeClock(NOW.toISOString()),
      fetchImpl: fetchFor(TEST_ISSUER),
    });
    expect(await real.exchangeCode(input)).toBeNull();
    const fake = new GoogleOidcProvider({
      ...options,
      clock: new FakeClock(NOW.toISOString()),
      fetchImpl: fetchFor("http://fake.test/google"),
      endpoints: endpointsFromBase("http://fake.test/google"),
    });
    expect(await fake.exchangeCode(input)).not.toBeNull();
  });

  it("exige client id, secreto y redirect URI", () => {
    expect(
      () =>
        new GoogleOidcProvider({
          ...options,
          clientSecret: "",
          clock: new FakeClock(NOW.toISOString()),
        }),
    ).toThrow();
  });
});

describe("FakeGoogleOAuthProvider", () => {
  it("verifica el PKCE y usa cada codigo una sola vez", async () => {
    const fake = new FakeGoogleOAuthProvider();
    const { createHash } = await import("node:crypto");
    const verifier = "v".repeat(43);
    fake.authorizationUrl({
      state: "s",
      nonce: "n",
      codeChallenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    const identity = { sub: "s1", email: "a@example.com", emailVerified: true };
    fake.registerCode("c1", identity);
    expect(await fake.exchangeCode({ code: "c1", codeVerifier: "otro", nonce: "n" })).toBeNull();
    fake.registerCode("c1", identity);
    expect(await fake.exchangeCode({ code: "c1", codeVerifier: verifier, nonce: "n" })).toEqual(
      identity,
    );
    expect(await fake.exchangeCode({ code: "c1", codeVerifier: verifier, nonce: "n" })).toBeNull();
  });
});
