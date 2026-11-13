import { ApiErrorResponseSchema } from "@smartprop/shared";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import {
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
  type Credentials,
} from "../../test-utils/auth-harness.js";

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

const fail = (res: request.Response, status: number, code: string) => {
  expect(res.status).toBe(status);
  expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code });
};

function helpers(h: () => AuthHarness) {
  const signIn = async (credential: Credentials) => {
    const res = await request(h().app).post("/api/v1/auth/login").send(loginBody(credential));
    expect(res.status).toBe(200);
    return parseSetCookies(res).sp_access!.value;
  };
  const as = (access: string) => ({ Authorization: `Bearer ${access}` });
  const q = async (sql: string, params: unknown[] = []) =>
    (await h().migrator.query(sql, params)).rows;
  return { signIn, as, q };
}

describe("titularidad unica y transferencia (M3, B11)", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness();
  });
  afterEach(async () => {
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });
  const { signIn, as, q } = helpers(() => h);

  const transfer = (access: string, userId: string, password: string) =>
    request(h.app)
      .post("/api/v1/tenant/transfer-ownership")
      .set(as(access))
      .send({ userId, password });
  const owners = (tenantId: string) =>
    q(`SELECT "id" FROM "User" WHERE "tenantId" = $1 AND "role" = 'owner'`, [tenantId]);
  const addUser = async (tenantId: string, email: string, role: "admin" | "agent") =>
    (
      await q(
        `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash")
         VALUES ($1,$2,$3,$3,'Extra','hash-extra') RETURNING "id"`,
        [tenantId, role, email],
      )
    )[0].id as string;
  const jobs = () =>
    q(`SELECT * FROM "OutboxJob" WHERE "payload"->>'template' = 'ownership_transferred'`);

  it("la base impide dos titulares en un tenant (indice unico parcial) pero permite uno por tenant", async () => {
    await expect(
      h.migrator.query(
        `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash")
         VALUES ($1,'owner','otro-owner@example.com','otro-owner@example.com','X','h')`,
        [h.seed.a.id],
      ),
    ).rejects.toMatchObject({ code: "23505", constraint: "User_tenantId_owner_key" });
    await expect(
      h.migrator.query(`UPDATE "User" SET "role" = 'owner' WHERE "id" = $1`, [h.seed.a.agentId]),
    ).rejects.toMatchObject({ code: "23505" });
    expect(await owners(h.seed.a.id)).toHaveLength(1);
    expect(await owners(h.seed.b.id)).toHaveLength(1);
  });

  it("dos transferencias concurrentes del mismo titular: una entra, la otra da 409 y queda UN solo titular", async () => {
    const adminId = await addUser(h.seed.a.id, "admin-extra@example.com", "admin");
    const owner = await signIn(h.passwords.ownerA);
    const password = h.passwords.ownerA.password;
    // Interleaving DETERMINISTA: sin esto, que la segunda transferencia llegue antes o despues del commit de la
    // primera depende de la carga de la maquina (despues del commit el servicio ve que el actor ya no es titular
    // y responde 404, tambien correcto, pero no es lo que esta prueba quiere ejercitar). Se retiene el bloqueo de
    // fila del titular desde otra conexion, se disparan las dos transferencias y se espera (por condicion) a que
    // AMBAS esten bloqueadas en `FOR UPDATE` (la primera espera la transaccion y la segunda, la fila: `transactionid` y
    // `tuple` en `pg_locks`, que cualquier rol puede leer a diferencia de `pg_stat_activity`); recien entonces se libera: la segunda debe ver el rol ya cambiado.
    await h.migrator.query("BEGIN");
    let pending: Promise<request.Response[]> | undefined;
    try {
      await h.migrator.query(`SELECT 1 FROM "User" WHERE "id" = $1 FOR UPDATE`, [h.seed.a.ownerId]);
      pending = Promise.all([
        transfer(owner, h.seed.a.agentId, password),
        transfer(owner, adminId, password),
      ]);
      await expect
        .poll(
          async () =>
            Number(
              (
                await q(
                  `SELECT count(DISTINCT pid)::int AS n FROM pg_locks
                   WHERE NOT granted AND locktype IN ('transactionid', 'tuple')`,
                )
              )[0].n,
            ),
          { timeout: 30_000 },
        )
        .toBe(2);
    } finally {
      await h.migrator.query("COMMIT");
    }
    const results = await pending!;
    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    fail(
      results.find((res) => res.status === 409)!,
      409,
      "CONFLICT",
    );
    const current = await owners(h.seed.a.id);
    expect(current).toHaveLength(1);
    const winner = results.find((res) => res.status === 200)!.body.data.owner.id as string;
    expect(current[0].id).toBe(winner);
    expect([h.seed.a.agentId, adminId]).toContain(winner);
    // Una sola transferencia dejo rastro: una auditoria y un aviso por cada parte.
    expect(
      await q(`SELECT 1 FROM "AuditLog" WHERE "action" = 'tenant.ownership_transferred'`),
    ).toHaveLength(1);
    expect(await jobs()).toHaveLength(2);
    // B no cambio.
    expect((await owners(h.seed.b.id))[0].id).toBe(h.seed.b.ownerId);
  });

  it("la transferencia degrada primero al actual y promueve despues: el titular anterior queda admin", async () => {
    const owner = await signIn(h.passwords.ownerA);
    expect((await transfer(owner, h.seed.a.agentId, h.passwords.ownerA.password)).status).toBe(200);
    const roles = await q(`SELECT "id","role" FROM "User" WHERE "tenantId" = $1`, [h.seed.a.id]);
    expect(Object.fromEntries(roles.map((row) => [row.id, row.role]))).toEqual({
      [h.seed.a.ownerId]: "admin",
      [h.seed.a.agentId]: "owner",
    });
  });

  it("cierra TODAS las sesiones del titular anterior (access y refresh) y no las del nuevo", async () => {
    const first = await request(h.app)
      .post("/api/v1/auth/login")
      .send(loginBody(h.passwords.ownerA));
    const second = await request(h.app)
      .post("/api/v1/auth/login")
      .send(loginBody(h.passwords.ownerA));
    const target = await request(h.app)
      .post("/api/v1/auth/login")
      .send(loginBody(h.passwords.agentA));
    const cookies = [first, second, target].map(parseSetCookies);
    expect(
      (await transfer(cookies[0]!.sp_access!.value, h.seed.a.agentId, h.passwords.ownerA.password))
        .status,
    ).toBe(200);

    for (const session of [cookies[0]!, cookies[1]!]) {
      fail(
        await request(h.app).get("/api/v1/users").set(as(session.sp_access!.value)),
        401,
        "UNAUTHORIZED",
      );
      fail(
        await request(h.app)
          .post("/api/v1/auth/refresh")
          .set("Cookie", `sp_refresh=${session.sp_refresh!.value}`),
        401,
        "UNAUTHORIZED",
      );
    }
    // El nuevo titular sigue con su sesion (ahora con permisos de titular).
    expect(
      (await request(h.app).get("/api/v1/users").set(as(cookies[2]!.sp_access!.value))).status,
    ).toBe(200);
    // El anterior vuelve a entrar con su rol nuevo (admin): ya no puede transferir.
    const again = await signIn(h.passwords.ownerA);
    fail(await transfer(again, h.seed.a.ownerId, h.passwords.ownerA.password), 403, "FORBIDDEN");
  });

  it("encola un aviso por outbox a ambas partes, solo con IDs (sin emails ni nombres)", async () => {
    const owner = await signIn(h.passwords.ownerA);
    expect((await transfer(owner, h.seed.a.agentId, h.passwords.ownerA.password)).status).toBe(200);
    const rows = await jobs();
    expect(rows).toHaveLength(2);
    const byKind = Object.fromEntries(rows.map((row) => [row.payload.kind, row]));
    expect(byKind.previous_owner.payload).toEqual({
      template: "ownership_transferred",
      kind: "previous_owner",
      userId: h.seed.a.ownerId,
    });
    expect(byKind.new_owner.payload).toEqual({
      template: "ownership_transferred",
      kind: "new_owner",
      userId: h.seed.a.agentId,
    });
    for (const row of rows) {
      expect(row).toMatchObject({ tenantId: h.seed.a.id, type: "email", status: "pending" });
      const text = JSON.stringify(row);
      for (const pii of [h.seed.a.ownerEmail, h.seed.a.agentEmail, h.passwords.ownerA.password]) {
        expect(text).not.toContain(pii);
      }
    }
  });

  it("una transferencia rechazada (contrasena incorrecta, destino invalido) no cambia roles ni sesiones ni encola", async () => {
    const owner = await signIn(h.passwords.ownerA);
    fail(await transfer(owner, h.seed.a.agentId, "contrasena-ajena-1"), 422, "VALIDATION_ERROR");
    fail(await transfer(owner, h.seed.b.ownerId, h.passwords.ownerA.password), 404, "NOT_FOUND");
    fail(await transfer(owner, h.seed.a.ownerId, h.passwords.ownerA.password), 409, "CONFLICT");
    expect((await owners(h.seed.a.id))[0].id).toBe(h.seed.a.ownerId);
    expect(await jobs()).toHaveLength(0);
    expect((await request(h.app).get("/api/v1/users").set(as(owner))).status).toBe(200);
  });
});

describe("limites de invitaciones por tenant y por usuario (M7)", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness({
      config: { invitePerUserPerHour: 2, invitePerTenantPerHour: 3, maxPendingInvitations: 50 },
    });
  });
  afterEach(async () => {
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });
  const { signIn, as } = helpers(() => h);
  const invite = (access: string, n: number) =>
    request(h.app)
      .post("/api/v1/users")
      .set(as(access))
      .send({ email: `nuevo${n}@example.com`, name: `Nuevo ${n}`, role: "agent" });

  it("por usuario: el tercer intento en una hora da 429 con Retry-After", async () => {
    const owner = await signIn(h.passwords.ownerA);
    expect((await invite(owner, 1)).status).toBe(201);
    expect((await invite(owner, 2)).status).toBe(201);
    const blocked = await invite(owner, 3);
    fail(blocked, 429, "RATE_LIMITED");
    expect(Number(blocked.headers["retry-after"])).toBeGreaterThan(0);
  });

  it("por tenant: dos usuarios que invitan comparten el cupo de la inmobiliaria; la otra inmobiliaria no", async () => {
    await h.migrator.query(`UPDATE "User" SET "role" = 'admin' WHERE "id" = $1`, [
      h.seed.a.agentId,
    ]);
    const owner = await signIn(h.passwords.ownerA);
    const admin = await signIn(h.passwords.agentA);
    expect((await invite(owner, 1)).status).toBe(201);
    expect((await invite(owner, 2)).status).toBe(201);
    expect((await invite(admin, 3)).status).toBe(201); // 3.a del tenant, 1.a de este usuario
    fail(await invite(admin, 4), 429, "RATE_LIMITED"); // cupo del tenant agotado (usuario: 1 de 2)
    // Tenant B: su cupo es aparte.
    const ownerB = await signIn(h.passwords.ownerB);
    expect((await invite(ownerB, 5)).status).toBe(201);
  });

  it("el cupo se renueva pasada la hora", async () => {
    const owner = await signIn(h.passwords.ownerA);
    await invite(owner, 1);
    await invite(owner, 2);
    fail(await invite(owner, 3), 429, "RATE_LIMITED");
    // D21.2 · ventana deslizante: una hora despues la ventana anterior (con el rechazado, 3) todavia pesa y
    // el cupo no esta renovado; con el reloj dos horas adelante ya no queda peso y vuelve a entrar.
    h.clock.advance(HOUR_MS + 1_000);
    fail(await invite(await signIn(h.passwords.ownerA), 3), 429, "RATE_LIMITED");
    h.clock.advance(HOUR_MS + 1_000);
    // El access token vencio (15 min): se vuelve a entrar.
    const again = await signIn(h.passwords.ownerA);
    expect((await invite(again, 3)).status).toBe(201);
  });

  it("un intento rechazado por limite no crea invitacion ni encola email", async () => {
    const owner = await signIn(h.passwords.ownerA);
    await invite(owner, 1);
    await invite(owner, 2);
    fail(await invite(owner, 3), 429, "RATE_LIMITED");
    const rows = (
      await h.migrator.query(
        `SELECT 1 FROM "Invitation" WHERE "tenantId" = $1 AND "emailNorm" LIKE 'nuevo%'`,
        [h.seed.a.id],
      )
    ).rows;
    expect(rows).toHaveLength(2);
  });
});

describe("tope de invitaciones pendientes por tenant (M7)", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness({ config: { maxPendingInvitations: 3 } });
  });
  afterEach(async () => {
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });
  const { signIn, as, q } = helpers(() => h);
  const invite = (access: string, email: string) =>
    request(h.app)
      .post("/api/v1/users")
      .set(as(access))
      .send({ email, name: "Invitado", role: "agent" });

  it("la siembra ya deja una pendiente: con tope 3 caben 2 mas y la siguiente da 409", async () => {
    // La siembra deja 1 invitacion pendiente por tenant.
    const owner = await signIn(h.passwords.ownerA);
    expect((await invite(owner, "uno@example.com")).status).toBe(201);
    expect((await invite(owner, "dos@example.com")).status).toBe(201);
    fail(await invite(owner, "tres@example.com"), 409, "CONFLICT");
    // B tiene su propio tope.
    const ownerB = await signIn(h.passwords.ownerB);
    expect((await invite(ownerB, "uno-b@example.com")).status).toBe(201);
  });

  it("reinvitar al mismo email reemplaza a la anterior y no cuenta doble", async () => {
    const owner = await signIn(h.passwords.ownerA);
    await invite(owner, "uno@example.com");
    await invite(owner, "dos@example.com");
    expect((await invite(owner, "dos@example.com")).status).toBe(201);
  });

  it("las vencidas y las aceptadas liberan cupo", async () => {
    const owner = await signIn(h.passwords.ownerA);
    await invite(owner, "uno@example.com");
    await invite(owner, "dos@example.com");
    fail(await invite(owner, "tres@example.com"), 409, "CONFLICT");
    // Una se acepta...
    await q(`UPDATE "Invitation" SET "acceptedAt" = now() WHERE "emailNorm" = 'uno@example.com'`);
    expect((await invite(owner, "tres@example.com")).status).toBe(201);
    fail(await invite(owner, "cuatro@example.com"), 409, "CONFLICT");
    // ...y las demas vencen con el tiempo (7 dias).
    h.clock.advance(8 * DAY_MS);
    const again = await signIn(h.passwords.ownerA);
    expect((await invite(again, "cuatro@example.com")).status).toBe(201);
  });
});
