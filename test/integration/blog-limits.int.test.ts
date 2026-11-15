import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";
import { doc } from "../../test-utils/blog-world.js";
import { prepareInventoryWorld, type InventoryWorld } from "../../test-utils/inventory-fixtures.js";

/**
 * Limites de velocidad del blog (M7-02): las escrituras y las firmas de subida cuentan por usuario de la SESION y por
 * inmobiliaria (nunca por datos del body), y fallan CERRADO. Topes bajos solo para esta prueba.
 */
describe("blog: rate limit de escrituras y de firmas de subida", () => {
  let h: AuthHarness;
  let w: InventoryWorld;
  let app: ReturnType<AuthHarness["build"]>["app"];
  let tenantCapped: ReturnType<AuthHarness["build"]>["app"];

  const allow = { isEnabled: () => Promise.resolve(true) };

  beforeAll(async () => {
    h = await startAuthHarness();
    w = await prepareInventoryWorld(h);
    app = h.build({}, undefined, {
      featureGate: allow,
      blog: {
        writePerUserPerMinute: 2,
        writePerTenantPerMinute: 100,
        signPerUserPerHour: 1,
        signPerTenantPerHour: 50,
      },
    }).app;
    tenantCapped = h.build({}, undefined, {
      featureGate: allow,
      blog: { writePerUserPerMinute: 100, writePerTenantPerMinute: 2 },
    }).app;
  }, 240_000);
  afterAll(async () => {
    await h?.close();
  });

  const body = {
    translations: [{ locale: "es", title: "Nota de prueba de limites", contentJson: doc() }],
  };
  const create = (user: "ownerA" | "agentA" | "ownerB") =>
    request(app).post("/api/v1/posts").set(w.as(user)).send(body);

  it("el tercer alta de un usuario en el minuto responde 429 RATE_LIMITED con Retry-After; otro usuario y otro tenant no se ven afectados por ese contador", async () => {
    expect((await create("ownerA")).status).toBe(201);
    expect((await create("ownerA")).status).toBe(201);
    const limited = await create("ownerA");
    expect(limited.status).toBe(429);
    expect((limited.body as { code?: string }).code).toBe("RATE_LIMITED");
    expect(limited.headers["retry-after"]).toBeDefined();
    // Otro usuario de A tiene su propio contador de usuario.
    expect((await create("agentA")).status).toBe(201);
    // Otro tenant: contadores propios.
    expect((await create("ownerB")).status).toBe(201);
  });

  it("el tope por inmobiliaria tambien corta: con 2 escrituras ya hechas en el minuto, otro usuario de la misma inmobiliaria recibe 429 y B no", async () => {
    // Una ventana nueva: los contadores del test anterior ya no cuentan.
    h.clock.advance(3_600_000);
    const send = (user: "ownerA" | "agentA" | "ownerB") =>
      request(tenantCapped).post("/api/v1/posts").set(w.as(user)).send(body);
    expect((await send("ownerA")).status).toBe(201);
    expect((await send("ownerA")).status).toBe(201);
    expect((await send("agentA")).status).toBe(429);
    expect((await send("ownerB")).status).toBe(201);
  });

  it("la firma de subida tiene su propio contador por usuario (1 por hora aca) y cuenta aparte de las escrituras", async () => {
    const sign = () =>
      request(app)
        .post("/api/v1/posts/media/sign")
        .set(w.as("ownerB"))
        .send({ type: "image", contentType: "image/png", sizeBytes: 1000 });
    expect((await sign()).status).toBe(200);
    expect((await sign()).status).toBe(429);
  });
});
