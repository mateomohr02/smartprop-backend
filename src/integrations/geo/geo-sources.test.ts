import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type FakesServer, startFakesServer } from "../../../test-utils/fakes-server.js";
import { FakeGeoSource } from "./fake-geo-source.js";
import { GeoSourceError } from "./geo-source.js";
import { createGeoSource, GeorefSource, IbgeSource } from "./index.js";
import { getJson } from "./http-json.js";

/**
 * Las implementaciones reales de GeoSource se prueban contra el servidor de fakes de `infra/fakes`
 * (nunca contra Georef o IBGE reales). Sin esperas reales entre reintentos (`sleep` anulado).
 */
const noSleep = (): Promise<void> => Promise.resolve();

describe("GeoSource contra el servidor de fakes", () => {
  let fakes: FakesServer;
  let georef: GeorefSource;
  let ibge: IbgeSource;

  beforeAll(async () => {
    fakes = await startFakesServer();
    georef = new GeorefSource({ baseUrl: fakes.georefBaseUrl, sleep: noSleep });
    ibge = new IbgeSource({ baseUrl: fakes.ibgeBaseUrl, sleep: noSleep });
  }, 60_000);

  afterAll(async () => {
    await fakes.stop();
  });

  beforeEach(async () => {
    await fakes.reset();
  });

  describe("GeorefSource", () => {
    it("traduce provincias al formato neutro conservando tildes y ñ", async () => {
      const provinces = await georef.listProvinces();
      expect(provinces).toContainEqual({ externalId: "30", name: "Entre Ríos" });
      expect(provinces).toContainEqual({ externalId: "14", name: "Córdoba" });
      expect(provinces.map((p) => p.externalId)).toContain("54");
      expect(georef.source).toBe("georef");
    });

    it("lista los departamentos de una provincia con su padre", async () => {
      const departments = await georef.listDepartments("30");
      expect(departments.map((d) => d.externalId)).toEqual(["30008", "30015", "30056", "30084"]);
      expect(departments.every((d) => d.provinceExternalId === "30")).toBe(true);
    });

    it("lista las localidades con departamento, provincia y categoria", async () => {
      const localities = await georef.listLocalities("82");
      const canada = localities.find((l) => l.name === "Cañada de Gómez");
      expect(canada).toEqual({
        externalId: "82056030",
        name: "Cañada de Gómez",
        departmentExternalId: "82056",
        provinceExternalId: "82",
        category: "Localidad simple",
      });
    });

    it("pagina con inicio/max hasta cubrir el total (sin repetir ni perder filas)", async () => {
      const paged = new GeorefSource({
        baseUrl: fakes.georefBaseUrl,
        pageSize: 2,
        sleep: noSleep,
      });
      const all = await georef.listLocalities("30");
      const viaPages = await paged.listLocalities("30");
      expect(viaPages).toEqual(all);
      expect(all).toHaveLength(6);
      const log = (await fakes.requests("georef")).filter((r) => r.path.includes("/localidades"));
      // 6 filas con paginas de 2 = 3 pedidos del cliente paginado + 1 del cliente de pagina completa.
      expect(log).toHaveLength(4);
      expect(log.some((r) => r.path.includes("inicio=4"))).toBe(true);
    });

    it("pide `campos` y `max` (no depende de los valores por defecto de la API)", async () => {
      await georef.listDepartments("14");
      const [request] = await fakes.requests("georef");
      expect(request?.path).toContain("max=5000");
      expect(request?.path).toContain("campos=");
      expect(request?.path).toContain("provincia=14");
    });

    it("reintenta ante 5xx y se recupera", async () => {
      await fakes.injectFault("georef", 503, 2);
      const provinces = await georef.listProvinces();
      expect(provinces.length).toBeGreaterThan(0);
      const log = await fakes.requests("georef");
      expect(log.map((r) => r.status)).toEqual([503, 503, 200]);
    });

    it("agota los reintentos (acotados) y falla con `unavailable`", async () => {
      await fakes.injectFault("georef", 500);
      const failure = await georef.listProvinces().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(GeoSourceError);
      expect(failure).toMatchObject({ code: "unavailable", status: 500 });
      expect(await fakes.requests("georef")).toHaveLength(3);
    });

    it("un 4xx no se reintenta (400 de max fuera de rango)", async () => {
      const bad = new GeorefSource({
        baseUrl: fakes.georefBaseUrl,
        pageSize: 5000,
        sleep: noSleep,
      });
      // Fuerza un 400 real del fake con una falla inyectada en lugar de un parametro invalido.
      await fakes.injectFault("georef", 400);
      const failure = await bad.listProvinces().catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "http_error", status: 400 });
      expect(await fakes.requests("georef")).toHaveLength(1);
    });

    it("corta por timeout y reintenta de forma acotada", async () => {
      await fakes.setLatency("georef", 400);
      const slow = new GeorefSource({
        baseUrl: fakes.georefBaseUrl,
        timeoutMs: 60,
        maxAttempts: 2,
        sleep: noSleep,
      });
      const failure = await slow.listProvinces().catch((error: unknown) => error);
      expect(failure).toMatchObject({ code: "unavailable" });
      expect(String((failure as Error).message)).toContain("timeout");
    });

    it("una respuesta con otra forma falla con `invalid_shape` (no inventa datos)", async () => {
      const fetchImpl = vi.fn(() =>
        Promise.resolve(
          Response.json({ provincias: [{ id: "30" }], total: 1, cantidad: 1, inicio: 0 }),
        ),
      );
      const source = new GeorefSource({ fetchImpl: fetchImpl as unknown as typeof fetch });
      await expect(source.listProvinces()).rejects.toMatchObject({ code: "invalid_shape" });
    });

    it("no se cuelga si la API devuelve una pagina vacia con total mayor", async () => {
      const fetchImpl = vi.fn(() =>
        Promise.resolve(Response.json({ provincias: [], total: 10, cantidad: 0, inicio: 0 })),
      );
      const source = new GeorefSource({ fetchImpl: fetchImpl as unknown as typeof fetch });
      await expect(source.listProvinces()).resolves.toEqual([]);
      expect(fetchImpl).toHaveBeenCalledTimes(1);
    });
  });

  describe("IbgeSource", () => {
    it("traduce estados (UF -> provincia) con id numerico como texto", async () => {
      const provinces = await ibge.listProvinces();
      expect(provinces).toContainEqual({ externalId: "42", name: "Santa Catarina" });
      expect(provinces).toContainEqual({ externalId: "41", name: "Paraná" });
      expect(ibge.source).toBe("ibge");
    });

    it("traduce microrregioes (-> departamento) con el estado de pertenencia", async () => {
      const departments = await ibge.listDepartments("42");
      expect(departments).toEqual([
        { externalId: "42001", name: "São Miguel do Oeste", provinceExternalId: "42" },
        { externalId: "42016", name: "Florianópolis", provinceExternalId: "42" },
      ]);
    });

    it("traduce municipios (-> localidad) con su microrregiao y estado, conservando ã/ç/é", async () => {
      const localities = await ibge.listLocalities("42");
      expect(localities).toContainEqual({
        externalId: "4217303",
        name: "São Miguel do Oeste",
        departmentExternalId: "42001",
        provinceExternalId: "42",
      });
      expect(localities.map((l) => l.name)).toContain("Florianópolis");
    });

    it("un municipio sin microrregiao falla con `invalid_shape` (no se asigna uno inventado)", async () => {
      await expect(ibge.listLocalities("43")).rejects.toMatchObject({ code: "invalid_shape" });
    });

    it("un estado inexistente devuelve lista vacia, como la API real", async () => {
      await expect(ibge.listLocalities("99")).resolves.toEqual([]);
      await expect(ibge.listDepartments("99")).resolves.toEqual([]);
    });

    it("reintenta ante 5xx y falla tras agotar los reintentos", async () => {
      await fakes.injectFault("ibge", 502, 1);
      expect((await ibge.listProvinces()).length).toBeGreaterThan(0);
      expect((await fakes.requests("ibge")).map((r) => r.status)).toEqual([502, 200]);

      await fakes.reset();
      await fakes.injectFault("ibge", 503);
      await expect(ibge.listProvinces()).rejects.toMatchObject({ code: "unavailable" });
      expect(await fakes.requests("ibge")).toHaveLength(3);
    });

    it("corta por timeout", async () => {
      await fakes.setLatency("ibge", 400);
      const slow = new IbgeSource({
        baseUrl: fakes.ibgeBaseUrl,
        timeoutMs: 60,
        maxAttempts: 2,
        sleep: noSleep,
      });
      await expect(slow.listProvinces()).rejects.toMatchObject({ code: "unavailable" });
    });
  });

  it("createGeoSource elige la implementacion por fuente", () => {
    expect(createGeoSource("georef")).toBeInstanceOf(GeorefSource);
    expect(createGeoSource("ibge")).toBeInstanceOf(IbgeSource);
  });
});

describe("getJson (reintento acotado, sin red)", () => {
  const url = new URL("http://example.invalid/x");

  it("espera con backoff exponencial entre intentos", async () => {
    const sleeps: number[] = [];
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 500 }))
      .mockResolvedValueOnce(new Response("", { status: 429 }))
      .mockResolvedValueOnce(Response.json({ ok: true }));
    const result = await getJson(url, {
      baseDelayMs: 100,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: (ms) => {
        sleeps.push(ms);
        return Promise.resolve();
      },
    });
    expect(result).toEqual({ ok: true });
    expect(sleeps).toEqual([100, 200]);
  });

  it("reintenta ante un corte de red y falla con `unavailable`", async () => {
    const fetchImpl = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    await expect(
      getJson(url, { fetchImpl: fetchImpl as unknown as typeof fetch, sleep: noSleep }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it("maxAttempts=1 no reintenta", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("", { status: 503 }));
    await expect(
      getJson(url, {
        maxAttempts: 1,
        fetchImpl: fetchImpl as unknown as typeof fetch,
        sleep: noSleep,
      }),
    ).rejects.toMatchObject({ code: "unavailable" });
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("un cuerpo que no es JSON falla con `invalid_shape`", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("<html>", { status: 200 }));
    await expect(
      getJson(url, { fetchImpl: fetchImpl as unknown as typeof fetch, sleep: noSleep }),
    ).rejects.toMatchObject({ code: "invalid_shape" });
  });

  it("el mensaje de error no incluye el cuerpo de la respuesta", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("dato-sensible", { status: 404 }));
    const failure = await getJson(url, {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      sleep: noSleep,
    }).then(
      () => new Error("no fallo"),
      (error: unknown) => error as Error,
    );
    expect(failure.message).not.toContain("dato-sensible");
  });
});

describe("FakeGeoSource (en memoria)", () => {
  it("filtra por provincia y registra las llamadas", async () => {
    const fake = new FakeGeoSource("georef", {
      provinces: [{ externalId: "30", name: "Entre Ríos" }],
      departments: [
        { externalId: "30084", name: "Paraná", provinceExternalId: "30" },
        { externalId: "14014", name: "Capital", provinceExternalId: "14" },
      ],
      localities: [
        {
          externalId: "30084070",
          name: "Crespo",
          departmentExternalId: "30084",
          provinceExternalId: "30",
        },
      ],
    });
    expect(await fake.listDepartments("30")).toHaveLength(1);
    expect(await fake.listLocalities("14")).toEqual([]);
    expect(await fake.listProvinces()).toHaveLength(1);
    expect(fake.calls).toEqual(["listDepartments:30", "listLocalities:14", "listProvinces"]);
  });
});
