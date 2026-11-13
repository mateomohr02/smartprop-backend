import { randomUUID } from "node:crypto";
import { MediaSignResponseDtoSchema, apiSuccessSchema } from "@smartprop/shared";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { mediaFolder } from "../../src/modules/media/media.rules.js";
import {
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
  type Credentials,
} from "../../test-utils/auth-harness.js";

const SignEnvelope = apiSuccessSchema(MediaSignResponseDtoSchema);

/**
 * Endurecimientos de M3-04b (revision de seguridad): formatos firmados, destruccion tras el rechazo, tope de
 * verificaciones simultaneas, limitador global de la Admin API y unicidad en la base. Postgres real con RLS,
 * Cloudinary FALSO en memoria. El arnes usa 1 verificacion simultanea y 6 registros por hora en TODA la API.
 */
describe("media: endurecimientos M3-04b", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness({
      media: {
        verifyConcurrency: 1,
        globalRatePerHour: 6,
        ratePerUserPerHour: 100,
        ratePerTenantPerHour: 1000,
      },
    });
  }, 180_000);
  afterEach(async () => {
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });

  const signIn = async (credential: Credentials): Promise<string> => {
    const res = await request(h.app).post("/api/v1/auth/login").send(loginBody(credential));
    expect(res.status).toBe(200);
    return parseSetCookies(res).sp_access!.value;
  };
  const as = (access: string) => ({ Authorization: `Bearer ${access}` });
  const A = () => h.seed.a;
  const B = () => h.seed.b;
  const folderA = () => mediaFolder(A().id, A().propertyId);
  const base = (propertyId: string) => `/api/v1/properties/${propertyId}/media`;
  const uploaded = (
    folder: string,
    extra: { resourceType?: "image" | "video"; format?: string; bytes?: number } = {},
  ): string => {
    const publicId = `${folder}/${randomUUID().replaceAll("-", "")}`;
    h.mediaStorage.addResource({
      publicId,
      resourceType: extra.resourceType ?? "image",
      format: extra.format ?? "jpg",
      bytes: extra.bytes ?? 1000,
    });
    return publicId;
  };
  const register = (access: string, propertyId: string, body: object) =>
    request(h.app).post(base(propertyId)).set(as(access)).send(body);
  const sign = (access: string, propertyId: string, body: object) =>
    request(h.app)
      .post(`${base(propertyId)}/sign`)
      .set(as(access))
      .send(body);
  const rows = async (propertyId: string) =>
    (
      await h.migrator.query(`SELECT "id" FROM "PropertyMedia" WHERE "propertyId" = $1`, [
        propertyId,
      ])
    ).rows;

  describe("1 · restricciones firmadas de la subida", () => {
    it("la firma cubre allowed_formats: jpg,png,webp para imagen y plano, mp4 para video", async () => {
      const access = await signIn(h.passwords.ownerA);
      const cases = [
        [{ type: "image", contentType: "image/jpeg", sizeBytes: 100 }, "jpg,png,webp"],
        [{ type: "floorplan", contentType: "image/png", sizeBytes: 100 }, "jpg,png,webp"],
        [{ type: "video", contentType: "video/mp4", sizeBytes: 100 }, "mp4"],
      ] as const;
      for (const [body, formats] of cases) {
        const res = await sign(access, A().propertyId, body);
        expect(res.status).toBe(200);
        const data = SignEnvelope.parse(res.body).data!;
        expect((res.body.data as { allowedFormats: string }).allowedFormats).toBe(formats);
        expect(data.signature).toBe(
          h.mediaStorage.expectedSignature({
            folder: data.folder,
            timestamp: data.timestamp,
            allowed_formats: formats,
          }),
        );
        // Sin los formatos la firma NO es la misma: no sirve para otra combinacion de parametros.
        expect(data.signature).not.toBe(
          h.mediaStorage.expectedSignature({ folder: data.folder, timestamp: data.timestamp }),
        );
      }
      expect(h.mediaStorage.signed.map((s) => s.allowedFormats)).toEqual([
        ["jpg", "png", "webp"],
        ["jpg", "png", "webp"],
        ["mp4"],
      ]);
    });
  });

  describe("2 · destruccion tras el rechazo por formato o tamano reales", () => {
    const waitDestroyed = (ids: string[]) =>
      vi.waitFor(() => {
        expect(h.mediaStorage.destroyed.map((d) => d.publicId)).toEqual(ids);
      });

    it("formato gif o archivo enorme: 422 y destroy del id propio ya validado; la respuesta no cambia", async () => {
      const access = await signIn(h.passwords.ownerA);
      const gif = uploaded(folderA(), { format: "gif" });
      const huge = uploaded(folderA(), { bytes: 10 * 1024 * 1024 + 1 });
      const first = await register(access, A().propertyId, { type: "image", cloudinaryId: gif });
      expect(first.status).toBe(422);
      expect(first.body.errors[0].field).toBe("cloudinaryId");
      await waitDestroyed([gif]);
      expect(h.mediaStorage.hasResource(gif)).toBe(false);
      const second = await register(access, A().propertyId, { type: "image", cloudinaryId: huge });
      expect(second.status).toBe(422);
      await waitDestroyed([gif, huge]);
      expect(h.mediaStorage.destroyed.every((d) => d.resourceType === "image")).toBe(true);
      expect(await rows(A().propertyId)).toHaveLength(1);
    });

    it("si Cloudinary falla al destruir, la respuesta sigue siendo el mismo 422", async () => {
      const access = await signIn(h.passwords.ownerA);
      const gif = uploaded(folderA(), { format: "gif" });
      h.mediaStorage.failDestroy = 1;
      const res = await register(access, A().propertyId, { type: "image", cloudinaryId: gif });
      expect(res.status).toBe(422);
      await waitDestroyed([gif]);
    });

    it("NUNCA se destruye un id no validado: de otro tenant, otro inmueble, fuera de la carpeta o inexistente", async () => {
      const access = await signIn(h.passwords.ownerA);
      const foreign = uploaded(mediaFolder(B().id, B().propertyId), { format: "gif" });
      const outside = uploaded("otra-carpeta", { format: "gif" });
      const missing = `${folderA()}/inexistente`;
      for (const cloudinaryId of [foreign, outside, missing, `${folderA()}/../x`]) {
        const res = await register(access, A().propertyId, { type: "image", cloudinaryId });
        expect(res.status).toBe(422);
      }
      // Ni el 503 del proveedor destruye nada.
      h.mediaStorage.failVerify = 1;
      const down = await register(access, A().propertyId, {
        type: "image",
        cloudinaryId: uploaded(folderA()),
      });
      expect(down.status).toBe(503);
      await request(h.app).get("/api/v1/ping").set(as(access));
      expect(h.mediaStorage.destroyed).toEqual([]);
      expect(h.mediaStorage.hasResource(foreign)).toBe(true);
    });
  });

  describe("3 · verificacion acotada: un Cloudinary lento no agota el pool", () => {
    it("con la verificacion ocupada, la siguiente recibe 503 con Retry-After al instante y el resto de la API sigue", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const agent = await signIn(h.passwords.agentA);
      const release = h.mediaStorage.blockVerify();
      try {
        // R1 queda esperando a Cloudinary (retiene UNA conexion del pool de 3).
        const first = register(owner, A().propertyId, {
          type: "image",
          cloudinaryId: uploaded(folderA()),
        }).then((r) => r);
        await vi.waitFor(() => {
          expect(h.mediaStorage.verified).toHaveLength(1);
        });
        const startedAt = Date.now();
        const second = await register(agent, A().propertyId, {
          type: "image",
          cloudinaryId: uploaded(folderA()),
        });
        expect(second.status).toBe(503);
        expect(second.headers["retry-after"]).toBeDefined();
        expect(second.body).toEqual({ status: "error", message: "Servicio no disponible" });
        expect(Date.now() - startedAt).toBeLessThan(2000);
        // La API sigue respondiendo con el pool casi tomado: firmar y otros endpoints funcionan.
        const signed = await sign(agent, A().propertyId, {
          type: "image",
          contentType: "image/png",
          sizeBytes: 10,
        });
        expect(signed.status).toBe(200);
        expect((await request(h.app).get("/api/v1/ping").set(as(owner))).status).toBe(200);
        release();
        expect((await first).status).toBe(201);
      } finally {
        release();
      }
      // Liberado el cupo, se vuelve a poder registrar.
      const again = await register(owner, A().propertyId, {
        type: "image",
        cloudinaryId: uploaded(folderA()),
      });
      expect(again.status).toBe(201);
    });
  });

  describe("4 · limitador global de la integracion", () => {
    it("tras 6 registros en toda la API (cualquier inmobiliaria) el siguiente da 429 con Retry-After; firmar no se ve afectado", async () => {
      const a = await signIn(h.passwords.ownerA);
      const b = await signIn(h.passwords.ownerB);
      const missingA = { type: "image", cloudinaryId: `${folderA()}/no-existe` };
      const missingB = {
        type: "image",
        cloudinaryId: `${mediaFolder(B().id, B().propertyId)}/no-existe`,
      };
      for (let i = 0; i < 3; i += 1) {
        expect((await register(a, A().propertyId, missingA)).status).toBe(422);
        expect((await register(b, B().propertyId, missingB)).status).toBe(422);
      }
      const limitedA = await register(a, A().propertyId, missingA);
      expect(limitedA.status).toBe(429);
      expect(limitedA.body.code).toBe("RATE_LIMITED");
      expect(Number(limitedA.headers["retry-after"])).toBeGreaterThan(0);
      // Es GLOBAL: la otra inmobiliaria tambien queda limitada.
      expect((await register(b, B().propertyId, missingB)).status).toBe(429);
      // Firmar no llama a la Admin API: sigue disponible.
      const signed = await sign(a, A().propertyId, {
        type: "image",
        contentType: "image/png",
        sizeBytes: 10,
      });
      expect(signed.status).toBe(200);
    });
  });

  describe("6 · unicidad en la base (segunda barrera)", () => {
    it("el mismo cloudinaryId no se puede insertar dos veces en el mismo inmueble ni saltandose el servicio", async () => {
      const id = `${folderA()}/duplicado`;
      const insert = () =>
        h.migrator.query(
          `INSERT INTO "PropertyMedia" ("tenantId","propertyId","type","cloudinaryId","position") VALUES ($1,$2,'image',$3,$4)`,
          [A().id, A().propertyId, id, 5],
        );
      await insert();
      await expect(insert()).rejects.toMatchObject({
        code: "23505",
        constraint: "PropertyMedia_property_cloudinaryId_key",
      });
    });
  });
});
