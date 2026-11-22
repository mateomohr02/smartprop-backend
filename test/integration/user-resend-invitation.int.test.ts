import {
  ApiErrorResponseSchema,
  ResendInvitationResponseSchema,
  apiSuccessSchema,
} from "@smartprop/shared";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakeEmailSender } from "../../src/integrations/email/index.js";
import { hashToken } from "../../src/shared/crypto/index.js";
import { createOutboxRunner, HandlerRegistry } from "../../src/shared/outbox/index.js";
import { registerEmailHandlers } from "../../src/worker/handlers/index.js";
import {
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
  type Credentials,
} from "../../test-utils/auth-harness.js";
import { clearOutbox, outboxRows } from "../../test-utils/outbox.js";

const BASE = "https://app.example.com";
const NEW_PASSWORD = ["Nueva", "clave", "segura", "2026"].join("-");
const MIN = 60_000;
const DAY = 86_400_000;
const ResendEnvelope = apiSuccessSchema(ResendInvitationResponseSchema);

/**
 * D29 · `POST /users/invitations/:id/resend`. Postgres real con RLS (rol `app`), el runner del worker de verdad y el envio
 * FALSO: el enlace anterior deja de servir al reenviar, el nuevo vence a los 30 minutos y la invitacion conserva su `expiresAt`.
 * Limite por usuario bajado a 4 para probar el 429 sin alargar la prueba.
 */
describe("modulo user: reenviar invitacion (D29)", () => {
  let h: AuthHarness;
  const sender = new FakeEmailSender();
  const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

  beforeAll(async () => {
    h = await startAuthHarness({ config: { invitePerUserPerHour: 4 } });
  }, 240_000);
  beforeEach(async () => {
    await clearOutbox(h.migrator); // la siembra deja jobs de ejemplo
  });
  afterEach(async () => {
    await h.reset();
    sender.reset();
  });
  afterAll(async () => {
    await h?.close();
  });

  const q = async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) =>
    (await h.migrator.query(sql, params)).rows as T[];

  const run = () => {
    const registry = new HandlerRegistry();
    registerEmailHandlers(registry, {
      sequelize: h.sequelize,
      sender,
      logger,
      maxAttempts: 5,
      fallbackFromAddress: "avisos@smartprop.example.com",
      confirmationPerTenantPerHour: 60,
      adminAlertRecipients: ["alertas@smartprop.example.com"],
      appBaseUrl: BASE,
    });
    return createOutboxRunner({
      sequelize: h.sequelize,
      registry,
      logger,
      jitter: () => 0,
      config: { maxAttempts: 5, backoffBaseMs: 1_000, backoffMaxMs: 60_000 },
    }).runOnce(h.clock, { tenantIds: [h.seed.a.id] });
  };

  const signIn = async (credential: Credentials) => {
    const res = await request(h.app).post("/api/v1/auth/login").send(loginBody(credential));
    expect(res.status).toBe(200);
    return { Authorization: `Bearer ${parseSetCookies(res).sp_access!.value}` };
  };
  const fail = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code });
  };
  const accept = (token: string) =>
    request(h.app).post("/api/v1/auth/invitations/accept").send({ token, password: NEW_PASSWORD });
  const resend = (auth: Record<string, string>, id: string) =>
    request(h.app).post(`/api/v1/users/invitations/${id}/resend`).set(auth);
  const linkOf = (mail: { text: string }): string => {
    const match = new RegExp(`${BASE}/smartprop/invitacion\\?token=([A-Za-z0-9_-]+)`).exec(
      mail.text,
    );
    expect(match, "el email lleva el enlace a /smartprop/invitacion").not.toBeNull();
    return match![1]!;
  };
  const invite = async (auth: Record<string, string>, email = "nueva@example.com") => {
    const res = await request(h.app)
      .post("/api/v1/users")
      .set(auth)
      .send({ email, name: "Nora Nueva", role: "agent" });
    expect(res.status).toBe(201);
    return res.body.data as { id: string; expiresAt: string };
  };
  const row = async (id: string) =>
    (
      await q<{
        tokenHash: string;
        tokenExpiresAt: Date | null;
        expiresAt: Date;
        acceptedAt: Date | null;
      }>(`SELECT * FROM "Invitation" WHERE "id" = $1`, [id])
    )[0]!;

  it("200: el enlace anterior deja de servir YA; el worker manda uno nuevo de 30 min y la invitacion conserva su expiresAt", async () => {
    const auth = await signIn(h.passwords.ownerA);
    const invitation = await invite(auth);
    await run();
    expect(sender.sent).toHaveLength(1);
    const oldLink = linkOf(sender.sent[0]!);
    const before = await row(invitation.id);
    expect(before.tokenHash).toBe(hashToken(oldLink));

    await clearOutbox(h.migrator); // el job del envio original ya termino
    h.clock.advance(5 * MIN);
    const res = await resend(auth, invitation.id);
    expect(res.status).toBe(200);
    expect(ResendEnvelope.parse(res.body).data).toEqual({
      id: invitation.id,
      email: "nueva@example.com",
      name: "Nora Nueva",
      role: "agent",
      status: "pending",
      expiresAt: invitation.expiresAt,
    });
    expect(JSON.stringify(res.body)).not.toMatch(/token/i);
    expect(res.headers["cache-control"]).toBe("private, no-store");

    // Antes de que el worker envie nada, el enlace viejo ya no sirve (y el hash cambio).
    const rotated = await row(invitation.id);
    expect(rotated.tokenHash).not.toBe(before.tokenHash);
    expect(rotated.expiresAt.getTime()).toBe(before.expiresAt.getTime());
    expect((await accept(oldLink)).status).toBe(422);

    // Outbox: solo IDs, en la misma transaccion; auditoria sin datos personales.
    const jobs = await outboxRows(h.migrator, `"tenantId" = '${h.seed.a.id}'`);
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      type: "email",
      payload: { template: "user_invitation", invitationId: invitation.id },
    });
    const audit = await q(`SELECT * FROM "AuditLog" WHERE "action" = 'user.invitation_resent'`);
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({
      tenantId: h.seed.a.id,
      userId: h.seed.a.ownerId,
      entity: "Invitation",
      entityId: invitation.id,
    });
    expect(JSON.stringify([jobs, audit])).not.toMatch(/nueva@example\.com|Nora|inv-hash/);

    // El worker manda el email nuevo con un enlace distinto, que vence 30 min despues del envio.
    await run();
    expect(sender.sent).toHaveLength(2);
    const newLink = linkOf(sender.sent[1]!);
    expect(newLink).not.toBe(oldLink);
    const sent = await row(invitation.id);
    expect(sent.tokenHash).toBe(hashToken(newLink));
    expect(sent.tokenExpiresAt!.getTime()).toBe(h.clock.now().getTime() + 30 * MIN);
    expect(sent.expiresAt.getTime()).toBe(before.expiresAt.getTime());
    expect((await accept(oldLink)).status).toBe(422);
    expect((await accept(newLink)).status).toBe(201);
  });

  it("el enlace vence a los 30 min pero la invitacion sigue vigente: se puede reenviar de nuevo", async () => {
    const auth = await signIn(h.passwords.ownerA);
    const invitation = await invite(auth);
    await run();
    const expired = linkOf(sender.sent[0]!);
    h.clock.advance(30 * MIN);
    expect((await accept(expired)).status).toBe(422);
    const auth2 = await signIn(h.passwords.ownerA);
    expect((await resend(auth2, invitation.id)).status).toBe(200);
    await run();
    const fresh = linkOf(sender.sent[1]!);
    expect((await accept(fresh)).status).toBe(201);
  });

  it("el admin tambien reenvia; el agente (403) y sin sesion (401) no, y nada cambia", async () => {
    const owner = await signIn(h.passwords.ownerA);
    const invitation = await invite(owner);
    const original = await row(invitation.id);

    fail(
      await request(h.app).post(`/api/v1/users/invitations/${invitation.id}/resend`),
      401,
      "UNAUTHORIZED",
    );
    const agent = await signIn(h.passwords.agentA);
    fail(await resend(agent, invitation.id), 403, "FORBIDDEN");
    expect((await row(invitation.id)).tokenHash).toBe(original.tokenHash);
    expect(
      await q(`SELECT 1 FROM "AuditLog" WHERE "action" = 'user.invitation_resent'`),
    ).toHaveLength(0);

    await h.migrator.query(`UPDATE "User" SET "role" = 'admin' WHERE "id" = $1`, [
      h.seed.a.agentId,
    ]);
    expect((await resend(await signIn(h.passwords.agentA), invitation.id)).status).toBe(200);
  });

  it("404: invitacion de otro tenant, inexistente o con id mal formado; indistinguibles y B no cambia", async () => {
    const auth = await signIn(h.passwords.ownerA);
    const beforeB = await q(`SELECT * FROM "Invitation" WHERE "tenantId" = $1`, [h.seed.b.id]);
    const outboxBefore = await q(`SELECT 1 FROM "OutboxJob"`);

    const cross = await resend(auth, h.seed.b.invitationId);
    const missing = await resend(auth, "99999999-9999-4999-8999-999999999999");
    const malformed = await resend(auth, "no-es-uuid");
    fail(cross, 404, "NOT_FOUND");
    expect(cross.body).toEqual(missing.body);
    expect(cross.body).toEqual(malformed.body);
    expect(JSON.stringify(cross.body)).not.toContain("invitado-b");
    expect(await q(`SELECT * FROM "Invitation" WHERE "tenantId" = $1`, [h.seed.b.id])).toEqual(
      beforeB,
    );
    expect(await q(`SELECT 1 FROM "OutboxJob"`)).toHaveLength(outboxBefore.length);
    expect(
      await q(`SELECT 1 FROM "AuditLog" WHERE "action" = 'user.invitation_resent'`),
    ).toHaveLength(0);
  });

  it("409 INVITATION_ALREADY_ACCEPTED si ya se acepto; no emite enlace ni encola nada", async () => {
    const auth = await signIn(h.passwords.ownerA);
    const invitation = await invite(auth);
    await run();
    expect((await accept(linkOf(sender.sent[0]!))).status).toBe(201);
    const accepted = await row(invitation.id);
    await clearOutbox(h.migrator);

    fail(await resend(auth, invitation.id), 409, "INVITATION_ALREADY_ACCEPTED");
    expect((await row(invitation.id)).tokenHash).toBe(accepted.tokenHash);
    expect(await q(`SELECT 1 FROM "OutboxJob"`)).toHaveLength(0);
  });

  it("409 INVITATION_EXPIRED si vencio la invitacion (expiresAt); el reloj manda", async () => {
    const auth = await signIn(h.passwords.ownerA);
    const invitation = await invite(auth);
    const original = await row(invitation.id);
    await clearOutbox(h.migrator);

    // Un instante antes de vencer todavia se puede reenviar...
    h.clock.advance(7 * DAY - 1_000);
    const auth2 = await signIn(h.passwords.ownerA);
    expect((await resend(auth2, invitation.id)).status).toBe(200);
    await clearOutbox(h.migrator);
    // ...y al vencer, no.
    h.clock.advance(1_000);
    const auth3 = await signIn(h.passwords.ownerA);
    const rotated = await row(invitation.id);
    fail(await resend(auth3, invitation.id), 409, "INVITATION_EXPIRED");
    expect((await row(invitation.id)).tokenHash).toBe(rotated.tokenHash);
    expect(rotated.expiresAt.getTime()).toBe(original.expiresAt.getTime());
    expect(await q(`SELECT 1 FROM "OutboxJob"`)).toHaveLength(0);
  });

  it("429: comparte el limite por usuario con invitar y no toca la invitacion al rechazar", async () => {
    const auth = await signIn(h.passwords.ownerA);
    const invitation = await invite(auth); // 1 de 4
    for (let i = 0; i < 3; i += 1) expect((await resend(auth, invitation.id)).status).toBe(200);
    const hash = (await row(invitation.id)).tokenHash;
    const limited = await resend(auth, invitation.id);
    fail(limited, 429, "RATE_LIMITED");
    expect(limited.headers["retry-after"]).toBeDefined();
    expect((await row(invitation.id)).tokenHash).toBe(hash);
    // Ventana deslizante de una hora: pasadas dos, vuelve a funcionar.
    h.clock.advance(2 * 60 * MIN);
    expect((await resend(await signIn(h.passwords.ownerA), invitation.id)).status).toBe(200);
  });

  it("dos reenvios seguidos con el reloj quieto encolan dos envios (clave propia) y solo sirve el ultimo enlace", async () => {
    const auth = await signIn(h.passwords.ownerA);
    const invitation = await invite(auth);
    await clearOutbox(h.migrator);
    expect((await resend(auth, invitation.id)).status).toBe(200);
    expect((await resend(auth, invitation.id)).status).toBe(200);
    expect(await outboxRows(h.migrator, `"tenantId" = '${h.seed.a.id}'`)).toHaveLength(2);
    await run();
    expect(sender.sent).toHaveLength(2);
    const [first, second] = sender.sent.map(linkOf);
    expect((await accept(first!)).status).toBe(422);
    expect((await accept(second!)).status).toBe(201);
  });
});
