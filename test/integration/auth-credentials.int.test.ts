import { ApiErrorResponseSchema, ForgotPasswordResponseSchema } from "@smartprop/shared";
import { FORGOT_PASSWORD_MESSAGE } from "@smartprop/shared";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { EMAIL_ALREADY_REGISTERED_MESSAGE } from "../../src/modules/auth/credentials.service.js";
import { hashToken } from "../../src/shared/crypto/index.js";
import {
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
} from "../../test-utils/auth-harness.js";

const DAY_MS = 86_400_000;
const NEW_PASSWORD = ["Nueva", "clave", "segura", "2026"].join("-");

describe("invitaciones, recuperacion y cambio de contrasena (T8, SEC-14)", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness({ config: { forgotMinDurationMs: 120 } });
  });
  afterEach(async () => {
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });

  const post = (path: string, body?: object) =>
    request(h.app)
      .post(`/api/v1/auth${path}`)
      .send(body ?? {});
  const fail = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code });
  };
  const q = async (sql: string, params: unknown[] = []) =>
    (await h.migrator.query(sql, params)).rows;
  const loginStatus = async (email: string, password: string) =>
    (await post("/login", { email, password })).status;

  /** Crea una invitacion como lo hace `POST /users` y devuelve su token en claro (como el handler del email). */
  async function invite(
    tenantId = h.seed.a.id,
    email = "nuevo@example.com",
    role: "admin" | "agent" = "agent",
    name = "Nuevo Usuario",
  ) {
    const rows = await q(
      `INSERT INTO "Invitation" ("tenantId","emailNorm","name","role","tokenHash","expiresAt")
       VALUES ($1,$2,$3,$4,'provisional-' || gen_random_uuid(), $5) RETURNING "id"`,
      [tenantId, email, name, role, new Date(h.clock.now().getTime() + 7 * DAY_MS)],
    );
    const id = rows[0].id as string;
    const issued = await h.credentials.issueInvitationToken({ tenantId, invitationId: id });
    return { id, token: issued!.token, email, name, role };
  }

  describe("POST /auth/invitations/accept", () => {
    it("crea el usuario con nombre, rol, email y tenant de la INVITACION y marca la invitacion", async () => {
      const inv = await invite(h.seed.a.id, "nuevo@example.com", "admin", "Laura Gomez");
      const res = await post("/invitations/accept", { token: inv.token, password: NEW_PASSWORD });
      expect(res.status).toBe(201);
      expect(res.body).toMatchObject({ status: "success", data: null });
      expect(res.headers["set-cookie"]).toBeUndefined(); // no abre sesion: se inicia sesion despues

      const users = await q(`SELECT * FROM "User" WHERE "emailNorm" = 'nuevo@example.com'`);
      expect(users).toHaveLength(1);
      expect(users[0]).toMatchObject({
        tenantId: h.seed.a.id,
        role: "admin",
        name: "Laura Gomez",
        email: "nuevo@example.com",
        isActive: true,
        totpSecretEnc: null,
      });
      expect(users[0].passwordHash).toMatch(/^\$2[aby]\$/);
      expect(users[0].passwordHash).not.toContain(NEW_PASSWORD);
      const [invitation] = await q(`SELECT * FROM "Invitation" WHERE "id" = $1`, [inv.id]);
      expect(invitation.acceptedAt).not.toBeNull();
      const audit = await q(`SELECT * FROM "AuditLog" WHERE "action" = 'auth.invitation_accepted'`);
      expect(audit).toHaveLength(1);
      expect(JSON.stringify(audit[0])).not.toContain("nuevo@example.com");
      // Y ya puede iniciar sesion.
      expect(await loginStatus("nuevo@example.com", NEW_PASSWORD)).toBe(200);
    });

    it("rol, tenant, email y nombre del cuerpo se ignoran: mandan los de la invitacion", async () => {
      const inv = await invite(h.seed.a.id, "nuevo@example.com", "agent", "Nombre Original");
      const res = await post("/invitations/accept", {
        token: inv.token,
        password: NEW_PASSWORD,
        role: "owner",
        tenantId: h.seed.b.id,
        email: "otro@example.com",
        name: "Otro Nombre",
      });
      expect(res.status).toBe(201);
      const [user] = await q(`SELECT * FROM "User" WHERE "emailNorm" = 'nuevo@example.com'`);
      expect(user).toMatchObject({
        role: "agent",
        tenantId: h.seed.a.id,
        name: "Nombre Original",
      });
      expect(await q(`SELECT 1 FROM "User" WHERE "emailNorm" = 'otro@example.com'`)).toHaveLength(
        0,
      );
    });

    it("SEC-14: la invitacion de A crea el usuario en A y no toca nada de B", async () => {
      const before = await q(`SELECT count(*)::int AS n FROM "User" WHERE "tenantId" = $1`, [
        h.seed.b.id,
      ]);
      const inv = await invite(h.seed.a.id);
      await post("/invitations/accept", { token: inv.token, password: NEW_PASSWORD });
      const after = await q(`SELECT count(*)::int AS n FROM "User" WHERE "tenantId" = $1`, [
        h.seed.b.id,
      ]);
      expect(after).toEqual(before);
      expect(
        await q(`SELECT 1 FROM "Invitation" WHERE "tenantId" = $1 AND "acceptedAt" IS NOT NULL`, [
          h.seed.b.id,
        ]),
      ).toHaveLength(0);
    });

    it("un solo uso: el segundo intento, un token vencido o uno desconocido dan el mismo 422", async () => {
      const used = await invite(h.seed.a.id, "uno@example.com");
      expect(
        (await post("/invitations/accept", { token: used.token, password: NEW_PASSWORD })).status,
      ).toBe(201);
      const expired = await invite(h.seed.a.id, "dos@example.com");
      await q(`UPDATE "Invitation" SET "expiresAt" = $1 WHERE "id" = $2`, [
        new Date(h.clock.now().getTime() - 1000),
        expired.id,
      ]);
      const responses = [
        await post("/invitations/accept", { token: used.token, password: NEW_PASSWORD }),
        await post("/invitations/accept", { token: expired.token, password: NEW_PASSWORD }),
        await post("/invitations/accept", { token: "no-existe", password: NEW_PASSWORD }),
      ];
      for (const res of responses) {
        fail(res, 422, "VALIDATION_ERROR");
        expect(res.body).toEqual(responses[0]!.body);
      }
      expect(await q(`SELECT 1 FROM "User" WHERE "emailNorm" = 'dos@example.com'`)).toHaveLength(0);
    });

    it("vence con el reloj: el enlace vale hasta el ultimo instante de sus 30 min (D29) y la invitacion de 7 dias no lo extiende", async () => {
      const inv = await invite();
      h.clock.advance(30 * 60 * 1000 - 1000);
      expect(
        (await post("/invitations/accept", { token: inv.token, password: NEW_PASSWORD })).status,
      ).toBe(201);
      const late = await invite(h.seed.a.id, "tarde@example.com");
      h.clock.advance(30 * 60 * 1000);
      fail(
        await post("/invitations/accept", { token: late.token, password: NEW_PASSWORD }),
        422,
        "VALIDATION_ERROR",
      );
    });

    it("contrasena corta o token ausente: 422 sin consumir la invitacion", async () => {
      const inv = await invite();
      fail(
        await post("/invitations/accept", { token: inv.token, password: "corta" }),
        422,
        "VALIDATION_ERROR",
      );
      fail(await post("/invitations/accept", { password: NEW_PASSWORD }), 422, "VALIDATION_ERROR");
      const [row] = await q(`SELECT "acceptedAt" FROM "Invitation" WHERE "id" = $1`, [inv.id]);
      expect(row.acceptedAt).toBeNull();
    });

    it("email ya registrado (en cualquier tenant): 409 y la invitacion queda sin usar", async () => {
      const inv = await invite(h.seed.a.id, h.seed.b.ownerEmail);
      fail(
        await post("/invitations/accept", { token: inv.token, password: NEW_PASSWORD }),
        409,
        "CONFLICT",
      );
      const [row] = await q(`SELECT "acceptedAt" FROM "Invitation" WHERE "id" = $1`, [inv.id]);
      expect(row.acceptedAt).toBeNull();
      // El usuario de B sigue igual.
      expect(await loginStatus(h.seed.b.ownerEmail, h.passwords.ownerB.password)).toBe(200);
    });

    it("D21.4 · el 409 es un mensaje de contrato claro y NO revela en que inmobiliaria existe la cuenta", async () => {
      // La cuenta esta en OTRO tenant (B)...
      const other = await invite(h.seed.a.id, h.seed.b.ownerEmail);
      const crossTenant = await post("/invitations/accept", {
        token: other.token,
        password: NEW_PASSWORD,
      });
      // ...o en el MISMO tenant de la invitacion (A): para el invitado es indistinguible.
      const same = await invite(h.seed.a.id, h.seed.a.ownerEmail);
      const sameTenant = await post("/invitations/accept", {
        token: same.token,
        password: NEW_PASSWORD,
      });
      for (const res of [crossTenant, sameTenant]) {
        fail(res, 409, "CONFLICT");
        expect(ApiErrorResponseSchema.parse(res.body).message).toBe(
          EMAIL_ALREADY_REGISTERED_MESSAGE,
        );
      }
      expect(crossTenant.body).toEqual(sameTenant.body);
      const text = JSON.stringify(crossTenant.body);
      for (const secret of [
        h.seed.a.id,
        h.seed.b.id,
        h.seed.a.slug,
        h.seed.b.slug,
        h.seed.b.ownerEmail,
        h.seed.a.ownerEmail,
        h.seed.b.ownerId,
      ]) {
        expect(text).not.toContain(secret);
      }
      // Las dos invitaciones NO se consumieron: siguen pendientes y vigentes.
      const rows = await q(`SELECT "acceptedAt" FROM "Invitation" WHERE "id" = ANY($1)`, [
        [other.id, same.id],
      ]);
      expect(rows).toHaveLength(2);
      expect(rows.every((row) => row.acceptedAt === null)).toBe(true);
    });

    it("dos aceptaciones simultaneas: solo una crea el usuario", async () => {
      const inv = await invite();
      const results = await Promise.all([
        post("/invitations/accept", { token: inv.token, password: NEW_PASSWORD }),
        post("/invitations/accept", { token: inv.token, password: NEW_PASSWORD }),
      ]);
      expect(results.map((res) => res.status).sort()).toEqual([201, 422]);
      expect(await q(`SELECT 1 FROM "User" WHERE "emailNorm" = 'nuevo@example.com'`)).toHaveLength(
        1,
      );
    });

    it("tenant purged: la invitacion no sirve", async () => {
      const inv = await invite();
      await h.migrator.query("BEGIN");
      await h.migrator.query(`SELECT set_config('app.role', 'superadmin', true)`);
      await h.migrator.query(`UPDATE "Tenant" SET "status" = 'purged' WHERE "id" = $1`, [
        h.seed.a.id,
      ]);
      await h.migrator.query("COMMIT");
      fail(
        await post("/invitations/accept", { token: inv.token, password: NEW_PASSWORD }),
        422,
        "VALIDATION_ERROR",
      );
    });

    it("rate limit por IP: 429 con Retry-After", async () => {
      for (let i = 0; i < 30; i += 1) {
        await post("/invitations/accept", { token: `no-existe-${i}`, password: NEW_PASSWORD });
      }
      const blocked = await post("/invitations/accept", { token: "x", password: NEW_PASSWORD });
      fail(blocked, 429, "RATE_LIMITED");
      expect(blocked.headers["retry-after"]).toBeDefined();
    });
  });

  describe("POST /auth/password/forgot (T8)", () => {
    const forgot = (email: string) => post("/password/forgot", { email });
    const jobs = () => q(`SELECT * FROM "OutboxJob" WHERE "type" = 'email' ORDER BY "createdAt"`);

    it("200 generico, encola el email por outbox con SOLO ids y no crea el token todavia", async () => {
      const res = await forgot(h.seed.a.ownerEmail);
      expect(res.status).toBe(200);
      expect(ForgotPasswordResponseSchema.parse(res.body.data)).toEqual({ accepted: true });
      expect(res.body.message).toBe(FORGOT_PASSWORD_MESSAGE);
      const rows = await jobs();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tenantId: h.seed.a.id,
        type: "email",
        status: "pending",
        payload: { template: "password_reset", userId: h.seed.a.ownerId },
      });
      // Ni el email ni ningun token en el outbox.
      expect(JSON.stringify(rows[0])).not.toContain(h.seed.a.ownerEmail);
      expect(JSON.stringify(rows[0].payload)).not.toMatch(/token|mail/i);
      // (La siembra trae un token por tenant; ninguno nuevo.)
      expect(
        await q(`SELECT 1 FROM "PasswordResetToken" WHERE "tokenHash" NOT LIKE 'reset-hash-%'`),
      ).toHaveLength(0);
    });

    it("la respuesta es identica exista o no la cuenta, sea superadmin o este inactiva", async () => {
      await h.migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        h.seed.a.agentId,
      ]);
      const responses = [
        await forgot(h.seed.a.ownerEmail),
        await forgot("fantasma@example.com"),
        await forgot(h.seed.superadminEmail),
        await forgot(h.seed.a.agentEmail),
      ];
      for (const res of responses) {
        expect(res.status).toBe(200);
        expect(res.body).toEqual(responses[0]!.body);
      }
      // Solo la cuenta activa de un tenant genero un job.
      const rows = await jobs();
      expect(rows).toHaveLength(1);
      expect(rows[0].payload.userId).toBe(h.seed.a.ownerId);
    });

    it("tiempo parejo: tarda lo mismo (al menos el minimo configurado) exista o no la cuenta", async () => {
      const timed = async (email: string) => {
        const start = performance.now();
        await forgot(email);
        return performance.now() - start;
      };
      const existing = await timed(h.seed.a.ownerEmail);
      const missing = await timed("fantasma@example.com");
      expect(existing).toBeGreaterThanOrEqual(115);
      expect(missing).toBeGreaterThanOrEqual(115);
      expect(Math.abs(existing - missing)).toBeLessThan(100);
    });

    it("pedidos repetidos en la misma ventana de 5 minutos no mandan mas emails", async () => {
      await forgot(h.seed.a.ownerEmail);
      await forgot(h.seed.a.ownerEmail);
      await forgot(h.seed.a.ownerEmail);
      expect(await jobs()).toHaveLength(1);
      h.clock.advance(5 * 60 * 1000);
      await forgot(h.seed.a.ownerEmail);
      expect(await jobs()).toHaveLength(2);
    });

    it("email invalido: 422; limite por email (5 por hora): 429 igual exista o no la cuenta", async () => {
      fail(await forgot("no-es-email"), 422, "VALIDATION_ERROR");
      for (const email of [h.seed.a.ownerEmail, "fantasma@example.com"]) {
        for (let i = 0; i < 5; i += 1) expect((await forgot(email)).status).toBe(200);
      }
      const existing = await forgot(h.seed.a.ownerEmail);
      const missing = await forgot("fantasma@example.com");
      fail(existing, 429, "RATE_LIMITED");
      expect(missing.status).toBe(429);
      expect(missing.body).toEqual(existing.body);
    });
  });

  describe("recuperar la contrasena de punta a punta", () => {
    async function resetToken(userId = h.seed.a.ownerId, tenantId = h.seed.a.id) {
      const issued = await h.credentials.issuePasswordResetToken({ tenantId, userId });
      return issued!;
    }

    it("issuePasswordResetToken: alta entropia, solo se guarda el hash, vence a los 30 min", async () => {
      const issued = await resetToken();
      expect(issued.token).toMatch(/^[A-Za-z0-9_-]{43}$/);
      const [row] = await q(
        `SELECT * FROM "PasswordResetToken" WHERE "tokenHash" NOT LIKE 'reset-hash-%'`,
      );
      expect(row.tokenHash).toBe(hashToken(issued.token));
      expect(row.tokenHash).not.toContain(issued.token);
      expect(row).toMatchObject({ tenantId: h.seed.a.id, userId: h.seed.a.ownerId, usedAt: null });
      expect(new Date(row.expiresAt).getTime()).toBe(h.clock.now().getTime() + 30 * 60 * 1000);
      expect(issued.expiresAt.getTime()).toBe(new Date(row.expiresAt).getTime());
      // Un token nuevo deja sin efecto al anterior.
      const second = await resetToken();
      expect(second.token).not.toBe(issued.token);
      fail(
        await post("/password/reset", { token: issued.token, password: NEW_PASSWORD }),
        422,
        "VALIDATION_ERROR",
      );
      expect(
        (await post("/password/reset", { token: second.token, password: NEW_PASSWORD })).status,
      ).toBe(200);
    });

    it("no emite token para un usuario inactivo o inexistente", async () => {
      await h.migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        h.seed.a.agentId,
      ]);
      expect(
        await h.credentials.issuePasswordResetToken({
          tenantId: h.seed.a.id,
          userId: h.seed.a.agentId,
        }),
      ).toBeNull();
      expect(
        await h.credentials.issuePasswordResetToken({
          tenantId: h.seed.a.id,
          userId: "99999999-9999-4999-8999-999999999999",
        }),
      ).toBeNull();
      // Un usuario de B no se puede pedir bajo el tenant A.
      expect(
        await h.credentials.issuePasswordResetToken({
          tenantId: h.seed.a.id,
          userId: h.seed.b.ownerId,
        }),
      ).toBeNull();
    });

    it("cambia la contrasena, cierra TODAS las sesiones, avisa por email y audita", async () => {
      const loginRes = await post("/login", loginBody(h.passwords.ownerA));
      const cookies = parseSetCookies(loginRes);
      const second = parseSetCookies(await post("/login", loginBody(h.passwords.ownerA)));
      const issued = await resetToken();

      const res = await post("/password/reset", { token: issued.token, password: NEW_PASSWORD });
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ status: "success", data: null });

      // La clave nueva entra; la vieja no.
      expect(await loginStatus(h.seed.a.ownerEmail, NEW_PASSWORD)).toBe(200);
      expect(await loginStatus(h.seed.a.ownerEmail, h.passwords.ownerA.password)).toBe(401);
      // Las sesiones previas murieron: refresh y access tokens vivos.
      for (const session of [cookies, second]) {
        const refresh = await request(h.app)
          .post("/api/v1/auth/refresh")
          .set("Cookie", `sp_refresh=${session.sp_refresh!.value}`);
        expect(refresh.status).toBe(401);
        const ping = await request(h.app)
          .get("/api/v1/ping")
          .set("Authorization", `Bearer ${session.sp_access!.value}`);
        expect(ping.status).toBe(401);
      }
      // Aviso por outbox con solo el id del usuario.
      const notice = await q(
        `SELECT * FROM "OutboxJob" WHERE "payload"->>'template' = 'password_changed'`,
      );
      expect(notice).toHaveLength(1);
      expect(notice[0].payload).toEqual({ template: "password_changed", userId: h.seed.a.ownerId });
      const audit = await q(`SELECT * FROM "AuditLog" WHERE "action" = 'auth.password_reset'`);
      expect(audit).toHaveLength(1);
      expect(JSON.stringify(audit[0])).not.toContain(NEW_PASSWORD);
    });

    it("un solo uso, vencido (30 min) y desconocido dan el mismo 422", async () => {
      const used = await resetToken();
      expect(
        (await post("/password/reset", { token: used.token, password: NEW_PASSWORD })).status,
      ).toBe(200);
      const expired = await resetToken(h.seed.a.agentId);
      h.clock.advance(30 * 60 * 1000);
      const responses = [
        await post("/password/reset", { token: used.token, password: "otra-clave-larga-1" }),
        await post("/password/reset", { token: expired.token, password: NEW_PASSWORD }),
        await post("/password/reset", { token: "no-existe", password: NEW_PASSWORD }),
      ];
      for (const res of responses) {
        fail(res, 422, "VALIDATION_ERROR");
        expect(res.body).toEqual(responses[0]!.body);
      }
      // La contrasena del agente no cambio.
      expect(await loginStatus(h.seed.a.agentEmail, h.passwords.agentA.password)).toBe(200);
    });

    it("vale hasta el ultimo segundo de sus 30 minutos", async () => {
      const issued = await resetToken();
      h.clock.advance(30 * 60 * 1000 - 1000);
      expect(
        (await post("/password/reset", { token: issued.token, password: NEW_PASSWORD })).status,
      ).toBe(200);
    });

    it("SEC-14: el token de A cambia solo la contrasena de su usuario; B no cambia", async () => {
      const before = await q(`SELECT "id","passwordHash" FROM "User" WHERE "tenantId" = $1`, [
        h.seed.b.id,
      ]);
      const issued = await resetToken();
      await post("/password/reset", { token: issued.token, password: NEW_PASSWORD });
      expect(
        await q(`SELECT "id","passwordHash" FROM "User" WHERE "tenantId" = $1`, [h.seed.b.id]),
      ).toEqual(before);
      expect(await loginStatus(h.seed.b.ownerEmail, h.passwords.ownerB.password)).toBe(200);
    });

    it("usuario desactivado despues de pedir el enlace: 422 y la contrasena no cambia", async () => {
      const issued = await resetToken(h.seed.a.agentId);
      await h.migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        h.seed.a.agentId,
      ]);
      fail(
        await post("/password/reset", { token: issued.token, password: NEW_PASSWORD }),
        422,
        "VALIDATION_ERROR",
      );
    });

    it("contrasena nueva corta: 422 y el token sigue vigente", async () => {
      const issued = await resetToken();
      fail(
        await post("/password/reset", { token: issued.token, password: "corta" }),
        422,
        "VALIDATION_ERROR",
      );
      expect(
        (await post("/password/reset", { token: issued.token, password: NEW_PASSWORD })).status,
      ).toBe(200);
    });

    it("dos usos simultaneos del mismo enlace: solo uno cambia la contrasena", async () => {
      const issued = await resetToken();
      const results = await Promise.all([
        post("/password/reset", { token: issued.token, password: NEW_PASSWORD }),
        post("/password/reset", { token: issued.token, password: NEW_PASSWORD }),
      ]);
      expect(results.map((res) => res.status).sort()).toEqual([200, 422]);
    });
  });

  describe("emision del token de invitacion (punto de extension del email)", () => {
    it("reemplaza el hash provisional; no emite para invitaciones usadas o vencidas ni de otro tenant", async () => {
      const inv = await invite();
      const [row] = await q(`SELECT "tokenHash" FROM "Invitation" WHERE "id" = $1`, [inv.id]);
      expect(row.tokenHash).toBe(hashToken(inv.token));
      expect(
        await h.credentials.issueInvitationToken({ tenantId: h.seed.b.id, invitationId: inv.id }),
      ).toBeNull();
      await post("/invitations/accept", { token: inv.token, password: NEW_PASSWORD });
      expect(
        await h.credentials.issueInvitationToken({ tenantId: h.seed.a.id, invitationId: inv.id }),
      ).toBeNull();
    });
  });
});
