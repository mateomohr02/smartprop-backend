import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  FakeSiteRevalidator,
  HttpSiteRevalidator,
  RevalidateError,
  isValidSiteHost,
} from "./index.js";

const SECRET = randomBytes(12).toString("hex");
const request = {
  host: "inmo-ejemplo.com.ar",
  secret: SECRET,
  tags: ["tenant:t1:listings", "listing:l1"],
  idempotencyKey: "t1:revalidate:listing.updated:abc",
};

function fetchReturning(status: number): typeof fetch {
  return vi.fn(() => Promise.resolve(new Response(null, { status }))) as unknown as typeof fetch;
}

describe("HttpSiteRevalidator", () => {
  it("POST https://<host>/api/revalidate con el secreto, la clave de idempotencia y los tags; sin seguir redirecciones", async () => {
    const fetchImpl = fetchReturning(200);
    await new HttpSiteRevalidator({ fetchImpl }).revalidate(request);
    const [url, init] = vi.mocked(fetchImpl).mock.calls[0]!;
    expect(url).toBe("https://inmo-ejemplo.com.ar/api/revalidate");
    expect(init).toMatchObject({ method: "POST", redirect: "error" });
    const headers = init!.headers as Record<string, string>;
    expect(headers.Authorization).toBe(`Bearer ${SECRET}`);
    expect(headers["Idempotency-Key"]).toBe(request.idempotencyKey);
    expect(JSON.parse(init!.body as string)).toEqual({ tags: request.tags });
  });

  it.each([429, 500, 503])("%i es `unavailable` (se reintenta)", async (status) => {
    const error = await new HttpSiteRevalidator({ fetchImpl: fetchReturning(status) })
      .revalidate(request)
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ name: "RevalidateError", code: "unavailable", status });
  });

  it.each([401, 404])("%i es `rejected`", async (status) => {
    const error = await new HttpSiteRevalidator({ fetchImpl: fetchReturning(status) })
      .revalidate(request)
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "rejected", status });
  });

  it("un corte de red o timeout es `unavailable` y el error NO lleva la URL, el secreto ni los tags", async () => {
    const fetchImpl = vi.fn(() =>
      Promise.reject(new Error(`ECONNRESET https://inmo-ejemplo.com.ar/api/revalidate ${SECRET}`)),
    ) as unknown as typeof fetch;
    const error = (await new HttpSiteRevalidator({ fetchImpl })
      .revalidate(request)
      .catch((e: unknown) => e)) as RevalidateError;
    expect(error).toBeInstanceOf(RevalidateError);
    expect(error.code).toBe("unavailable");
    expect(JSON.stringify([error.message, error.stack?.split("\n")[0]])).not.toMatch(
      new RegExp(`inmo-ejemplo|${SECRET}|tenant:`),
    );
  });

  it.each([
    "localhost",
    "127.0.0.1",
    "10.0.0.5",
    "[::1]",
    "inmo.com:8080",
    "inmo.com/ruta",
    "user@inmo.com",
    "inmo",
    "-inmo.com",
    "",
  ])("rechaza el host %j sin llamar a la red", async (host) => {
    const fetchImpl = fetchReturning(200);
    const error = await new HttpSiteRevalidator({ fetchImpl })
      .revalidate({ ...request, host })
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "invalid_host" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("isValidSiteHost acepta dominios con subdominios", () => {
    expect(isValidSiteHost("www.inmo-ejemplo.com.ar")).toBe(true);
  });
});

describe("FakeSiteRevalidator", () => {
  it("registra las llamadas y simula fallos", async () => {
    const fake = new FakeSiteRevalidator();
    fake.failNext = 1;
    await expect(fake.revalidate(request)).rejects.toBeInstanceOf(RevalidateError);
    await fake.revalidate(request);
    expect(fake.calls).toHaveLength(2);
    expect(fake.calls[1]).toMatchObject({ host: request.host, tags: request.tags });
  });
});
