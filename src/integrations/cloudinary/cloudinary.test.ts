import { describe, expect, it, vi } from "vitest";
import {
  CloudinaryStorage,
  FakeMediaStorage,
  MediaStorageError,
  buildDeliveryUrls,
  signCloudinaryParams,
} from "./index.js";

/** Valores de prueba armados en runtime (no son secretos reales; evitan literales con forma de clave). */
const docSecret = ["ab", "cd"].join("");
const docSignature = ["bfd09f95f331f558cbd1", "320e67aa8d488770583e"].join("");
const SECRET = `s-${["x", "y"].join("")}-${"q".repeat(12)}`;
const API_KEY = "100000000000001";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("signCloudinaryParams", () => {
  it("coincide con el vector de la documentacion de Cloudinary (parametros ordenados + secreto)", () => {
    const params = {
      public_id: "sample_image",
      eager: "w_400,h_300,c_pad|w_260,h_200,c_crop",
      timestamp: 1315060510,
    };
    expect(signCloudinaryParams(params, docSecret)).toBe(docSignature);
  });

  it("ordena por nombre sin importar el orden de entrada", () => {
    const a = signCloudinaryParams({ timestamp: 1, folder: "f", public_id: "p" }, "s");
    const b = signCloudinaryParams({ public_id: "p", folder: "f", timestamp: 1 }, "s");
    expect(a).toBe(b);
  });

  it("excluye file, cloud_name, resource_type, api_key y signature, y los vacios o indefinidos", () => {
    const base = signCloudinaryParams({ folder: "f", timestamp: 1 }, "s");
    const noisy = signCloudinaryParams(
      {
        folder: "f",
        timestamp: 1,
        file: "x",
        cloud_name: "c",
        resource_type: "image",
        api_key: "k",
        signature: "z",
        public_id: undefined,
        eager: "",
      },
      "s",
    );
    expect(noisy).toBe(base);
  });

  it("cambia si cambia la carpeta, el timestamp o el secreto", () => {
    const base = signCloudinaryParams({ folder: "f", timestamp: 1 }, "s");
    expect(signCloudinaryParams({ folder: "g", timestamp: 1 }, "s")).not.toBe(base);
    expect(signCloudinaryParams({ folder: "f", timestamp: 2 }, "s")).not.toBe(base);
    expect(signCloudinaryParams({ folder: "f", timestamp: 1 }, "t")).not.toBe(base);
  });
});

describe("CloudinaryStorage.signUpload", () => {
  const storage = new CloudinaryStorage({
    cloudName: "mi-nube",
    apiKey: API_KEY,
    apiSecret: SECRET,
  });

  it("firma carpeta y timestamp; devuelve la clave publica y NUNCA el secreto", () => {
    const signed = storage.signUpload({
      folder: "smartprop/t/properties/p",
      resourceType: "image",
      timestamp: 1700000000,
    });
    expect(signed).toEqual({
      cloudName: "mi-nube",
      apiKey: API_KEY,
      timestamp: 1700000000,
      signature: signCloudinaryParams(
        { folder: "smartprop/t/properties/p", timestamp: 1700000000 },
        SECRET,
      ),
      folder: "smartprop/t/properties/p",
      resourceType: "image",
    });
    expect(JSON.stringify(signed)).not.toContain(SECRET);
  });

  it("firma allowed_formats (jpg,png,webp / mp4) y lo devuelve para que el navegador lo envie igual", () => {
    const image = storage.signUpload({
      folder: "f",
      resourceType: "image",
      timestamp: 7,
      allowedFormats: ["jpg", "png", "webp"],
    });
    expect(image.allowedFormats).toBe("jpg,png,webp");
    expect(image.signature).toBe(
      signCloudinaryParams({ folder: "f", timestamp: 7, allowed_formats: "jpg,png,webp" }, SECRET),
    );
    // La firma depende de los formatos: otra lista, otra firma (no se puede reusar para raw/auto con otros tipos).
    const video = storage.signUpload({
      folder: "f",
      resourceType: "video",
      timestamp: 7,
      allowedFormats: ["mp4"],
    });
    expect(video.signature).not.toBe(image.signature);
    expect(
      storage.signUpload({ folder: "f", resourceType: "image", timestamp: 7 }).signature,
    ).not.toBe(image.signature);
  });

  it("con upload_preset configurado lo firma y lo devuelve", () => {
    const withPreset = new CloudinaryStorage({
      cloudName: "n",
      apiKey: API_KEY,
      apiSecret: SECRET,
      uploadPreset: "mi-preset",
    });
    const signed = withPreset.signUpload({
      folder: "f",
      resourceType: "image",
      timestamp: 9,
      allowedFormats: ["jpg"],
    });
    expect(signed.uploadPreset).toBe("mi-preset");
    expect(signed.signature).toBe(
      signCloudinaryParams(
        { folder: "f", timestamp: 9, allowed_formats: "jpg", upload_preset: "mi-preset" },
        SECRET,
      ),
    );
  });

  it("si hay publicId lo incluye en la firma", () => {
    const signed = storage.signUpload({
      folder: "f",
      publicId: "abc",
      resourceType: "video",
      timestamp: 5,
    });
    expect(signed.publicId).toBe("abc");
    expect(signed.signature).toBe(
      signCloudinaryParams({ folder: "f", public_id: "abc", timestamp: 5 }, SECRET),
    );
  });
});

describe("CloudinaryStorage (HTTP con fetch inyectado)", () => {
  const make = (fetchImpl: typeof fetch, extra: { maxRetries?: number } = {}) =>
    new CloudinaryStorage({
      cloudName: "mi-nube",
      apiKey: API_KEY,
      apiSecret: SECRET,
      apiBaseUrl: "https://api.example.test",
      fetchImpl,
      sleep: () => Promise.resolve(),
      now: () => 1_700_000_000_000,
      ...extra,
    });

  it("verifyUploaded: GET a la Admin API con Basic, id codificado por segmento; devuelve formato y bytes", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(
      json(200, {
        public_id: "smartprop/t/properties/p/abc",
        format: "JPG",
        bytes: 1234,
        resource_type: "image",
        type: "upload",
      }),
    );
    const found = await make(fetchImpl).verifyUploaded("smartprop/t/properties/p/abc", "image");
    expect(found).toEqual({
      publicId: "smartprop/t/properties/p/abc",
      resourceType: "image",
      format: "jpg",
      bytes: 1234,
    });
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(
      "https://api.example.test/v1_1/mi-nube/resources/image/upload/smartprop/t/properties/p/abc",
    );
    const headers = init?.headers as Record<string, string>;
    expect(headers["Authorization"]).toBe(
      `Basic ${Buffer.from(`${API_KEY}:${SECRET}`).toString("base64")}`,
    );
    expect(init?.signal).toBeInstanceOf(AbortSignal);
  });

  it("verifyUploaded: 404 es null (no existe) y no se reintenta", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(json(404, { error: { message: "Resource not found" } }));
    expect(await make(fetchImpl).verifyUploaded("smartprop/t/properties/p/x", "image")).toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("verifyUploaded: un recurso `raw` no es imagen ni video: null", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        json(200, { public_id: "a/b", format: "pdf", bytes: 10, resource_type: "raw" }),
      );
    expect(await make(fetchImpl).verifyUploaded("a/b", "image")).toBeNull();
  });

  it("verifyUploaded: 5xx se reintenta de forma acotada y luego falla como `unavailable`", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockImplementation(() => Promise.resolve(json(503, { error: "x" })));
    const sleep = vi.fn((_ms: number) => Promise.resolve());
    const storage = new CloudinaryStorage({
      cloudName: "c",
      apiKey: API_KEY,
      apiSecret: SECRET,
      fetchImpl,
      sleep,
      verifyMaxRetries: 2,
      retryBaseDelayMs: 100,
    });
    await expect(storage.verifyUploaded("a/b", "image")).rejects.toMatchObject({
      code: "unavailable",
      status: 503,
      operation: "verify",
    });
    expect(fetchImpl).toHaveBeenCalledTimes(3);
    expect(sleep.mock.calls.map((c) => c[0])).toEqual([100, 200]);
  });

  it("429 se reintenta y, si luego responde bien, tiene exito", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValueOnce(json(429, {}))
      .mockResolvedValueOnce(
        json(200, { public_id: "a/b", format: "png", bytes: 5, resource_type: "image" }),
      );
    expect((await make(fetchImpl).verifyUploaded("a/b", "image"))?.bytes).toBe(5);
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("un corte de red o timeout se reintenta y no propaga el motivo (que podria incluir la URL)", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockRejectedValue(new TypeError(`fetch failed https://x/${SECRET}`));
    const error = await make(fetchImpl)
      .verifyUploaded("a/b", "image")
      .catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaStorageError);
    expect((error as MediaStorageError).code).toBe("unavailable");
    expect(String((error as Error).message)).not.toContain(SECRET);
    // verifyUploaded corre dentro de la transaccion del request: un solo reintento por defecto.
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });

  it("4xx (credenciales o parametros) NO se reintenta: `rejected`, sin filtrar el secreto ni el cuerpo", async () => {
    const fetchImpl = vi
      .fn<typeof fetch>()
      .mockResolvedValue(json(401, { error: { message: `bad ${SECRET}` } }));
    const error = await make(fetchImpl)
      .verifyUploaded("a/b", "image")
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "rejected", status: 401 });
    expect(JSON.stringify(error)).not.toContain(SECRET);
    expect((error as Error).message).not.toContain(SECRET);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("respuesta con forma inesperada o con otro public_id: `invalid_response`", async () => {
    const wrongShape = vi.fn<typeof fetch>().mockResolvedValue(json(200, { hola: 1 }));
    await expect(make(wrongShape).verifyUploaded("a/b", "image")).rejects.toMatchObject({
      code: "invalid_response",
    });
    const otherId = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        json(200, { public_id: "otro/id", format: "png", bytes: 1, resource_type: "image" }),
      );
    await expect(make(otherId).verifyUploaded("a/b", "image")).rejects.toMatchObject({
      code: "invalid_response",
    });
  });

  it("destroy: POST firmado (public_id, timestamp, invalidate) con la clave publica; el secreto no viaja", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(json(200, { result: "ok" }));
    await make(fetchImpl).destroy("smartprop/t/properties/p/abc", "video");
    const [url, init] = fetchImpl.mock.calls[0]!;
    expect(url).toBe("https://api.example.test/v1_1/mi-nube/video/destroy");
    const form = new URLSearchParams(String(init?.body));
    expect(form.get("public_id")).toBe("smartprop/t/properties/p/abc");
    expect(form.get("api_key")).toBe(API_KEY);
    expect(form.get("timestamp")).toBe("1700000000");
    expect(form.get("signature")).toBe(
      signCloudinaryParams(
        { public_id: "smartprop/t/properties/p/abc", timestamp: 1700000000, invalidate: "true" },
        SECRET,
      ),
    );
    expect(String(init?.body)).not.toContain(SECRET);
  });

  it("destroy: 'not found' es exito (idempotente); otro resultado o 5xx persistente es error", async () => {
    await expect(
      make(vi.fn<typeof fetch>().mockResolvedValue(json(200, { result: "not found" }))).destroy(
        "a/b",
        "image",
      ),
    ).resolves.toBeUndefined();
    await expect(
      make(vi.fn<typeof fetch>().mockResolvedValue(json(200, { result: "raro" }))).destroy(
        "a/b",
        "image",
      ),
    ).rejects.toMatchObject({ code: "rejected" });
    await expect(
      make(vi.fn<typeof fetch>().mockResolvedValue(json(500, {}))).destroy("a/b", "image"),
    ).rejects.toMatchObject({ code: "unavailable", operation: "destroy" });
  });
});

describe("CloudinaryStorage.verifyUploaded: presupuesto total corto", () => {
  it("un proveedor que no responde corta cada intento con el presupuesto y no pasa del total (1 reintento)", async () => {
    const signals: AbortSignal[] = [];
    const fetchImpl = vi.fn<typeof fetch>().mockImplementation((_url, init) => {
      signals.push(init?.signal as AbortSignal);
      return new Promise<Response>((_resolve, reject) => {
        (init?.signal as AbortSignal).addEventListener("abort", () => reject(new Error("aborted")));
      });
    });
    const storage = new CloudinaryStorage({
      cloudName: "c",
      apiKey: API_KEY,
      apiSecret: SECRET,
      fetchImpl,
      verifyBudgetMs: 400,
      timeoutMs: 8000,
      retryBaseDelayMs: 1,
    });
    const startedAt = Date.now();
    const error = await storage.verifyUploaded("a/b", "image").catch((e: unknown) => e);
    const elapsed = Date.now() - startedAt;
    expect(error).toMatchObject({ code: "unavailable", operation: "verify" });
    // Un solo reintento (2 intentos) y bastante menos que el timeout de 8 s por intento.
    expect(fetchImpl.mock.calls.length).toBeLessThanOrEqual(2);
    expect(elapsed).toBeLessThan(1500);
  });
});

describe("FakeMediaStorage", () => {
  it("verifyUploaded encuentra solo lo declarado con addResource y distingue el tipo", async () => {
    const fake = new FakeMediaStorage();
    fake.addResource({ publicId: "a/b", resourceType: "image", format: "jpg", bytes: 10 });
    expect(await fake.verifyUploaded("a/b", "image")).toEqual({
      publicId: "a/b",
      resourceType: "image",
      format: "jpg",
      bytes: 10,
    });
    expect(await fake.verifyUploaded("a/b", "video")).toBeNull();
    expect(await fake.verifyUploaded("a/c", "image")).toBeNull();
    expect(fake.verified).toHaveLength(3);
  });

  it("destroy lo registra y lo quita; failDestroy/failVerify simulan un proveedor caido una vez", async () => {
    const fake = new FakeMediaStorage();
    fake.addResource({ publicId: "a/b", resourceType: "image", format: "jpg", bytes: 10 });
    fake.failDestroy = 1;
    await expect(fake.destroy("a/b", "image")).rejects.toBeInstanceOf(MediaStorageError);
    expect(fake.hasResource("a/b")).toBe(true);
    await fake.destroy("a/b", "image");
    expect(fake.hasResource("a/b")).toBe(false);
    expect(fake.destroyed).toHaveLength(2);
    fake.failVerify = 1;
    await expect(fake.verifyUploaded("a/b", "image")).rejects.toBeInstanceOf(MediaStorageError);
    expect(await fake.verifyUploaded("a/b", "image")).toBeNull();
  });

  it("signUpload registra el pedido y firma carpeta+timestamp con un secreto propio de la instancia", () => {
    const fake = new FakeMediaStorage();
    const signed = fake.signUpload({ folder: "f", resourceType: "image", timestamp: 9 });
    expect(fake.signed).toEqual([{ folder: "f", resourceType: "image", timestamp: 9 }]);
    expect(signed.signature).toBe(fake.expectedSignature({ folder: "f", timestamp: 9 }));
    expect(
      new FakeMediaStorage().signUpload({ folder: "f", resourceType: "image", timestamp: 9 })
        .signature,
    ).not.toBe(signed.signature);
  });
});

describe("buildDeliveryUrls", () => {
  it("imagen y plano: URL de imagen con miniatura recortada; el id se codifica por segmento", () => {
    const urls = buildDeliveryUrls(
      "https://cdn.example/",
      "nube",
      "image",
      "smartprop/t/properties/p/a b",
    );
    expect(urls.url).toBe(
      "https://cdn.example/nube/image/upload/f_auto,q_auto/smartprop/t/properties/p/a%20b",
    );
    expect(urls.thumbnailUrl).toContain("/image/upload/c_fill,w_400,h_300");
  });

  it("video: URL mp4 y miniatura jpg del primer fotograma", () => {
    const urls = buildDeliveryUrls("https://cdn.example", "nube", "video", "a/b");
    expect(urls.url).toBe("https://cdn.example/nube/video/upload/a/b.mp4");
    expect(urls.thumbnailUrl).toMatch(/\/video\/upload\/so_0.*\/a\/b\.jpg$/);
  });
});
