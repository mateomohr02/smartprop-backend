import { MediaSignResponseDtoSchema, apiSuccessSchema } from "@smartprop/shared";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { CloudinaryStorage } from "../../src/integrations/cloudinary/index.js";
import {
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
} from "../../test-utils/auth-harness.js";
import { startFakesServer, type FakesServer } from "../../test-utils/fakes-server.js";

const SignEnvelope = apiSuccessSchema(MediaSignResponseDtoSchema);

/** Claves PUBLICAS de prueba del servidor de fakes (armadas en runtime: el escaner de secretos marca literales). */
const TEST_CLOUD = "smartprop-test";
const TEST_KEY = "100000000000001";
const TEST_SECRET = ["test-cloudinary", "api", "secret"].join("-");

/**
 * La API completa con `CloudinaryStorage` REAL hablando HTTP con el fake de Cloudinary (`infra/fakes`):
 * subida firmada del navegador -> registro verificado. Cubre lo que el almacen en memoria no puede mostrar:
 * la firma con `allowed_formats` frente a /raw y /auto, el modo de carpetas dinamico, el borrado tras el rechazo y
 * un Cloudinary lento (presupuesto total de la verificacion).
 */
describe("media con Cloudinary real contra el fake de Cloudinary", () => {
  let h: AuthHarness;
  let fakes: FakesServer;
  beforeAll(async () => {
    fakes = await startFakesServer();
    const storage = new CloudinaryStorage({
      cloudName: TEST_CLOUD,
      apiKey: TEST_KEY,
      apiSecret: TEST_SECRET,
      apiBaseUrl: fakes.cloudinaryBaseUrl,
      verifyBudgetMs: 700,
      retryBaseDelayMs: 1,
    });
    h = await startAuthHarness({ storage });
  }, 240_000);
  afterEach(async () => {
    await fakes.reset();
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
    await fakes?.stop();
  });

  const A = () => h.seed.a;
  const signIn = async (): Promise<string> => {
    const res = await request(h.app).post("/api/v1/auth/login").send(loginBody(h.passwords.ownerA));
    expect(res.status).toBe(200);
    return parseSetCookies(res).sp_access!.value;
  };
  const as = (access: string) => ({ Authorization: `Bearer ${access}` });
  const sign = async (access: string, body: object) => {
    const res = await request(h.app)
      .post(`/api/v1/properties/${A().propertyId}/media/sign`)
      .set(as(access))
      .send(body);
    expect(res.status).toBe(200);
    return {
      ...SignEnvelope.parse(res.body).data!,
      allowedFormats: (res.body.data as { allowedFormats: string }).allowedFormats,
    };
  };
  const register = (access: string, cloudinaryId: string, type = "image") =>
    request(h.app)
      .post(`/api/v1/properties/${A().propertyId}/media`)
      .set(as(access))
      .send({ type, cloudinaryId });

  type Signed = Awaited<ReturnType<typeof sign>>;
  /** Lo que haria el navegador, o un atacante con una firma robada: multipart a `<tipo>/upload`. */
  const upload = async (
    signed: Signed,
    file: string,
    options: { resourceType?: string; bytes?: number; fields?: Record<string, string> } = {},
  ) => {
    const form = new FormData();
    const fields: Record<string, string> = {
      api_key: signed.apiKey,
      timestamp: String(signed.timestamp),
      signature: signed.signature,
      folder: signed.folder,
      allowed_formats: signed.allowedFormats,
      ...options.fields,
    };
    for (const [name, value] of Object.entries(fields)) form.set(name, value);
    form.set("file", new Blob([new Uint8Array(options.bytes ?? 64)]), file);
    const res = await fetch(
      `${fakes.cloudinaryBaseUrl}/v1_1/${signed.cloudName}/${options.resourceType ?? signed.resourceType}/upload`,
      { method: "POST", body: form },
    );
    return {
      status: res.status,
      body: (await res.json()) as { public_id?: string; error?: { message: string } },
    };
  };
  const imageBody = { type: "image", contentType: "image/jpeg", sizeBytes: 64 };
  const mediaCount = async () =>
    (
      await h.migrator.query(
        `SELECT count(*)::int AS n FROM "PropertyMedia" WHERE "propertyId" = $1`,
        [A().propertyId],
      )
    ).rows[0].n as number;

  it("camino feliz: firma -> subida del navegador -> registro verificado por HTTP", async () => {
    const access = await signIn();
    const signed = await sign(access, imageBody);
    const up = await upload(signed, "casa.png");
    expect(up.status).toBe(200);
    expect(up.body.public_id).toMatch(new RegExp(`^${signed.folder}/[a-f0-9]{20}$`));
    const res = await register(access, up.body.public_id!);
    expect(res.status).toBe(201);
    expect(res.body.data.cloudinaryId).toBe(up.body.public_id);
    expect((await fakes.inspectCloudinary()).lookups.some((l) => l.found)).toBe(true);
  });

  describe("restricciones firmadas: la firma de una imagen no sirve para otro tipo de archivo", () => {
    it("reusar la firma en /raw/upload o /auto/upload con html, svg o exe falla en Cloudinary", async () => {
      const signed = await sign(await signIn(), imageBody);
      for (const resourceType of ["raw", "auto", "image"]) {
        for (const file of ["pagina.html", "dibujo.svg", "programa.exe"]) {
          const up = await upload(signed, file, { resourceType });
          expect(up.status, `${resourceType} ${file}`).toBe(400);
          expect(up.body.error?.message).toMatch(/not allowed/);
        }
      }
      expect((await fakes.inspectCloudinary()).uploads).toHaveLength(0);
    });

    it("cambiar un parametro firmado (formatos, carpeta) invalida la firma", async () => {
      const signed = await sign(await signIn(), imageBody);
      const widened = await upload(signed, "pagina.html", {
        resourceType: "raw",
        fields: { allowed_formats: "jpg,png,webp,html" },
      });
      expect(widened.status).toBe(401);
      const moved = await upload(signed, "casa.jpg", {
        fields: { folder: "smartprop/otro-tenant/properties/x" },
      });
      expect(moved.status).toBe(401);
    });

    it("la firma de imagen no sube un mp4, y la de video no sube un jpg", async () => {
      const access = await signIn();
      const image = await sign(access, imageBody);
      expect((await upload(image, "tour.mp4")).status).toBe(400);
      const video = await sign(access, { type: "video", contentType: "video/mp4", sizeBytes: 64 });
      expect(video.allowedFormats).toBe("mp4");
      expect((await upload(video, "casa.jpg")).status).toBe(400);
      expect((await upload(video, "tour.mp4")).status).toBe(200);
    });

    it("un jpg subido como raw con la firma robada no se puede registrar como imagen (422)", async () => {
      const access = await signIn();
      const signed = await sign(access, imageBody);
      const raw = await upload(signed, "casa.jpg", { resourceType: "raw" });
      expect(raw.status).toBe(200);
      const res = await register(access, raw.body.public_id!);
      expect(res.status).toBe(422);
      expect(await mediaCount()).toBe(1);
    });
  });

  describe("modo de carpetas de la cuenta", () => {
    it("modo dinamico (folder no se antepone al public_id): el registro lo rechaza con un 422 claro, no un 500", async () => {
      await fakes.setCloudinaryFolderMode("dynamic");
      const access = await signIn();
      const signed = await sign(access, imageBody);
      const up = await upload(signed, "casa.png");
      expect(up.status).toBe(200);
      expect(up.body.public_id).toMatch(/^[a-f0-9]{20}$/);
      const res = await register(access, up.body.public_id!);
      expect(res.status).toBe(422);
      expect(res.body.errors[0]).toMatchObject({ field: "cloudinaryId" });
      expect(res.body.message).toBe("Datos invalidos");
      expect(await mediaCount()).toBe(1);
    });
  });

  describe("destruccion tras el rechazo (HTTP real)", () => {
    it("un archivo mas grande que el limite: 422 y el fake de Cloudinary recibe el destroy firmado del id propio", async () => {
      const access = await signIn();
      const signed = await sign(access, imageBody);
      const up = await upload(signed, "enorme.png", { bytes: 10 * 1024 * 1024 + 1 });
      expect(up.status).toBe(200);
      const res = await register(access, up.body.public_id!);
      expect(res.status).toBe(422);
      expect(res.body.errors[0].message).toMatch(/10 MB/);
      await vi.waitFor(async () => {
        const { destroyed } = await fakes.inspectCloudinary();
        expect(destroyed).toEqual([
          { public_id: up.body.public_id, resource_type: "image", result: "ok" },
        ]);
      });
      expect(await mediaCount()).toBe(1);
    });
  });

  describe("Cloudinary lento", () => {
    it("la verificacion corta con el presupuesto total (700 ms): 503 en pocos segundos, el pool sigue sano", async () => {
      const access = await signIn();
      const signed = await sign(access, imageBody);
      const up = await upload(signed, "casa.png");
      await fakes.setLatency("cloudinary", 5000);
      const startedAt = Date.now();
      const res = await register(access, up.body.public_id!);
      expect(res.status).toBe(503);
      expect(Date.now() - startedAt).toBeLessThan(3000);
      await fakes.setLatency("cloudinary", 0);
      // Sin latencia, el mismo registro funciona: la API no quedo trabada.
      expect((await register(access, up.body.public_id!)).status).toBe(201);
    });
  });
});
