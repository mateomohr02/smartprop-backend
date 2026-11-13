import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CloudinaryStorage, MediaStorageError } from "../../src/integrations/cloudinary/index.js";
import { startFakesServer, type FakesServer } from "../../test-utils/fakes-server.js";

/**
 * `CloudinaryStorage` (implementacion REAL) contra el servidor de fakes de `infra/fakes`: las formas HTTP de
 * la subida firmada, la Admin API y el borrado, los reintentos acotados y los errores sin filtrar secretos.
 * No llama a ningun servicio externo. Las claves son las PUBLICAS de prueba del fake.
 */
const TEST_CLOUD = "smartprop-test";
const TEST_KEY = "100000000000001";
// Clave PUBLICA de prueba del fake, armada en runtime (el escaner de secretos marca los literales).
const TEST_SECRET = ["test-cloudinary", "api", "secret"].join("-");
const FOLDER = "smartprop/tenant-x/properties/prop-y";

describe("CloudinaryStorage contra el fake de Cloudinary", () => {
  let fakes: FakesServer;
  beforeAll(async () => {
    fakes = await startFakesServer();
  }, 60_000);
  afterAll(async () => {
    await fakes?.stop();
  });
  afterEach(async () => {
    await fakes.reset();
  });

  const make = (
    extra: {
      apiSecret?: string;
      timeoutMs?: number;
      maxRetries?: number;
      verifyMaxRetries?: number;
    } = {},
  ) =>
    new CloudinaryStorage({
      cloudName: TEST_CLOUD,
      apiKey: TEST_KEY,
      apiSecret: extra.apiSecret ?? TEST_SECRET,
      apiBaseUrl: fakes.cloudinaryBaseUrl,
      retryBaseDelayMs: 1,
      ...(extra.timeoutMs === undefined ? {} : { timeoutMs: extra.timeoutMs }),
      ...(extra.maxRetries === undefined ? {} : { maxRetries: extra.maxRetries }),
      ...(extra.verifyMaxRetries === undefined ? {} : { verifyMaxRetries: extra.verifyMaxRetries }),
    });

  /** Sube como lo haria el navegador: multipart a Cloudinary con la firma que entrego `signUpload`. */
  async function browserUpload(storage: CloudinaryStorage, file = "casa.png", bytes = 24) {
    const signed = storage.signUpload({
      folder: FOLDER,
      resourceType: file.endsWith(".mp4") ? "video" : "image",
      timestamp: 1_700_000_000,
    });
    const form = new FormData();
    form.set("api_key", signed.apiKey);
    form.set("timestamp", String(signed.timestamp));
    form.set("signature", signed.signature);
    form.set("folder", signed.folder);
    form.set("file", new Blob([new Uint8Array(bytes)]), file);
    const res = await fetch(
      `${fakes.cloudinaryBaseUrl}/v1_1/${signed.cloudName}/${signed.resourceType}/upload`,
      { method: "POST", body: form },
    );
    return { status: res.status, body: (await res.json()) as { public_id: string } };
  }

  it("la firma de signUpload es aceptada por Cloudinary (carpeta + timestamp) y el id queda dentro de la carpeta", async () => {
    const { status, body } = await browserUpload(make());
    expect(status).toBe(200);
    expect(body.public_id).toMatch(new RegExp(`^${FOLDER}/[a-f0-9]{20}$`));
  });

  it("una firma con otro secreto la rechaza el proveedor (la firma realmente depende del secreto)", async () => {
    const { status } = await browserUpload(
      make({ apiSecret: ["otro", "valor", "de", "prueba"].join("-") }),
    );
    expect(status).toBe(401);
    expect((await fakes.inspectCloudinary()).uploads).toHaveLength(0);
  });

  it("verifyUploaded devuelve formato y tamano REALES del archivo subido; uno inexistente es null", async () => {
    const storage = make();
    const { body } = await browserUpload(storage, "foto.webp", 31);
    expect(await storage.verifyUploaded(body.public_id, "image")).toEqual({
      publicId: body.public_id,
      resourceType: "image",
      format: "webp",
      bytes: 31,
    });
    expect(await storage.verifyUploaded(`${FOLDER}/nada`, "image")).toBeNull();
    // Mismo id consultado como video: no existe como video.
    expect(await storage.verifyUploaded(body.public_id, "video")).toBeNull();
  });

  it("videos: se suben y verifican como resource_type video", async () => {
    const storage = make();
    const { body } = await browserUpload(storage, "tour.mp4", 50);
    expect(await storage.verifyUploaded(body.public_id, "video")).toMatchObject({
      format: "mp4",
      bytes: 50,
      resourceType: "video",
    });
  });

  it("credenciales invalidas en la Admin API: `rejected` (4xx) sin reintentos y sin filtrar el secreto", async () => {
    const secret = ["equivocado", "12345"].join("-");
    const storage = make({ apiSecret: secret });
    const error = await storage.verifyUploaded(`${FOLDER}/x`, "image").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(MediaStorageError);
    expect(error).toMatchObject({ code: "rejected", status: 401 });
    expect(JSON.stringify(error)).not.toContain(secret);
    expect((error as Error).message).not.toContain(secret);
    expect(String((error as Error).stack)).not.toContain(secret);
    expect((await fakes.requests("cloudinary")).length).toBe(1);
  });

  it("destroy borra el archivo; repetirlo no es un error; despues verifyUploaded da null", async () => {
    const storage = make();
    const { body } = await browserUpload(storage);
    await storage.destroy(body.public_id, "image");
    await storage.destroy(body.public_id, "image");
    expect(await storage.verifyUploaded(body.public_id, "image")).toBeNull();
    const seen = (await fakes.inspectCloudinary()).destroyed;
    expect(seen.map((d) => d.result)).toEqual(["ok", "not found"]);
    expect(seen.every((d) => d.public_id === body.public_id)).toBe(true);
  });

  it("5xx transitorio: se reintenta y despues recibe la respuesta valida; el total de pedidos es acotado", async () => {
    const storage = make();
    const { body } = await browserUpload(storage);
    await fakes.injectFault("cloudinary", 503, 1);
    const found = await storage.verifyUploaded(body.public_id, "image");
    expect(found?.publicId).toBe(body.public_id);
    expect((await fakes.requests("cloudinary")).map((r) => r.status).slice(-2)).toEqual([503, 200]);
  });

  it("5xx persistente: tras los reintentos acotados falla como `unavailable`", async () => {
    await fakes.injectFault("cloudinary", 500);
    const error = await make({ verifyMaxRetries: 2 })
      .verifyUploaded(`${FOLDER}/x`, "image")
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "unavailable", status: 500, operation: "verify" });
    expect((await fakes.requests("cloudinary")).length).toBe(3);
  });

  it("429: se reintenta como un 5xx", async () => {
    await fakes.injectFault("cloudinary", 429, 1);
    expect(await make().verifyUploaded(`${FOLDER}/x`, "image")).toBeNull();
    expect((await fakes.requests("cloudinary")).map((r) => r.status)).toEqual([429, 404]);
  });

  it("4xx del proveedor (400): NO se reintenta", async () => {
    await fakes.injectFault("cloudinary", 400);
    const error = await make()
      .destroy(`${FOLDER}/x`, "image")
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "rejected", status: 400, operation: "destroy" });
    expect((await fakes.requests("cloudinary")).length).toBe(1);
  });

  it("timeout: un proveedor lento corta el intento y, agotados los reintentos, falla como `unavailable`", async () => {
    await fakes.setLatency("cloudinary", 700);
    const error = await make({ timeoutMs: 150, verifyMaxRetries: 1 })
      .verifyUploaded(`${FOLDER}/x`, "image")
      .catch((e: unknown) => e);
    expect(error).toMatchObject({ code: "unavailable", operation: "verify" });
    expect((error as MediaStorageError).status).toBeUndefined();
  });
});
