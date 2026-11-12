import { ApiErrorResponseSchema, UserDtoSchema, apiSuccessSchema } from "@smartprop/shared";
import request from "supertest";
import { z } from "zod";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { InvitationDtoSchema } from "../../src/modules/user/user.schemas.js";
import {
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
  type Credentials,
} from "../../test-utils/auth-harness.js";

const UsersEnvelope = apiSuccessSchema(z.array(UserDtoSchema));
const UserEnvelope = apiSuccessSchema(UserDtoSchema);
const InvitationsEnvelope = apiSuccessSchema(z.array(InvitationDtoSchema));

describe("modulo user: GET/POST /users, PUT /users/:id, deactivate y transfer-ownership (D10)", () => {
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

  const signIn = async (credential: Credentials) => {
    const res = await request(h.app).post("/api/v1/auth/login").send(loginBody(credential));
    expect(res.status).toBe(200);
    const cookies = parseSetCookies(res);
    return { access: cookies.sp_access!.value, refresh: cookies.sp_refresh!.value };
  };
  const as = (access: string) => ({ Authorization: `Bearer ${access}` });
  const fail = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code });
  };
  const q = async (sql: string, params: unknown[] = []) =>
    (await h.migrator.query(sql, params)).rows;
  const roleOf = async (id: string) =>
    (await q(`SELECT "role" FROM "User" WHERE "id" = $1`, [id]))[0].role as string;
  const activeOf = async (id: string) =>
    (await q(`SELECT "isActive" FROM "User" WHERE "id" = $1`, [id]))[0].isActive as boolean;

  describe("GET /users", () => {
    it("lista solo los usuarios del tenant, como UserDto, sin hash ni secreto", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const res = await request(h.app).get("/api/v1/users").set(as(owner.access));
      expect(res.status).toBe(200);
      const users = UsersEnvelope.parse(res.body).data!;
      expect(users.map((user) => user.id).sort()).toEqual(
        [h.seed.a.ownerId, h.seed.a.agentId].sort(),
      );
      expect(users.every((user) => user.tenantId === h.seed.a.id)).toBe(true);
      const text = JSON.stringify(res.body);
      expect(text).not.toMatch(/passwordHash|totp|hash-de-prueba/);
      expect(text).not.toContain(h.seed.b.ownerEmail);
      expect(res.headers["cache-control"]).toBe("private, no-store");
    });

    it("401 sin token, 403 al agente, 403 SUBSCRIPTION_BLOCKED con el tenant bloqueado", async () => {
      fail(await request(h.app).get("/api/v1/users"), 401, "UNAUTHORIZED");
      const agent = await signIn(h.passwords.agentA);
      fail(await request(h.app).get("/api/v1/users").set(as(agent.access)), 403, "FORBIDDEN");
      const owner = await signIn(h.passwords.ownerA);
      await h.migrator.query("BEGIN");
      await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await h.migrator.query(`UPDATE "Tenant" SET "status" = 'blocked' WHERE "id" = $1`, [
        h.seed.a.id,
      ]);
      await h.migrator.query("COMMIT");
      fail(
        await request(h.app).get("/api/v1/users").set(as(owner.access)),
        403,
        "SUBSCRIPTION_BLOCKED",
      );
    });

    it("cada tenant ve lo suyo", async () => {
      const b = await signIn(h.passwords.ownerB);
      const res = await request(h.app).get("/api/v1/users").set(as(b.access));
      const ids = UsersEnvelope.parse(res.body).data!.map((user) => user.id);
      expect(ids.sort()).toEqual([h.seed.b.ownerId, h.seed.b.agentId].sort());
    });
  });

  describe("POST /users (invitar)", () => {
    const body = { email: "Nuevo@Example.com", name: "Nuevo Usuario", role: "agent" };

    it("201: crea la invitacion, encola el email con solo el id y audita sin datos personales", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const res = await request(h.app).post("/api/v1/users").set(as(owner.access)).send(body);
      expect(res.status).toBe(201);
      const dto = apiSuccessSchema(InvitationDtoSchema).parse(res.body).data!;
      expect(dto).toMatchObject({
        email: "nuevo@example.com",
        name: "Nuevo Usuario",
        role: "agent",
      });
      expect(new Date(dto.expiresAt).getTime()).toBe(h.clock.now().getTime() + 7 * 86_400_000);
      expect(JSON.stringify(res.body)).not.toMatch(/token/i);

      const [invitation] = await q(`SELECT * FROM "Invitation" WHERE "id" = $1`, [dto.id]);
      expect(invitation).toMatchObject({
        tenantId: h.seed.a.id,
        emailNorm: "nuevo@example.com",
        role: "agent",
        acceptedAt: null,
      });
      expect(invitation.tokenHash).toMatch(/^[0-9a-f]{64}$/); // provisional: nadie conoce el token
      const jobs = await q(
        `SELECT * FROM "OutboxJob" WHERE "payload"->>'template' = 'user_invitation'`,
      );
      expect(jobs).toHaveLength(1);
      expect(jobs[0]).toMatchObject({
        tenantId: h.seed.a.id,
        type: "email",
        payload: { template: "user_invitation", invitationId: dto.id },
      });
      expect(JSON.stringify(jobs[0])).not.toContain("nuevo@example.com");
      const audit = await q(`SELECT * FROM "AuditLog" WHERE "action" = 'user.invited'`);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ tenantId: h.seed.a.id, userId: h.seed.a.ownerId });
      expect(JSON.stringify(audit[0])).not.toMatch(/nuevo@example\.com|Nuevo Usuario/);
    });

    it("el admin tambien invita; el agente no (403) y nada se escribe", async () => {
      await h.migrator.query(`UPDATE "User" SET "role" = 'admin' WHERE "id" = $1`, [
        h.seed.a.agentId,
      ]);
      const admin = await signIn(h.passwords.agentA);
      expect(
        (await request(h.app).post("/api/v1/users").set(as(admin.access)).send(body)).status,
      ).toBe(201);
      await h.migrator.query(`UPDATE "User" SET "role" = 'agent' WHERE "id" = $1`, [
        h.seed.a.agentId,
      ]);
      // El rol de la DB manda: el mismo token ahora es de un agente.
      fail(
        await request(h.app)
          .post("/api/v1/users")
          .set(as(admin.access))
          .send({ ...body, email: "otro@example.com" }),
        403,
        "FORBIDDEN",
      );
      expect(
        await q(`SELECT 1 FROM "Invitation" WHERE "emailNorm" = 'otro@example.com'`),
      ).toHaveLength(0);
    });

    it("422: no se puede invitar a un owner ni mandar datos invalidos; nada se escribe", async () => {
      const owner = await signIn(h.passwords.ownerA);
      for (const bad of [
        { ...body, role: "owner" },
        { ...body, role: "superadmin" },
        { ...body, email: "no-es-email" },
        { ...body, name: "" },
        {},
      ]) {
        fail(
          await request(h.app).post("/api/v1/users").set(as(owner.access)).send(bad),
          422,
          "VALIDATION_ERROR",
        );
      }
      expect(
        await q(`SELECT 1 FROM "Invitation" WHERE "emailNorm" = 'nuevo@example.com'`),
      ).toHaveLength(0);
    });

    it("409 si el email ya es un usuario del tenant; una nueva invitacion deja sin efecto la anterior", async () => {
      const owner = await signIn(h.passwords.ownerA);
      fail(
        await request(h.app)
          .post("/api/v1/users")
          .set(as(owner.access))
          .send({ ...body, email: h.seed.a.agentEmail }),
        409,
        "CONFLICT",
      );
      const first = await request(h.app).post("/api/v1/users").set(as(owner.access)).send(body);
      h.clock.advance(60_000);
      const second = await request(h.app).post("/api/v1/users").set(as(owner.access)).send(body);
      const rows = await q(
        `SELECT "id","expiresAt" FROM "Invitation" WHERE "emailNorm" = 'nuevo@example.com'`,
      );
      const byId = new Map(
        rows.map((row) => [row.id as string, new Date(row.expiresAt).getTime()]),
      );
      expect(byId.get(first.body.data.id)).toBe(h.clock.now().getTime());
      expect(byId.get(second.body.data.id)).toBeGreaterThan(h.clock.now().getTime());
    });

    it("el tenant de la invitacion es el de la sesion, aunque el cuerpo diga otro", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const res = await request(h.app)
        .post("/api/v1/users")
        .set(as(owner.access))
        .set("X-Tenant-Id", h.seed.b.id)
        .send({ ...body, tenantId: h.seed.b.id });
      expect(res.status).toBe(201);
      const [row] = await q(`SELECT "tenantId" FROM "Invitation" WHERE "id" = $1`, [
        res.body.data.id,
      ]);
      expect(row.tenantId).toBe(h.seed.a.id);
    });
  });

  describe("GET /users/invitations · invitaciones pendientes (D21.4)", () => {
    const list = (access: string) =>
      request(h.app).get("/api/v1/users/invitations").set(as(access));

    it("lista solo las PENDIENTES del tenant, con status pending y sin token ni hash", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const created = await request(h.app)
        .post("/api/v1/users")
        .set(as(owner.access))
        .send({ email: "nuevo@example.com", name: "Nuevo Usuario", role: "admin" });
      expect(created.status).toBe(201);
      expect(InvitationDtoSchema.parse(created.body.data).status).toBe("pending");
      // Una aceptada, una vencida y una reemplazada por la reinvitacion no son pendientes.
      await q(
        `INSERT INTO "Invitation" ("tenantId","emailNorm","name","role","tokenHash","expiresAt","acceptedAt")
         VALUES ($1,'aceptada@example.com','Aceptada','agent','h-aceptada', $2, $3),
                ($1,'vencida@example.com','Vencida','agent','h-vencida', $3, NULL)`,
        [
          h.seed.a.id,
          new Date(h.clock.now().getTime() + 86_400_000),
          new Date(h.clock.now().getTime() - 1000),
        ],
      );
      h.clock.advance(60_000);
      await request(h.app)
        .post("/api/v1/users")
        .set(as((await signIn(h.passwords.ownerA)).access))
        .send({ email: "nuevo@example.com", name: "Nuevo Usuario", role: "admin" });

      const res = await list(owner.access);
      expect(res.status).toBe(200);
      const invitations = InvitationsEnvelope.parse(res.body).data!;
      // La sembrada de A y UNA de nuevo@ (la reinvitacion reemplazo a la primera).
      expect(invitations.map((inv) => inv.email).sort()).toEqual([
        "invitado-a@example.com",
        "nuevo@example.com",
      ]);
      expect(invitations.every((inv) => inv.status === "pending")).toBe(true);
      expect(invitations.find((inv) => inv.email === "nuevo@example.com")).toMatchObject({
        name: "Nuevo Usuario",
        role: "admin",
      });
      const text = JSON.stringify(res.body);
      expect(text).not.toMatch(/token/i);
      expect(text).not.toContain(h.seed.a.invitationHash);
      expect(text).not.toMatch(/h-aceptada|h-vencida|[0-9a-f]{64}/);
      expect(res.headers["cache-control"]).toBe("private, no-store");
    });

    it("una invitacion que vence deja de listarse (el reloj manda)", async () => {
      const owner = await signIn(h.passwords.ownerA);
      expect(InvitationsEnvelope.parse((await list(owner.access)).body).data).toHaveLength(1);
      h.clock.advance(30 * 86_400_000);
      const again = await signIn(h.passwords.ownerA);
      expect(InvitationsEnvelope.parse((await list(again.access)).body).data).toHaveLength(0);
    });

    it("aislamiento: cada tenant ve las suyas, nunca las del otro (ni su token ni su email)", async () => {
      const a = await signIn(h.passwords.ownerA);
      const b = await signIn(h.passwords.ownerB);
      const textA = JSON.stringify((await list(a.access)).body);
      const textB = JSON.stringify((await list(b.access)).body);
      expect(textA).toContain("invitado-a@example.com");
      expect(textA).not.toContain("invitado-b@example.com");
      expect(textA).not.toContain(h.seed.b.invitationHash);
      expect(textB).toContain("invitado-b@example.com");
      expect(textB).not.toContain("invitado-a@example.com");
      // El id de una invitacion de B no abre nada en A: no hay ruta por id (404 de ruta inexistente).
      const probe = await request(h.app)
        .get(`/api/v1/users/invitations/${h.seed.b.invitationId}`)
        .set(as(a.access));
      expect(probe.status).toBe(404);
      expect(JSON.stringify(probe.body)).not.toContain("invitado-b");
    });

    it("401 sin token, 403 al agente; la invitacion que el aceptar rechazo por 409 sigue pendiente", async () => {
      fail(await request(h.app).get("/api/v1/users/invitations"), 401, "UNAUTHORIZED");
      const agent = await signIn(h.passwords.agentA);
      fail(await list(agent.access), 403, "FORBIDDEN");

      const owner = await signIn(h.passwords.ownerA);
      const email = h.seed.b.ownerEmail; // ya tiene cuenta en otra inmobiliaria: el POST /users responde 201
      const created = await request(h.app)
        .post("/api/v1/users")
        .set(as(owner.access))
        .send({ email, name: "Ya Existe", role: "agent" });
      expect(created.status).toBe(201);
      const issued = await h.credentials.issueInvitationToken({
        tenantId: h.seed.a.id,
        invitationId: created.body.data.id,
      });
      const accept = await request(h.app)
        .post("/api/v1/auth/invitations/accept")
        .send({ token: issued!.token, password: ["Nueva", "clave", "segura", "2026"].join("-") });
      fail(accept, 409, "CONFLICT");
      const pending = InvitationsEnvelope.parse((await list(owner.access)).body).data!;
      expect(pending.map((inv) => inv.email)).toContain(email);
    });
  });

  describe("PUT /users/:id", () => {
    it("cambia rol y nombre; el rol nuevo rige de inmediato; audita el cambio de rol", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const agent = await signIn(h.passwords.agentA);
      const res = await request(h.app)
        .put(`/api/v1/users/${h.seed.a.agentId}`)
        .set(as(owner.access))
        .send({ role: "admin", name: "  Nombre Nuevo " });
      expect(res.status).toBe(200);
      expect(UserEnvelope.parse(res.body).data).toMatchObject({
        id: h.seed.a.agentId,
        role: "admin",
        name: "Nombre Nuevo",
      });
      expect(await roleOf(h.seed.a.agentId)).toBe("admin");
      // El token del agente (emitido cuando era agente) ya actua como admin: lista usuarios.
      expect((await request(h.app).get("/api/v1/users").set(as(agent.access))).status).toBe(200);
      const audit = await q(`SELECT * FROM "AuditLog" WHERE "action" = 'user.role_changed'`);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        entityId: h.seed.a.agentId,
        before: { role: "agent" },
        after: { role: "admin" },
      });
    });

    it("solo nombre: no audita rol", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const res = await request(h.app)
        .put(`/api/v1/users/${h.seed.a.agentId}`)
        .set(as(owner.access))
        .send({ name: "Solo Nombre" });
      expect(res.status).toBe(200);
      expect(await q(`SELECT 1 FROM "AuditLog" WHERE "action" = 'user.role_changed'`)).toHaveLength(
        0,
      );
    });

    it("404 para un usuario de otro tenant, inexistente o con id mal formado, y B no cambia", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const before = await q(`SELECT * FROM "User" WHERE "tenantId" = $1 ORDER BY "id"`, [
        h.seed.b.id,
      ]);
      const cross = await request(h.app)
        .put(`/api/v1/users/${h.seed.b.agentId}`)
        .set(as(owner.access))
        .send({ role: "admin", name: "Hackeado" });
      fail(cross, 404, "NOT_FOUND");
      expect(JSON.stringify(cross.body)).not.toContain(h.seed.b.agentEmail);
      const missing = await request(h.app)
        .put("/api/v1/users/99999999-9999-4999-8999-999999999999")
        .set(as(owner.access))
        .send({ role: "admin" });
      const malformed = await request(h.app)
        .put("/api/v1/users/no-es-uuid")
        .set(as(owner.access))
        .send({ role: "admin" });
      expect(cross.body).toEqual(missing.body);
      expect(cross.body).toEqual(malformed.body);
      expect(
        await q(`SELECT * FROM "User" WHERE "tenantId" = $1 ORDER BY "id"`, [h.seed.b.id]),
      ).toEqual(before);
    });

    it("403 al agente; 422 sin campos o con el rol owner; 409 sobre el titular", async () => {
      const agent = await signIn(h.passwords.agentA);
      const owner = await signIn(h.passwords.ownerA);
      fail(
        await request(h.app)
          .put(`/api/v1/users/${h.seed.a.agentId}`)
          .set(as(agent.access))
          .send({ role: "admin" }),
        403,
        "FORBIDDEN",
      );
      expect(await roleOf(h.seed.a.agentId)).toBe("agent");
      for (const bad of [{}, { role: "owner" }, { role: "superadmin" }, { name: "" }]) {
        fail(
          await request(h.app)
            .put(`/api/v1/users/${h.seed.a.agentId}`)
            .set(as(owner.access))
            .send(bad),
          422,
          "VALIDATION_ERROR",
        );
      }
      fail(
        await request(h.app)
          .put(`/api/v1/users/${h.seed.a.ownerId}`)
          .set(as(owner.access))
          .send({ role: "agent" }),
        409,
        "CONFLICT",
      );
      expect(await roleOf(h.seed.a.ownerId)).toBe("owner");
    });
  });

  describe("POST /users/:id/deactivate (SEC-05)", () => {
    it("desactiva y revoca TODAS sus sesiones: ni refresh, ni access token, ni login", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const phone = await signIn(h.passwords.agentA);
      const laptop = await signIn(h.passwords.agentA);
      const res = await request(h.app)
        .post(`/api/v1/users/${h.seed.a.agentId}/deactivate`)
        .set(as(owner.access));
      expect(res.status).toBe(200);
      expect(UserEnvelope.parse(res.body).data).toMatchObject({
        id: h.seed.a.agentId,
        isActive: false,
      });
      expect(await activeOf(h.seed.a.agentId)).toBe(false);
      for (const session of [phone, laptop]) {
        fail(await request(h.app).get("/api/v1/ping").set(as(session.access)), 401, "UNAUTHORIZED");
        fail(
          await request(h.app)
            .post("/api/v1/auth/refresh")
            .set("Cookie", `sp_refresh=${session.refresh}`),
          401,
          "UNAUTHORIZED",
        );
      }
      fail(
        await request(h.app).post("/api/v1/auth/login").send(loginBody(h.passwords.agentA)),
        401,
        "UNAUTHORIZED",
      );
      const tokens = await q(`SELECT "revokedAt" FROM "RefreshToken" WHERE "userId" = $1`, [
        h.seed.a.agentId,
      ]);
      expect(tokens).toHaveLength(2);
      expect(tokens.every((row) => row.revokedAt !== null)).toBe(true);
      // Las sesiones del owner siguen.
      expect((await request(h.app).get("/api/v1/ping").set(as(owner.access))).status).toBe(200);
      expect(await q(`SELECT 1 FROM "AuditLog" WHERE "action" = 'user.deactivated'`)).toHaveLength(
        1,
      );
    });

    it("es idempotente", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const url = `/api/v1/users/${h.seed.a.agentId}/deactivate`;
      expect((await request(h.app).post(url).set(as(owner.access))).status).toBe(200);
      expect((await request(h.app).post(url).set(as(owner.access))).status).toBe(200);
      expect(await q(`SELECT 1 FROM "AuditLog" WHERE "action" = 'user.deactivated'`)).toHaveLength(
        1,
      );
    });

    it("404 sobre un usuario de B y B queda activo con sus sesiones", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const b = await signIn(h.passwords.ownerB);
      fail(
        await request(h.app)
          .post(`/api/v1/users/${h.seed.b.ownerId}/deactivate`)
          .set(as(owner.access)),
        404,
        "NOT_FOUND",
      );
      expect(await activeOf(h.seed.b.ownerId)).toBe(true);
      expect((await request(h.app).get("/api/v1/ping").set(as(b.access))).status).toBe(200);
    });

    it("403 al agente; 409 al titular y a uno mismo; el admin puede desactivar a un agente", async () => {
      const agent = await signIn(h.passwords.agentA);
      fail(
        await request(h.app)
          .post(`/api/v1/users/${h.seed.a.ownerId}/deactivate`)
          .set(as(agent.access)),
        403,
        "FORBIDDEN",
      );
      const owner = await signIn(h.passwords.ownerA);
      fail(
        await request(h.app)
          .post(`/api/v1/users/${h.seed.a.ownerId}/deactivate`)
          .set(as(owner.access)),
        409,
        "CONFLICT",
      );
      await h.migrator.query(`UPDATE "User" SET "role" = 'admin' WHERE "id" = $1`, [
        h.seed.a.agentId,
      ]);
      fail(
        await request(h.app)
          .post(`/api/v1/users/${h.seed.a.agentId}/deactivate`)
          .set(as(agent.access)),
        409,
        "CONFLICT",
      ); // admin sobre si mismo
      // Un admin (agent -> admin) desactiva a otro usuario del tenant.
      const extra = await q(
        `INSERT INTO "User" ("tenantId","role","email","emailNorm","name","passwordHash")
         VALUES ($1,'agent','extra@example.com','extra@example.com','Extra','x') RETURNING "id"`,
        [h.seed.a.id],
      );
      expect(
        (await request(h.app).post(`/api/v1/users/${extra[0].id}/deactivate`).set(as(agent.access)))
          .status,
      ).toBe(200);
      expect(await activeOf(h.seed.a.ownerId)).toBe(true);
    });
  });

  describe("POST /tenant/transfer-ownership", () => {
    const transfer = (access: string, body: object) =>
      request(h.app).post("/api/v1/tenant/transfer-ownership").set(as(access)).send(body);

    it("el titular transfiere: se intercambian los roles, queda un solo titular y se audita", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const res = await transfer(owner.access, {
        userId: h.seed.a.agentId,
        password: h.passwords.ownerA.password,
      });
      expect(res.status).toBe(200);
      const data = z
        .object({ owner: UserDtoSchema, previousOwner: UserDtoSchema })
        .parse(res.body.data);
      expect(data.owner).toMatchObject({ id: h.seed.a.agentId, role: "owner" });
      expect(data.previousOwner).toMatchObject({ id: h.seed.a.ownerId, role: "admin" });
      expect(await roleOf(h.seed.a.agentId)).toBe("owner");
      expect(await roleOf(h.seed.a.ownerId)).toBe("admin");
      expect(
        await q(`SELECT 1 FROM "User" WHERE "tenantId" = $1 AND "role" = 'owner'`, [h.seed.a.id]),
      ).toHaveLength(1);
      const audit = await q(
        `SELECT * FROM "AuditLog" WHERE "action" = 'tenant.ownership_transferred'`,
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ tenantId: h.seed.a.id, entityId: h.seed.a.agentId });
      expect(JSON.stringify(audit[0])).not.toContain(h.passwords.ownerA.password);
      // El antiguo titular pierde TODAS sus sesiones (M3/B11): su access token ya no sirve.
      fail(
        await transfer(owner.access, {
          userId: h.seed.a.ownerId,
          password: h.passwords.ownerA.password,
        }),
        401,
        "UNAUTHORIZED",
      );
      expect(
        await q(`SELECT 1 FROM "RefreshToken" WHERE "userId" = $1 AND "revokedAt" IS NULL`, [
          h.seed.a.ownerId,
        ]),
      ).toHaveLength(0);
      // B no cambio.
      expect(await roleOf(h.seed.b.ownerId)).toBe("owner");
    });

    it("solo el titular: el admin y el agente reciben 403", async () => {
      await h.migrator.query(`UPDATE "User" SET "role" = 'admin' WHERE "id" = $1`, [
        h.seed.a.agentId,
      ]);
      const admin = await signIn(h.passwords.agentA);
      fail(
        await transfer(admin.access, {
          userId: h.seed.a.ownerId,
          password: h.passwords.agentA.password,
        }),
        403,
        "FORBIDDEN",
      );
      expect(await roleOf(h.seed.a.ownerId)).toBe("owner");
    });

    it("contrasena incorrecta o ausente: 422 y no cambia nada; intentos limitados a 5", async () => {
      const owner = await signIn(h.passwords.ownerA);
      fail(
        await transfer(owner.access, { userId: h.seed.a.agentId, password: "incorrecta" }),
        422,
        "VALIDATION_ERROR",
      );
      fail(await transfer(owner.access, { userId: h.seed.a.agentId }), 422, "VALIDATION_ERROR");
      expect(await roleOf(h.seed.a.ownerId)).toBe("owner");
      for (let i = 0; i < 4; i += 1) {
        await transfer(owner.access, { userId: h.seed.a.agentId, password: "incorrecta" });
      }
      // Sexto intento (el de contrasena ausente no llega al limitador): bloqueado aunque sea la correcta.
      fail(
        await transfer(owner.access, {
          userId: h.seed.a.agentId,
          password: h.passwords.ownerA.password,
        }),
        429,
        "RATE_LIMITED",
      );
      expect(await roleOf(h.seed.a.ownerId)).toBe("owner");
    });

    it("404 si el destino es de otro tenant o no existe; 409 si es uno mismo o esta inactivo", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const password = h.passwords.ownerA.password;
      fail(await transfer(owner.access, { userId: h.seed.b.agentId, password }), 404, "NOT_FOUND");
      fail(
        await transfer(owner.access, {
          userId: "99999999-9999-4999-8999-999999999999",
          password,
        }),
        404,
        "NOT_FOUND",
      );
      fail(await transfer(owner.access, { userId: h.seed.a.ownerId, password }), 409, "CONFLICT");
      await h.migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        h.seed.a.agentId,
      ]);
      fail(await transfer(owner.access, { userId: h.seed.a.agentId, password }), 409, "CONFLICT");
      expect(await roleOf(h.seed.a.ownerId)).toBe("owner");
      expect(await roleOf(h.seed.b.agentId)).toBe("agent");
      fail(await transfer(owner.access, { userId: "no-uuid", password }), 422, "VALIDATION_ERROR");
    });
  });

  it("todas las rutas del modulo estan en el registro con su superficie, roles y recurso", () => {
    const routes = h.registry.list();
    const find = (method: string, path: string) =>
      routes.find((route) => route.method === method && route.path === path);
    expect(find("get", "/api/v1/users")).toMatchObject({
      surface: "panel",
      roles: ["owner", "admin"],
      lists: "User",
    });
    expect(find("post", "/api/v1/users")).toMatchObject({
      roles: ["owner", "admin"],
      hasBody: true,
    });
    expect(find("put", "/api/v1/users/:id")).toMatchObject({
      roles: ["owner", "admin"],
      resources: [{ param: "id", model: "User" }],
    });
    expect(find("post", "/api/v1/users/:id/deactivate")).toMatchObject({
      roles: ["owner", "admin"],
      resources: [{ param: "id", model: "User" }],
    });
    expect(find("post", "/api/v1/tenant/transfer-ownership")).toMatchObject({
      roles: ["owner"],
      hasBody: true,
    });
    for (const [method, path] of [
      ["post", "/api/v1/auth/login"],
      ["post", "/api/v1/auth/login/2fa"],
      ["post", "/api/v1/auth/refresh"],
      ["post", "/api/v1/auth/logout"],
      ["post", "/api/v1/auth/invitations/accept"],
      ["post", "/api/v1/auth/password/forgot"],
      ["post", "/api/v1/auth/password/reset"],
    ] as const) {
      expect(find(method, path), path).toMatchObject({
        surface: "auth",
        rateLimited: true,
        roles: [],
      });
    }
  });
});
