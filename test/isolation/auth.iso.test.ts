import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  cookieHeader,
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
} from "../../test-utils/auth-harness.js";
import { expectSqlState, inContext } from "../../test-utils/db-context.js";
import { unmountedRoutes, unregisteredRoutes } from "../../test-utils/express-routes.js";

/**
 * Aislamiento de los modulos auth y user (SEC-01, SEC-05, SEC-14, SEC-15). Bloqueante.
 */
describe("aislamiento de auth y user", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness();
  });
  afterAll(async () => {
    await h?.close();
  });

  const signIn = async (credential = h.passwords.ownerA) => {
    const res = await request(h.app).post("/api/v1/auth/login").send(loginBody(credential));
    expect(res.status).toBe(200);
    const cookies = parseSetCookies(res);
    return { access: cookies.sp_access!.value, refresh: cookies.sp_refresh!.value };
  };
  const signInRoot = async () => {
    const first = await request(h.app).post("/api/v1/auth/login").send(loginBody(h.passwords.root));
    const res = await request(h.app)
      .post("/api/v1/auth/login/2fa")
      .set("Cookie", cookieHeader({ challenge: parseSetCookies(first).sp_2fa!.value }))
      .send({ code: h.totp() });
    expect(res.status).toBe(200);
    return parseSetCookies(res).sp_access!.value;
  };

  describe("registro de rutas", () => {
    // Si se agrega una ruta a auth o user, esta lista tiene que crecer: una ruta nueva sin caso falla.
    const EXPECTED = [
      // D28: inicio de sesion con Google (su suite propia es `auth-google.iso.test.ts`).
      "get /api/v1/auth/providers|auth",
      "get /api/v1/auth/google/start|auth",
      "get /api/v1/auth/google/callback|auth",
      "post /api/v1/auth/google/exchange|auth",
      "post /api/v1/auth/invitations/accept|auth",
      "post /api/v1/auth/login|auth",
      "post /api/v1/auth/login/2fa|auth",
      "post /api/v1/auth/logout|auth",
      "post /api/v1/auth/password/forgot|auth",
      "post /api/v1/auth/password/reset|auth",
      "post /api/v1/auth/refresh|auth",
      "get /api/v1/users|panel",
      "get /api/v1/users/invitations|panel",
      "get /api/v1/users/lookup|panel",
      "post /api/v1/users|panel",
      "post /api/v1/users/invitations/:id/resend|panel",
      "put /api/v1/users/:id|panel",
      "post /api/v1/users/:id/deactivate|panel",
      "post /api/v1/tenant/transfer-ownership|panel",
    ];

    it("las rutas de auth y usuarios aparecen en listRoutes() y no hay ninguna fuera del registro", () => {
      const listed = h.registry
        .list()
        // El backoffice (`/admin/**`) tiene su propio registro de casos (`cases/admin-cases.ts`).
        .filter(
          (r) =>
            !r.path.startsWith("/api/v1/admin/") &&
            (r.path.startsWith("/api/v1/auth") || /\/(users|tenant)/.test(r.path)),
        )
        .map((r) => `${r.method} ${r.path}|${r.surface}`)
        .sort();
      expect(listed).toEqual([...EXPECTED].sort());
      expect(unregisteredRoutes(h.app, h.registry)).toEqual([]);
      expect(unmountedRoutes(h.app, h.registry)).toEqual([]);
    });

    it("todo :id del panel declara su recurso (la suite SEC-01 los recorre) y toda ruta de auth lleva rate limit", () => {
      for (const route of h.registry.list()) {
        if (route.surface === "panel") {
          const params = [...route.path.matchAll(/:([A-Za-z_]+)/g)].map((m) => m[1]);
          expect(route.resources.map((r) => r.param).sort(), route.path).toEqual(params.sort());
        }
        if (route.surface === "auth") expect(route.rateLimited, route.path).toBe(true);
      }
    });
  });

  describe("SEC-01 · recurso de otro tenant -> 404 (usuarios)", () => {
    it("el owner de A pide, edita y desactiva usuarios de B: 404, sin datos de B y B intacto", async () => {
      await h.reset();
      const owner = await signIn();
      const auth = { Authorization: `Bearer ${owner.access}` };
      const before = (
        await h.migrator.query(`SELECT * FROM "User" WHERE "tenantId" = $1 ORDER BY "id"`, [
          h.seed.b.id,
        ])
      ).rows;
      const target = h.seed.b.agentId;
      const responses = [
        await request(h.app).put(`/api/v1/users/${target}`).set(auth).send({ role: "admin" }),
        await request(h.app).put(`/api/v1/users/${target}`).set(auth).send({ name: "X" }),
        await request(h.app).post(`/api/v1/users/${target}/deactivate`).set(auth),
        await request(h.app)
          .post("/api/v1/tenant/transfer-ownership")
          .set(auth)
          .send({ userId: target, password: h.passwords.ownerA.password }),
      ];
      for (const res of responses) {
        expect(res.status).toBe(404);
        expect(JSON.stringify(res.body)).not.toContain(h.seed.b.agentEmail);
      }
      const list = await request(h.app).get("/api/v1/users").set(auth);
      expect(JSON.stringify(list.body)).not.toContain(h.seed.b.ownerEmail);
      expect(
        (
          await h.migrator.query(`SELECT * FROM "User" WHERE "tenantId" = $1 ORDER BY "id"`, [
            h.seed.b.id,
          ])
        ).rows,
      ).toEqual(before);
    });
  });

  describe("SEC-01 · reenviar invitacion (D29)", () => {
    it("reenviar la invitacion de B desde A (y al reves): 404, sin rotar el enlace ni encolar nada", async () => {
      await h.reset();
      const ownerA = { Authorization: `Bearer ${(await signIn()).access}` };
      const ownerB = { Authorization: `Bearer ${(await signIn(h.passwords.ownerB)).access}` };
      const snapshot = async () =>
        (await h.migrator.query(`SELECT * FROM "Invitation" ORDER BY "id"`)).rows;
      const outbox = async () => (await h.migrator.query(`SELECT 1 FROM "OutboxJob"`)).rowCount;
      const before = await snapshot();
      const jobsBefore = await outbox();

      const aToB = await request(h.app)
        .post(`/api/v1/users/invitations/${h.seed.b.invitationId}/resend`)
        .set(ownerA);
      const bToA = await request(h.app)
        .post(`/api/v1/users/invitations/${h.seed.a.invitationId}/resend`)
        .set(ownerB);
      for (const res of [aToB, bToA]) {
        expect(res.status).toBe(404);
        expect(JSON.stringify(res.body)).not.toMatch(/invitado-[ab]@example\.com/);
      }
      expect(await snapshot()).toEqual(before);
      expect(await outbox()).toBe(jobsBefore);
      expect(
        (
          await h.migrator.query(
            `SELECT 1 FROM "AuditLog" WHERE "action" = 'user.invitation_resent'`,
          )
        ).rowCount,
      ).toBe(0);
    });

    it("reenviar una invitacion de A solo cambia filas de A: la de B conserva su enlace", async () => {
      await h.reset();
      const ownerA = { Authorization: `Bearer ${(await signIn()).access}` };
      const bBefore = (
        await h.migrator.query(`SELECT * FROM "Invitation" WHERE "tenantId" = $1`, [h.seed.b.id])
      ).rows;
      const own = await request(h.app)
        .post(`/api/v1/users/invitations/${h.seed.a.invitationId}/resend`)
        .set(ownerA);
      expect(own.status).toBe(200);
      expect(
        (await h.migrator.query(`SELECT * FROM "Invitation" WHERE "tenantId" = $1`, [h.seed.b.id]))
          .rows,
      ).toEqual(bBefore);
      const jobs = (
        await h.migrator.query(
          `SELECT "tenantId" FROM "OutboxJob" WHERE "payload"->>'template' = 'user_invitation'`,
        )
      ).rows;
      expect(jobs.every((job) => job.tenantId === h.seed.a.id)).toBe(true);
    });
  });

  describe("SEC-14 · los tokens de A no tocan B", () => {
    it("login con email inexistente es indistinguible de contrasena incorrecta", async () => {
      await h.reset();
      const wrong = await request(h.app)
        .post("/api/v1/auth/login")
        .send({ email: h.seed.a.ownerEmail, password: "incorrecta" });
      const unknown = await request(h.app)
        .post("/api/v1/auth/login")
        .send({ email: "nadie@example.com", password: "incorrecta" });
      expect(unknown.status).toBe(wrong.status);
      expect(unknown.body).toEqual(wrong.body);
      expect(unknown.headers["set-cookie"]).toBeUndefined();
      expect(wrong.headers["set-cookie"]).toBeUndefined();
    });

    it("refresh, invitacion y recuperacion del tenant A solo cambian filas de A", async () => {
      await h.reset();
      const snapshot = async () => ({
        users: (
          await h.migrator.query(`SELECT * FROM "User" WHERE "tenantId" = $1 ORDER BY "id"`, [
            h.seed.b.id,
          ])
        ).rows,
        tokens: (
          await h.migrator.query(
            `SELECT * FROM "RefreshToken" WHERE "tenantId" = $1 ORDER BY "id"`,
            [h.seed.b.id],
          )
        ).rows,
        invitations: (
          await h.migrator.query(`SELECT * FROM "Invitation" WHERE "tenantId" = $1 ORDER BY "id"`, [
            h.seed.b.id,
          ])
        ).rows,
        resets: (
          await h.migrator.query(
            `SELECT * FROM "PasswordResetToken" WHERE "tenantId" = $1 ORDER BY "id"`,
            [h.seed.b.id],
          )
        ).rows,
      });
      const bSession = await signIn(h.passwords.ownerB);
      const before = await snapshot();
      // Refresh (con rotacion y con reutilizacion) de A.
      const a = await signIn(h.passwords.ownerA);
      const rotated = await request(h.app)
        .post("/api/v1/auth/refresh")
        .set("Cookie", cookieHeader({ refresh: a.refresh }));
      expect(rotated.status).toBe(200);
      await request(h.app)
        .post("/api/v1/auth/refresh")
        .set("Cookie", cookieHeader({ refresh: a.refresh }));
      // Invitacion de A.
      const inserted = await h.migrator.query(
        `INSERT INTO "Invitation" ("tenantId","emailNorm","name","role","tokenHash","expiresAt")
         VALUES ($1,'inv-a@example.com','Invitado A','agent','prov', now() + interval '7 days') RETURNING "id"`,
        [h.seed.a.id],
      );
      const invitation = await h.credentials.issueInvitationToken({
        tenantId: h.seed.a.id,
        invitationId: inserted.rows[0].id,
      });
      const accepted = await request(h.app)
        .post("/api/v1/auth/invitations/accept")
        .send({ token: invitation!.token, password: `${h.passwords.ownerA.password}-nueva` });
      expect(accepted.status).toBe(201);
      // Recuperacion de contrasena de A.
      const reset = await h.credentials.issuePasswordResetToken({
        tenantId: h.seed.a.id,
        userId: h.seed.a.agentId,
      });
      const changed = await request(h.app)
        .post("/api/v1/auth/password/reset")
        .send({ token: reset!.token, password: `${h.passwords.agentA.password}-nueva` });
      expect(changed.status).toBe(200);

      expect(await snapshot()).toEqual(before);
      // La sesion de B sigue viva.
      expect(
        (await request(h.app).get("/api/v1/ping").set("Authorization", `Bearer ${bSession.access}`))
          .status,
      ).toBe(200);
    });

    it("el token de una invitacion de A no se puede usar para entrar como B ni como otro rol", async () => {
      await h.reset();
      const inserted = await h.migrator.query(
        `INSERT INTO "Invitation" ("tenantId","emailNorm","name","role","tokenHash","expiresAt")
         VALUES ($1,'inv-a@example.com','Invitado A','agent','prov', now() + interval '7 days') RETURNING "id"`,
        [h.seed.a.id],
      );
      const invitation = await h.credentials.issueInvitationToken({
        tenantId: h.seed.a.id,
        invitationId: inserted.rows[0].id,
      });
      const res = await request(h.app)
        .post("/api/v1/auth/invitations/accept")
        .send({
          token: invitation!.token,
          password: `${h.passwords.ownerA.password}-nueva`,
          tenantId: h.seed.b.id,
          role: "owner",
        });
      expect(res.status).toBe(201);
      const { rows } = await h.migrator.query(
        `SELECT "tenantId","role" FROM "User" WHERE "emailNorm" = 'inv-a@example.com'`,
      );
      expect(rows).toEqual([{ tenantId: h.seed.a.id, role: "agent" }]);
    });
  });

  describe("SEC-15 · el superadmin solo ve sus filas", () => {
    it("tras un login real con 2FA, en contexto superadmin solo hay filas propias sin tenant", async () => {
      await h.reset();
      // Hay sesiones, invitaciones y tokens de recuperacion de los dos tenants.
      await signIn(h.passwords.ownerA);
      await signIn(h.passwords.ownerB);
      await h.credentials.issuePasswordResetToken({
        tenantId: h.seed.a.id,
        userId: h.seed.a.ownerId,
      });
      await signInRoot();

      const client = await h.pg.connect("app");
      try {
        for (const ctx of [
          { role: "superadmin" as const, userId: h.seed.superadminId },
          {
            role: "superadmin" as const,
            userId: h.seed.superadminId,
            auditTenantId: h.seed.a.id,
          },
        ]) {
          await inContext(client, ctx, async (c) => {
            const users = (await c.query(`SELECT "id","tenantId" FROM "User"`)).rows;
            expect(users).toEqual([{ id: h.seed.superadminId, tenantId: null }]);
            const tokens = (await c.query(`SELECT "userId","tenantId" FROM "RefreshToken"`)).rows;
            expect(tokens.length).toBeGreaterThan(0);
            expect(
              tokens.every((t) => t.userId === h.seed.superadminId && t.tenantId === null),
            ).toBe(true);
            expect((await c.query(`SELECT 1 FROM "Invitation"`)).rows).toHaveLength(0);
            expect((await c.query(`SELECT 1 FROM "PasswordResetToken"`)).rows).toHaveLength(0);
          });
          // No escribe filas de un tenant.
          await inContext(client, ctx, async (c) => {
            const updated = await c.query(
              `UPDATE "User" SET "isActive" = false WHERE "tenantId" IS NOT NULL`,
            );
            expect(updated.rowCount).toBe(0);
            const revoked = await c.query(
              `UPDATE "RefreshToken" SET "revokedAt" = now() WHERE "tenantId" IS NOT NULL`,
            );
            expect(revoked.rowCount).toBe(0);
          });
          await inContext(client, ctx, async (c) => {
            await c.query("SAVEPOINT s");
            await expectSqlState(
              c.query(
                `INSERT INTO "RefreshToken" ("userId","tenantId","tokenHash","familyId","expiresAt")
                 VALUES ($1,$2,'robado',gen_random_uuid(), now() + interval '1 day')`,
                [h.seed.a.ownerId, h.seed.a.id],
              ),
              "42501",
            );
          });
        }
      } finally {
        await client.end();
      }
    });

    it("el access token del superadmin solo sirve en /admin (aud admin); en el panel da 403", async () => {
      await h.reset();
      const access = await signInRoot();
      const auth = { Authorization: `Bearer ${access}` };
      expect((await request(h.app).get("/api/v1/admin/ping").set(auth)).status).toBe(200);
      for (const path of ["/api/v1/users", "/api/v1/ping"]) {
        expect((await request(h.app).get(path).set(auth)).status, path).toBe(403);
      }
      expect(
        (
          await request(h.app)
            .post("/api/v1/tenant/transfer-ownership")
            .set(auth)
            .send({ userId: h.seed.a.agentId, password: "x" })
        ).status,
      ).toBe(403);
    });
  });

  describe("SEC-05 · usuario desactivado", () => {
    it("no refresca ni vuelve a entrar", async () => {
      await h.reset();
      const session = await signIn(h.passwords.agentA);
      await h.migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        h.seed.a.agentId,
      ]);
      const refresh = await request(h.app)
        .post("/api/v1/auth/refresh")
        .set("Cookie", cookieHeader({ refresh: session.refresh }));
      expect(refresh.status).toBe(401);
      const login = await request(h.app)
        .post("/api/v1/auth/login")
        .send(loginBody(h.passwords.agentA));
      expect(login.status).toBe(401);
    });
  });
});
