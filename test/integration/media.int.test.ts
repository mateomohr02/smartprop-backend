import { randomUUID } from "node:crypto";
import {
  ApiErrorResponseSchema,
  MediaSignResponseDtoSchema,
  PropertyMediaDtoSchema,
  apiSuccessSchema,
} from "@smartprop/shared";
import request from "supertest";
import { z } from "zod";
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
const MediaEnvelope = apiSuccessSchema(PropertyMediaDtoSchema);
const MediaListEnvelope = apiSuccessSchema(z.array(PropertyMediaDtoSchema));

/** Topes bajos solo para estas pruebas: 4 medios por inmueble y 20 firmas/registros por usuario y hora. */
const MAX_PER_PROPERTY = 4;
const USER_LIMIT = 20;

/**
 * Modulo `media` (M3-04): firma de subida restringida a la carpeta, registro verificado contra el proveedor,
 * edicion, orden atomico y borrado. Postgres real con RLS (rol `app`), dos tenants y Cloudinary FALSO en
 * memoria (`h.mediaStorage`). Cubre las ramas de L02 que tocan los medios (portada obligatoria) y SEC-01.
 */
describe("modulo media: /properties/:id/media (sign, registro, edicion, orden, borrado)", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness({
      media: {
        maxPerProperty: MAX_PER_PROPERTY,
        ratePerUserPerHour: USER_LIMIT,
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
  const q = async (sql: string, params: unknown[] = []) =>
    (await h.migrator.query(sql, params)).rows;

  const A = () => h.seed.a;
  const B = () => h.seed.b;
  const folderA = () => mediaFolder(A().id, A().propertyId);
  const base = (propertyId: string) => `/api/v1/properties/${propertyId}/media`;

  /** Simula que el navegador subio un archivo a Cloudinary (en la carpeta dada) y devuelve su id. */
  const uploaded = (
    folder: string,
    name = randomUUID().replaceAll("-", ""),
    extra: { resourceType?: "image" | "video"; format?: string; bytes?: number } = {},
  ): string => {
    const publicId = `${folder}/${name}`;
    h.mediaStorage.addResource({
      publicId,
      resourceType: extra.resourceType ?? "image",
      format: extra.format ?? "jpg",
      bytes: extra.bytes ?? 1_000,
    });
    return publicId;
  };

  /** Inmueble nuevo sin publicaciones ni medios (como `migrator`). */
  const newProperty = async (tenant: "a" | "b"): Promise<string> =>
    (
      await q(
        `INSERT INTO "Property" ("tenantId","propertyTypeId","address") VALUES ($1,$2,'Calle de prueba 1') RETURNING "id"`,
        [h.seed[tenant].id, h.seed.catalog.propertyTypeId],
      )
    )[0].id as string;

  /** Medio sembrado directo en la base (sin pasar por la API). */
  const seedMedia = async (
    tenant: "a" | "b",
    propertyId: string,
    position: number,
    alt: Record<string, string> = { es: "Texto alternativo" },
    type = "image",
  ): Promise<{ id: string; cloudinaryId: string }> => {
    const cloudinaryId = `${mediaFolder(h.seed[tenant].id, propertyId)}/m${String(position)}x${randomUUID().slice(0, 6)}`;
    const rows = await q(
      `INSERT INTO "PropertyMedia" ("tenantId","propertyId","type","cloudinaryId","position","altByLocale")
       VALUES ($1,$2,$3,$4,$5,$6::jsonb) RETURNING "id"`,
      [h.seed[tenant].id, propertyId, type, cloudinaryId, position, JSON.stringify(alt)],
    );
    return { id: rows[0].id as string, cloudinaryId };
  };

  const mediaRows = (propertyId: string) =>
    q(
      `SELECT "id","cloudinaryId","position","type","altByLocale" FROM "PropertyMedia" WHERE "propertyId" = $1 ORDER BY "position"`,
      [propertyId],
    );

  const revalidateJobs = (propertyId: string) =>
    q(
      `SELECT "tenantId","payload","idempotencyKey" FROM "OutboxJob"
       WHERE "type" = 'revalidate' AND "payload"->>'propertyId' = $1`,
      [propertyId],
    );

  const sign = (
    access: string,
    propertyId: string,
    body: object = { type: "image", contentType: "image/jpeg", sizeBytes: 5000 },
  ) =>
    request(h.app)
      .post(`${base(propertyId)}/sign`)
      .set(as(access))
      .send(body);
  const register = (access: string, propertyId: string, body: object) =>
    request(h.app).post(base(propertyId)).set(as(access)).send(body);
  const update = (access: string, propertyId: string, mediaId: string, body: object) =>
    request(h.app)
      .put(`${base(propertyId)}/${mediaId}`)
      .set(as(access))
      .send(body);
  const reorder = (access: string, propertyId: string, mediaIds: string[]) =>
    request(h.app)
      .put(`${base(propertyId)}/order`)
      .set(as(access))
      .send({ mediaIds });
  const remove = (access: string, propertyId: string, mediaId: string) =>
    request(h.app)
      .delete(`${base(propertyId)}/${mediaId}`)
      .set(as(access));

  /** Barrera: un request mas termina despues de cualquier `finish` pendiente del anterior. */
  const settle = async (access: string) => {
    await request(h.app).get("/api/v1/ping").set(as(access));
  };

  describe("POST /properties/:id/media/sign", () => {
    it("firma la subida restringida a la carpeta del tenant y del inmueble (todos los roles de D10)", async () => {
      const tokens = [h.passwords.ownerA, h.passwords.agentA];
      for (const credential of tokens) {
        const access = await signIn(credential);
        const res = await sign(access, A().propertyId);
        expect(res.status).toBe(200);
        expect(res.headers["cache-control"]).toBe("private, no-store");
        const data = SignEnvelope.parse(res.body).data!;
        expect(data.folder).toBe(folderA());
        expect(data.folder).toBe(`smartprop/${A().id}/properties/${A().propertyId}`);
        expect(data.resourceType).toBe("image");
        expect(data.apiKey).toBe(h.mediaStorage.apiKey);
        expect(data.cloudName).toBe(h.mediaStorage.cloudName);
        // La firma cubre carpeta + timestamp del servidor (reloj inyectado), y no hay secreto en la respuesta.
        expect(data.timestamp).toBe(Math.floor(h.clock.now().getTime() / 1000));
        expect(data.signature).toBe(
          h.mediaStorage.expectedSignature({
            folder: data.folder,
            timestamp: data.timestamp,
            allowed_formats: "jpg,png,webp",
          }),
        );
        // M3-09: `allowedFormats` (valor firmado) ya es parte del contrato y el navegador debe reenviarlo.
        expect(data.allowedFormats).toBe("jpg,png,webp");
        expect(Object.keys(data).sort()).toEqual([
          "allowedFormats",
          "apiKey",
          "cloudName",
          "folder",
          "resourceType",
          "signature",
          "timestamp",
        ]);
      }
    });

    it("tipo video firma resource_type video; plano firma imagen", async () => {
      const access = await signIn(h.passwords.ownerA);
      const video = SignEnvelope.parse(
        (
          await sign(access, A().propertyId, {
            type: "video",
            contentType: "video/mp4",
            sizeBytes: 50_000_000,
          })
        ).body,
      ).data!;
      expect(video.resourceType).toBe("video");
      const plan = SignEnvelope.parse(
        (
          await sign(access, A().propertyId, {
            type: "floorplan",
            contentType: "image/png",
            sizeBytes: 5000,
          })
        ).body,
      ).data!;
      expect(plan.resourceType).toBe("image");
      expect(h.mediaStorage.signed.map((s) => s.resourceType)).toEqual(["video", "image"]);
    });

    it("la carpeta sale de la sesion y del recurso: folder, tenantId o propertyId del body se ignoran", async () => {
      const access = await signIn(h.passwords.ownerA);
      const res = await sign(access, A().propertyId, {
        type: "image",
        contentType: "image/jpeg",
        sizeBytes: 5000,
        folder: `smartprop/${B().id}/properties/${B().propertyId}`,
        tenantId: B().id,
        propertyId: B().propertyId,
        publicId: "elegido-por-el-cliente",
      });
      expect(res.status).toBe(200);
      const data = SignEnvelope.parse(res.body).data!;
      expect(data.folder).toBe(folderA());
      expect(JSON.stringify(res.body)).not.toContain(B().id);
      expect(h.mediaStorage.signed[0]).toEqual({
        folder: folderA(),
        resourceType: "image",
        timestamp: data.timestamp,
        allowedFormats: ["jpg", "png", "webp"],
      });
    });

    it.each([
      ["formato gif", { type: "image", contentType: "image/gif", sizeBytes: 100 }],
      ["mp4 como imagen", { type: "image", contentType: "video/mp4", sizeBytes: 100 }],
      [
        "imagen mayor a 10 MB",
        { type: "image", contentType: "image/png", sizeBytes: 10 * 1024 * 1024 + 1 },
      ],
      [
        "video mayor a 100 MB",
        { type: "video", contentType: "video/mp4", sizeBytes: 100 * 1024 * 1024 + 1 },
      ],
      ["tour no se sube", { type: "tour", contentType: "image/png", sizeBytes: 100 }],
      ["tamano cero", { type: "image", contentType: "image/png", sizeBytes: 0 }],
      ["sin body", {}],
    ])("422 sin firmar: %s", async (_label, body) => {
      const access = await signIn(h.passwords.ownerA);
      const res = await sign(access, A().propertyId, body);
      expect(res.status).toBe(422);
      ApiErrorResponseSchema.parse(res.body);
      expect(res.body.code).toBe("VALIDATION_ERROR");
      expect(h.mediaStorage.signed).toHaveLength(0);
    });

    it("401 sin sesion o con un token invalido", async () => {
      expect(
        (
          await request(h.app)
            .post(`${base(A().propertyId)}/sign`)
            .send({})
        ).status,
      ).toBe(401);
      expect((await sign("token.invalido.x", A().propertyId)).status).toBe(401);
    });

    it("404 si el inmueble es de otro tenant: igual al de un id inexistente, sin firmar", async () => {
      const access = await signIn(h.passwords.ownerA);
      const foreign = await sign(access, B().propertyId);
      const missing = await sign(access, randomUUID());
      const notUuid = await sign(access, "no-es-un-uuid");
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(foreign.body).toEqual(notUuid.body);
      expect(foreign.text).not.toContain(B().propertyId);
      expect(h.mediaStorage.signed).toHaveLength(0);
    });

    it("409 si el inmueble ya llego al tope de medios", async () => {
      const access = await signIn(h.passwords.ownerA);
      for (let position = 1; position < MAX_PER_PROPERTY; position += 1) {
        await seedMedia("a", A().propertyId, position);
      }
      const res = await sign(access, A().propertyId);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("CONFLICT");
      expect(h.mediaStorage.signed).toHaveLength(0);
    });

    it("429 al superar el limite por usuario; otro usuario del mismo tenant no se ve afectado", async () => {
      const agent = await signIn(h.passwords.agentA);
      for (let i = 0; i < USER_LIMIT; i += 1) {
        expect((await sign(agent, A().propertyId)).status).toBe(200);
      }
      const limited = await sign(agent, A().propertyId);
      expect(limited.status).toBe(429);
      expect(limited.body.code).toBe("RATE_LIMITED");
      expect(limited.headers["retry-after"]).toBeDefined();
      const owner = await signIn(h.passwords.ownerA);
      expect((await sign(owner, A().propertyId)).status).toBe(200);
    });
  });

  describe("POST /properties/:id/media (registrar)", () => {
    it("registra un archivo subido: verifica con el proveedor, agrega al final y devuelve el DTO", async () => {
      const access = await signIn(h.passwords.ownerA);
      const publicId = uploaded(folderA(), "nueva1");
      const res = await register(access, A().propertyId, {
        type: "image",
        cloudinaryId: publicId,
        altByLocale: { es: "Living luminoso" },
      });
      expect(res.status).toBe(201);
      const dto = MediaEnvelope.parse(res.body).data!;
      expect(dto).toMatchObject({
        type: "image",
        cloudinaryId: publicId,
        position: 1, // el inmueble sembrado ya tiene la portada en 0
        isCover: false,
        altByLocale: { es: "Living luminoso" },
      });
      expect(dto.url).toContain(publicId);
      expect(JSON.stringify(res.body)).not.toContain(A().id.concat("x")); // sin campos internos extra
      expect(Object.keys(dto).sort()).toEqual([
        "altByLocale",
        "cloudinaryId",
        "id",
        "isCover",
        "position",
        "thumbnailUrl",
        "type",
        "url",
      ]);
      expect(h.mediaStorage.verified).toEqual([{ publicId, resourceType: "image" }]);
      const rows = await mediaRows(A().propertyId);
      expect(rows.map((r) => r.position)).toEqual([0, 1]);
      expect(rows[1]).toMatchObject({ cloudinaryId: publicId, type: "image" });
    });

    it("la primera imagen de un inmueble es la portada (position 0, isCover)", async () => {
      const access = await signIn(h.passwords.ownerA);
      const property = await newProperty("a");
      const publicId = uploaded(mediaFolder(A().id, property));
      const res = await register(access, property, { type: "image", cloudinaryId: publicId });
      expect(res.status).toBe(201);
      expect(MediaEnvelope.parse(res.body).data).toMatchObject({
        position: 0,
        isCover: true,
        altByLocale: {},
      });
    });

    it("videos y planos: se verifican con su tipo y quedan con ese tipo", async () => {
      const access = await signIn(h.passwords.ownerA);
      const property = await newProperty("a");
      const folder = mediaFolder(A().id, property);
      const video = uploaded(folder, "vid", {
        resourceType: "video",
        format: "mp4",
        bytes: 5_000_000,
      });
      const plan = uploaded(folder, "plan", { format: "png" });
      expect(
        (await register(access, property, { type: "video", cloudinaryId: video })).status,
      ).toBe(201);
      expect(
        (await register(access, property, { type: "floorplan", cloudinaryId: plan })).status,
      ).toBe(201);
      expect(h.mediaStorage.verified.map((v) => v.resourceType)).toEqual(["video", "image"]);
      expect((await mediaRows(property)).map((r) => r.type)).toEqual(["video", "floorplan"]);
    });

    it("422 si el archivo NO existe en Cloudinary: no se registra nada", async () => {
      const access = await signIn(h.passwords.ownerA);
      const res = await register(access, A().propertyId, {
        type: "image",
        cloudinaryId: `${folderA()}/inexistente`,
      });
      expect(res.status).toBe(422);
      expect(res.body.errors[0].field).toBe("cloudinaryId");
      expect(await mediaRows(A().propertyId)).toHaveLength(1);
    });

    it("422 con el tipo real de Cloudinary, no el declarado: formato gif, imagen enorme, video declarado como imagen", async () => {
      const access = await signIn(h.passwords.ownerA);
      const gif = uploaded(folderA(), "gif1", { format: "gif" });
      const huge = uploaded(folderA(), "huge", { bytes: 10 * 1024 * 1024 + 1 });
      const video = uploaded(folderA(), "vid1", { resourceType: "video", format: "mp4" });
      for (const [type, id] of [
        ["image", gif],
        ["image", huge],
        ["image", video], // existe como video, no como imagen
        ["video", gif], // existe como imagen, no como video
      ] as const) {
        const res = await register(access, A().propertyId, { type, cloudinaryId: id });
        expect(res.status, `${type} ${id}`).toBe(422);
      }
      expect(await mediaRows(A().propertyId)).toHaveLength(1);
    });

    it("422 si el id no es de la carpeta de ESTE inmueble, y ni siquiera se consulta a Cloudinary", async () => {
      const access = await signIn(h.passwords.ownerA);
      const otherProperty = await newProperty("a");
      const candidates = [
        uploaded(mediaFolder(B().id, B().propertyId), "ajeno"), // carpeta de B (existe en Cloudinary)
        uploaded(mediaFolder(A().id, otherProperty), "otro-inmueble"), // otro inmueble de A
        uploaded(`smartprop/${A().id}`, "raiz"),
        uploaded("otra-carpeta", "suelto"),
        `${folderA()}/../${otherProperty}/x`,
        `${folderA()}//x`,
        `${folderA()}/sub/x`,
        `${folderA()}/a.b`,
        `${folderA()}/%2e%2e`,
        folderA().toUpperCase().concat("/x"),
      ];
      for (const cloudinaryId of candidates) {
        const res = await register(access, A().propertyId, { type: "image", cloudinaryId });
        expect(res.status, cloudinaryId).toBe(422);
        expect(res.text).not.toContain(B().id);
      }
      expect(h.mediaStorage.verified).toHaveLength(0);
      expect(await mediaRows(A().propertyId)).toHaveLength(1);
    });

    it("409 si el mismo cloudinaryId ya esta registrado", async () => {
      const access = await signIn(h.passwords.ownerA);
      const publicId = uploaded(folderA(), "dup");
      expect(
        (await register(access, A().propertyId, { type: "image", cloudinaryId: publicId })).status,
      ).toBe(201);
      const again = await register(access, A().propertyId, {
        type: "image",
        cloudinaryId: publicId,
      });
      expect(again.status).toBe(409);
      expect(again.body.code).toBe("CONFLICT");
      expect(await mediaRows(A().propertyId)).toHaveLength(2);
    });

    it("409 al llegar al tope configurado de medios por inmueble", async () => {
      const access = await signIn(h.passwords.ownerA);
      for (let i = 1; i < MAX_PER_PROPERTY; i += 1) {
        const res = await register(access, A().propertyId, {
          type: "image",
          cloudinaryId: uploaded(folderA()),
        });
        expect(res.status).toBe(201);
      }
      const over = await register(access, A().propertyId, {
        type: "image",
        cloudinaryId: uploaded(folderA()),
      });
      expect(over.status).toBe(409);
      expect(await mediaRows(A().propertyId)).toHaveLength(MAX_PER_PROPERTY);
    });

    it("503 si Cloudinary no responde: no se registra y el error no filtra detalles", async () => {
      const access = await signIn(h.passwords.ownerA);
      const publicId = uploaded(folderA(), "x1");
      h.mediaStorage.failVerify = 1;
      const res = await register(access, A().propertyId, { type: "image", cloudinaryId: publicId });
      expect(res.status).toBe(503);
      // El errorHandler no expone `code` ni detalle en los 5xx: solo el mensaje permitido.
      expect(res.body).toEqual({ status: "error", message: "Servicio no disponible" });
      expect(await mediaRows(A().propertyId)).toHaveLength(1);
      // Reintento: ahora si.
      expect(
        (await register(access, A().propertyId, { type: "image", cloudinaryId: publicId })).status,
      ).toBe(201);
    });

    it("422 con texto alternativo invalido (idioma desconocido, vacio o de mas de 200 caracteres)", async () => {
      const access = await signIn(h.passwords.ownerA);
      const publicId = uploaded(folderA(), "alt1");
      for (const altByLocale of [{ xx: "hola" }, { es: "" }, { es: "a".repeat(201) }, { es: 5 }]) {
        const res = await register(access, A().propertyId, {
          type: "image",
          cloudinaryId: publicId,
          altByLocale,
        });
        expect(res.status, JSON.stringify(altByLocale)).toBe(422);
      }
    });

    it("404 si el inmueble es de otro tenant (aunque el archivo exista) y no consulta a Cloudinary", async () => {
      const access = await signIn(h.passwords.ownerA);
      const own = uploaded(mediaFolder(B().id, B().propertyId), "de-b");
      const foreign = await register(access, B().propertyId, { type: "image", cloudinaryId: own });
      const missing = await register(access, randomUUID(), { type: "image", cloudinaryId: own });
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
      expect(h.mediaStorage.verified).toHaveLength(0);
      expect(await mediaRows(B().propertyId)).toHaveLength(1);
    });

    it("registros simultaneos no repiten posicion ni dejan huecos (el inmueble se bloquea; el pool del arnes es de 3 conexiones, por eso 2)", async () => {
      const access = await signIn(h.passwords.ownerA);
      const property = await newProperty("a");
      const folder = mediaFolder(A().id, property);
      const ids = [uploaded(folder), uploaded(folder)];
      const results = await Promise.all(
        ids.map((cloudinaryId) => register(access, property, { type: "image", cloudinaryId })),
      );
      expect(results.map((r) => r.status)).toEqual([201, 201]);
      expect((await mediaRows(property)).map((r) => r.position)).toEqual([0, 1]);
    });

    it("encola `revalidate` (solo IDs) si el inmueble tiene una publicacion publicada, y no si no la tiene", async () => {
      const access = await signIn(h.passwords.ownerA);
      const res = await register(access, A().propertyId, {
        type: "image",
        cloudinaryId: uploaded(folderA()),
      });
      expect(res.status).toBe(201);
      const jobs = await revalidateJobs(A().propertyId);
      const media = jobs.filter((j) =>
        String(j.idempotencyKey).includes("revalidate:media.changed:"),
      );
      expect(media).toHaveLength(1);
      expect(media[0].tenantId).toBe(A().id);
      expect(media[0].payload).toEqual({ propertyId: A().propertyId, event: "media.changed" });

      const draftProperty = await newProperty("a");
      await register(access, draftProperty, {
        type: "image",
        cloudinaryId: uploaded(mediaFolder(A().id, draftProperty)),
      });
      expect(await revalidateJobs(draftProperty)).toHaveLength(0);
    });
  });

  describe("PUT /properties/:id/media/:mediaId (texto alternativo)", () => {
    it("reemplaza el texto alternativo por idioma y devuelve el DTO", async () => {
      const access = await signIn(h.passwords.agentA);
      const res = await update(access, A().propertyId, A().mediaId, {
        altByLocale: { es: "Fachada", pt: "Fachada PT" },
      });
      expect(res.status).toBe(200);
      expect(MediaEnvelope.parse(res.body).data).toMatchObject({
        id: A().mediaId,
        isCover: true,
        altByLocale: { es: "Fachada", pt: "Fachada PT" },
      });
      expect((await mediaRows(A().propertyId))[0]!.altByLocale).toEqual({
        es: "Fachada",
        pt: "Fachada PT",
      });
    });

    it("422 con texto invalido; la base no cambia", async () => {
      const access = await signIn(h.passwords.ownerA);
      for (const altByLocale of [{ es: "" }, { zz: "x" }, { es: "a".repeat(201) }, "texto", null]) {
        const res = await update(access, A().propertyId, A().mediaId, { altByLocale });
        expect(res.status).toBe(422);
      }
      expect((await mediaRows(A().propertyId))[0]!.altByLocale).toEqual({
        es: "Frente de la casa",
      });
    });

    it("404: medio de otro inmueble del mismo tenant, inexistente o de otro tenant", async () => {
      const access = await signIn(h.passwords.ownerA);
      const otherProperty = await newProperty("a");
      const mine = await seedMedia("a", otherProperty, 0);
      const bodies = [];
      for (const [propertyId, mediaId] of [
        [A().propertyId, mine.id], // el medio existe pero no es de ese inmueble
        [otherProperty, A().mediaId],
        [A().propertyId, randomUUID()],
        [A().propertyId, B().mediaId],
        [B().propertyId, B().mediaId],
      ] as const) {
        const res = await update(access, propertyId, mediaId, { altByLocale: { es: "x" } });
        expect(res.status, `${propertyId}/${mediaId}`).toBe(404);
        bodies.push(res.body);
      }
      expect(new Set(bodies.map((b) => JSON.stringify(b))).size).toBe(1);
      expect((await mediaRows(B().propertyId))[0]!.altByLocale).toEqual({
        es: "Frente de la casa",
      });
    });

    it("encola `revalidate` con una publicacion publicada", async () => {
      const access = await signIn(h.passwords.ownerA);
      await update(access, A().propertyId, A().mediaId, { altByLocale: { es: "Otro texto" } });
      const jobs = (await revalidateJobs(A().propertyId)).filter((j) =>
        String(j.idempotencyKey).includes("revalidate:media.changed:"),
      );
      expect(jobs).toHaveLength(1);
      expect(jobs[0].payload).toEqual({ propertyId: A().propertyId, event: "media.changed" });
    });
  });

  describe("PUT /properties/:id/media/order", () => {
    const threeMedia = async () => {
      const property = await newProperty("a");
      const ids = [];
      for (let position = 0; position < 3; position += 1)
        ids.push((await seedMedia("a", property, position)).id);
      return { property, ids };
    };

    it("reordena de forma atomica (incluido un intercambio) y deja posiciones 0..n-1", async () => {
      const access = await signIn(h.passwords.ownerA);
      const { property, ids } = await threeMedia();
      const reversed = [...ids].reverse();
      const res = await reorder(access, property, reversed);
      expect(res.status).toBe(200);
      const list = MediaListEnvelope.parse(res.body).data!;
      expect(list.map((m) => m.id)).toEqual(reversed);
      expect(list.map((m) => m.position)).toEqual([0, 1, 2]);
      expect(list.map((m) => m.isCover)).toEqual([true, false, false]);
      expect((await mediaRows(property)).map((r) => r.id)).toEqual(reversed);
    });

    it("la misma lista en el mismo orden es valida (idempotente)", async () => {
      const access = await signIn(h.passwords.ownerA);
      const { property, ids } = await threeMedia();
      expect((await reorder(access, property, ids)).status).toBe(200);
      expect((await mediaRows(property)).map((r) => r.id)).toEqual(ids);
    });

    it("422 si falta uno, sobra uno o hay un id ajeno o inexistente: nada cambia", async () => {
      const access = await signIn(h.passwords.ownerA);
      const { property, ids } = await threeMedia();
      const cases: string[][] = [
        ids.slice(0, 2), // falta uno
        [...ids, randomUUID()], // sobra uno inexistente
        [ids[0]!, ids[1]!, B().mediaId], // un id de OTRO tenant en lugar del tercero
        [...ids, B().mediaId],
        [ids[0]!, ids[1]!, A().mediaId], // un medio de otro inmueble del mismo tenant
      ];
      for (const mediaIds of cases) {
        const res = await reorder(access, property, mediaIds);
        expect(res.status, JSON.stringify(mediaIds)).toBe(422);
      }
      // Repetidos: lo frena el contrato.
      expect((await reorder(access, property, [ids[0]!, ids[0]!, ids[1]!])).status).toBe(422);
      expect((await reorder(access, property, [])).status).toBe(422);
      expect((await mediaRows(property)).map((r) => r.id)).toEqual(ids);
      expect(await mediaRows(B().propertyId)).toHaveLength(1);
    });

    it("404 si el inmueble es de otro tenant o no existe (mismo cuerpo)", async () => {
      const access = await signIn(h.passwords.ownerA);
      const foreign = await reorder(access, B().propertyId, [B().mediaId]);
      const missing = await reorder(access, randomUUID(), [B().mediaId]);
      expect(foreign.status).toBe(404);
      expect(foreign.body).toEqual(missing.body);
    });

    it("encola `revalidate` con una publicacion publicada (y la portada cambia)", async () => {
      const access = await signIn(h.passwords.ownerA);
      const second = await seedMedia("a", A().propertyId, 1);
      const res = await reorder(access, A().propertyId, [second.id, A().mediaId]);
      expect(res.status).toBe(200);
      expect(MediaListEnvelope.parse(res.body).data![0]).toMatchObject({
        id: second.id,
        isCover: true,
      });
      const jobs = (await revalidateJobs(A().propertyId)).filter((j) =>
        String(j.idempotencyKey).includes("revalidate:media.changed:"),
      );
      expect(jobs).toHaveLength(1);
    });
  });

  describe("DELETE /properties/:id/media/:mediaId", () => {
    it("borra la fila, recompacta las posiciones y pide destroy del id PROPIO a Cloudinary", async () => {
      const access = await signIn(h.passwords.ownerA);
      const property = await newProperty("a");
      const rows = [
        await seedMedia("a", property, 0),
        await seedMedia("a", property, 1),
        await seedMedia("a", property, 2),
      ];
      h.mediaStorage.addResource({
        publicId: rows[1]!.cloudinaryId,
        resourceType: "image",
        format: "jpg",
        bytes: 10,
      });
      const res = await remove(access, property, rows[1]!.id);
      expect(res.status).toBe(200);
      expect(res.body.data).toBeNull();
      expect((await mediaRows(property)).map((r) => [r.id, r.position])).toEqual([
        [rows[0]!.id, 0],
        [rows[2]!.id, 1],
      ]);
      await vi.waitFor(() => {
        expect(h.mediaStorage.destroyed).toEqual([
          { publicId: rows[1]!.cloudinaryId, resourceType: "image" },
        ]);
      });
      expect(h.mediaStorage.hasResource(rows[1]!.cloudinaryId)).toBe(false);
    });

    it("videos se destruyen como resource_type video", async () => {
      const access = await signIn(h.passwords.ownerA);
      const property = await newProperty("a");
      await seedMedia("a", property, 0);
      const video = await seedMedia("a", property, 1, {}, "video");
      expect((await remove(access, property, video.id)).status).toBe(200);
      await vi.waitFor(() => {
        expect(h.mediaStorage.destroyed).toEqual([
          { publicId: video.cloudinaryId, resourceType: "video" },
        ]);
      });
    });

    it("si Cloudinary falla, la fila ya borrada se mantiene borrada y la respuesta sigue siendo 200", async () => {
      const access = await signIn(h.passwords.ownerA);
      const property = await newProperty("a");
      const media = await seedMedia("a", property, 0);
      h.mediaStorage.failDestroy = 1;
      const res = await remove(access, property, media.id);
      expect(res.status).toBe(200);
      expect(await mediaRows(property)).toHaveLength(0);
      await vi.waitFor(() => {
        expect(h.mediaStorage.destroyed).toHaveLength(1);
      });
      // El proceso sigue sano: el siguiente request funciona.
      expect((await sign(access, property)).status).toBe(200);
    });

    it("409 si es la unica portada de una publicacion publicada: no se borra ni se llama a destroy", async () => {
      const access = await signIn(h.passwords.ownerA);
      const res = await remove(access, A().propertyId, A().mediaId);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("CONFLICT");
      expect(res.body.message).toMatch(/portada/i);
      expect(await mediaRows(A().propertyId)).toHaveLength(1);
      await settle(access);
      expect(h.mediaStorage.destroyed).toHaveLength(0);
    });

    it("borrar la portada es posible si la siguiente imagen tiene texto alternativo; si no, 409", async () => {
      const access = await signIn(h.passwords.ownerA);
      const noAlt = await seedMedia("a", A().propertyId, 1, {});
      expect((await remove(access, A().propertyId, A().mediaId)).status).toBe(409);
      expect(
        (await update(access, A().propertyId, noAlt.id, { altByLocale: { es: "Nueva portada" } }))
          .status,
      ).toBe(200);
      expect((await remove(access, A().propertyId, A().mediaId)).status).toBe(200);
      const rows = await mediaRows(A().propertyId);
      expect(rows.map((r) => [r.id, r.position])).toEqual([[noAlt.id, 0]]);
    });

    it("borrar un medio que no es la portada es posible aunque quede una sola imagen", async () => {
      const access = await signIn(h.passwords.ownerA);
      const extra = await seedMedia("a", A().propertyId, 1, {});
      expect((await remove(access, A().propertyId, extra.id)).status).toBe(200);
      expect(await mediaRows(A().propertyId)).toHaveLength(1);
    });

    it("sin publicaciones publicadas se puede borrar el unico medio", async () => {
      const access = await signIn(h.passwords.ownerA);
      const property = await newProperty("a");
      const only = await seedMedia("a", property, 0);
      expect((await remove(access, property, only.id)).status).toBe(200);
      expect(await mediaRows(property)).toHaveLength(0);
      expect(await revalidateJobs(property)).toHaveLength(0);
    });

    it("encola `revalidate` con una publicacion publicada", async () => {
      const access = await signIn(h.passwords.ownerA);
      const extra = await seedMedia("a", A().propertyId, 1, {});
      expect((await remove(access, A().propertyId, extra.id)).status).toBe(200);
      const jobs = (await revalidateJobs(A().propertyId)).filter((j) =>
        String(j.idempotencyKey).includes("revalidate:media.changed:"),
      );
      expect(jobs).toHaveLength(1);
      expect(jobs[0].payload).toEqual({ propertyId: A().propertyId, event: "media.changed" });
    });

    it("404 (mismo cuerpo) para un medio de otro tenant, de otro inmueble o inexistente; destroy nunca se llama", async () => {
      const access = await signIn(h.passwords.ownerA);
      const otherProperty = await newProperty("a");
      const mine = await seedMedia("a", otherProperty, 0);
      const bodies = [];
      for (const [propertyId, mediaId] of [
        [B().propertyId, B().mediaId],
        [A().propertyId, B().mediaId],
        [A().propertyId, mine.id],
        [A().propertyId, randomUUID()],
        [randomUUID(), A().mediaId],
      ] as const) {
        const res = await remove(access, propertyId, mediaId);
        expect(res.status, `${propertyId}/${mediaId}`).toBe(404);
        bodies.push(JSON.stringify(res.body));
      }
      expect(new Set(bodies).size).toBe(1);
      await settle(access);
      expect(h.mediaStorage.destroyed).toHaveLength(0);
      expect(await mediaRows(B().propertyId)).toHaveLength(1);
      expect(await mediaRows(otherProperty)).toHaveLength(1);
    });
  });

  describe("aislamiento entre tenants (SEC-01): B no puede operar sobre los medios de A", () => {
    it("B no firma, registra, ordena, edita ni borra; el 404 es identico al de un recurso inexistente y A no cambia", async () => {
      const b = await signIn(h.passwords.ownerB);
      const before = await mediaRows(A().propertyId);
      const aFile = uploaded(folderA(), "de-a"); // existe en Cloudinary, en la carpeta de A
      const results = [
        await sign(b, A().propertyId),
        await register(b, A().propertyId, { type: "image", cloudinaryId: aFile }),
        await reorder(b, A().propertyId, [A().mediaId]),
        await update(b, A().propertyId, A().mediaId, { altByLocale: { es: "hackeado" } }),
        await remove(b, A().propertyId, A().mediaId),
        await update(b, B().propertyId, A().mediaId, { altByLocale: { es: "hackeado" } }),
        await remove(b, B().propertyId, A().mediaId),
      ];
      for (const res of results) {
        expect(res.status).toBe(404);
        expect(res.text).not.toContain(A().id);
        expect(res.text).not.toContain(A().propertyId);
      }
      expect(await mediaRows(A().propertyId)).toEqual(before);
      expect(h.mediaStorage.verified).toHaveLength(0);
      expect(h.mediaStorage.signed).toHaveLength(0);
      await settle(b);
      expect(h.mediaStorage.destroyed).toHaveLength(0);
    });

    it("B no puede registrar en SU inmueble un id de la carpeta de A, aunque exista en Cloudinary", async () => {
      const b = await signIn(h.passwords.ownerB);
      const aFile = uploaded(folderA(), "robado");
      const res = await register(b, B().propertyId, { type: "image", cloudinaryId: aFile });
      expect(res.status).toBe(422);
      expect(res.text).not.toContain(A().id);
      expect(h.mediaStorage.verified).toHaveLength(0);
      expect(await mediaRows(B().propertyId)).toHaveLength(1);
      // Ni siquiera con el prefijo de B pero el uuid de inmueble de A.
      const mixed = uploaded(mediaFolder(B().id, A().propertyId), "mezcla");
      expect(
        (await register(b, B().propertyId, { type: "image", cloudinaryId: mixed })).status,
      ).toBe(422);
    });

    it("la firma de B es de la carpeta de B, nunca de la de A", async () => {
      const b = await signIn(h.passwords.ownerB);
      const data = SignEnvelope.parse((await sign(b, B().propertyId)).body).data!;
      expect(data.folder).toBe(mediaFolder(B().id, B().propertyId));
      expect(data.folder).not.toContain(A().id);
    });
  });
  /* ---- M3-05: regla de portada en order y PUT :mediaId, lock del inmueble y AuditLog ---------- */

  describe("regla de portada de una publicacion publicada en `order` y `PUT :mediaId` (L02)", () => {
    it("PUT: vaciar el texto alternativo de la PORTADA responde 409 y no cambia nada ni encola revalidate", async () => {
      const access = await signIn(h.passwords.ownerA);
      const before = (await revalidateJobs(A().propertyId)).length;
      const res = await update(access, A().propertyId, A().mediaId, { altByLocale: {} });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe("CONFLICT");
      expect(res.body.message).toMatch(/portada/i);
      expect((await mediaRows(A().propertyId))[0]!.altByLocale).toEqual({
        es: "Frente de la casa",
      });
      expect(await revalidateJobs(A().propertyId)).toHaveLength(before);
    });

    it("PUT: dejar el texto en otro idioma pero sin el del idioma por defecto tambien la rompe", async () => {
      const access = await signIn(h.passwords.ownerA);
      const res = await update(access, A().propertyId, A().mediaId, {
        altByLocale: { pt: "Frente" },
      });
      expect(res.status).toBe(409);
    });

    it("PUT: vaciar el texto de una imagen que NO es la portada, o de un inmueble sin publicada, si se puede", async () => {
      const access = await signIn(h.passwords.ownerA);
      const second = await seedMedia("a", A().propertyId, 1);
      expect((await update(access, A().propertyId, second.id, { altByLocale: {} })).status).toBe(
        200,
      );
      const draft = await newProperty("a");
      const only = await seedMedia("a", draft, 0);
      expect((await update(access, draft, only.id, { altByLocale: {} })).status).toBe(200);
    });

    it("order: poner primera una imagen sin texto alternativo responde 409 y conserva el orden; con texto, 200", async () => {
      const access = await signIn(h.passwords.ownerA);
      const noAlt = await seedMedia("a", A().propertyId, 1, {});
      const rejected = await reorder(access, A().propertyId, [noAlt.id, A().mediaId]);
      expect(rejected.status).toBe(409);
      expect((await mediaRows(A().propertyId)).map((r) => r.id)).toEqual([A().mediaId, noAlt.id]);
      await update(access, A().propertyId, noAlt.id, { altByLocale: { es: "Texto" } });
      expect((await reorder(access, A().propertyId, [noAlt.id, A().mediaId])).status).toBe(200);
    });

    it("order sin publicada: cualquier orden es valido", async () => {
      const access = await signIn(h.passwords.ownerA);
      const draft = await newProperty("a");
      const a = await seedMedia("a", draft, 0);
      const b = await seedMedia("a", draft, 1, {});
      expect((await reorder(access, draft, [b.id, a.id])).status).toBe(200);
    });
  });

  describe("PUT :mediaId toma el lock del inmueble (carrera con publicar y con otros cambios de medios)", () => {
    it("mientras otra transaccion tiene bloqueado el inmueble, el PUT espera y termina cuando se libera", async () => {
      const access = await signIn(h.passwords.ownerA);
      const other = await h.pg.connect("migrator");
      try {
        await other.query("BEGIN");
        await other.query(`SELECT 1 FROM "Property" WHERE "id" = $1 FOR UPDATE`, [A().propertyId]);
        let done = false;
        const pending = update(access, A().propertyId, A().mediaId, {
          altByLocale: { es: "Texto nuevo" },
        }).then((res) => {
          done = true;
          return res;
        });
        await new Promise((resolve) => setTimeout(resolve, 400));
        expect(done, "el PUT no debe avanzar con el inmueble bloqueado").toBe(false);
        await other.query("COMMIT");
        expect((await pending).status).toBe(200);
      } finally {
        await other.end();
      }
    });
  });

  describe("AuditLog de altas y bajas de medios (solo ids)", () => {
    it("registrar y borrar dejan `media.add` / `media.remove` con ids y tipo, sin cloudinaryId ni texto", async () => {
      const access = await signIn(h.passwords.ownerA);
      const publicId = uploaded(folderA(), "auditada");
      const created = await register(access, A().propertyId, {
        type: "image",
        cloudinaryId: publicId,
        altByLocale: { es: "Texto privado de prueba" },
      });
      expect(created.status).toBe(201);
      const mediaId = MediaEnvelope.parse(created.body).data!.id;
      expect((await remove(access, A().propertyId, mediaId)).status).toBe(200);
      const rows = await q(
        `SELECT "action","entity","entityId","tenantId","before","after","userId" FROM "AuditLog"
         WHERE "action" IN ('media.add','media.remove') ORDER BY "createdAt"`,
      );
      expect(rows.map((r) => r.action)).toEqual(["media.add", "media.remove"]);
      for (const row of rows) {
        expect(row).toMatchObject({ entity: "PropertyMedia", entityId: mediaId, tenantId: A().id });
        expect(row.userId).not.toBeNull();
      }
      expect(rows[0].after).toEqual({ propertyId: A().propertyId, type: "image" });
      expect(rows[1].before).toEqual({ propertyId: A().propertyId, type: "image" });
      expect(JSON.stringify(rows)).not.toMatch(/auditada|Texto privado/);
    });
  });
});
