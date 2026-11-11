import { ApiErrorResponseSchema } from "@smartprop/shared";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startAuthHarness, type AuthHarness } from "../../test-utils/auth-harness.js";

const DAY_MS = 86_400_000;
/** Contrasenas armadas en runtime; el sufijo cierra los 72 bytes exactos. */
const ascii = (bytes: number): string => `Aa1-${"x".repeat(bytes - 4)}`;
/** 'ñ' ocupa 2 bytes: 36 'ñ' son 72 bytes y 37 son 74, con muchos menos caracteres que 72. */
const accented = (count: number): string => `Aa1${"ñ".repeat(count)}`;

describe("contraseñas de hasta 72 bytes UTF-8 en aceptar invitacion y restablecer (B1)", () => {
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

  const post = (path: string, body: object) =>
    request(h.app).post(`/api/v1/auth${path}`).send(body);
  const q = async (sql: string, params: unknown[] = []) =>
    (await h.migrator.query(sql, params)).rows;

  async function invite(email: string) {
    const rows = await q(
      `INSERT INTO "Invitation" ("tenantId","emailNorm","name","role","tokenHash","expiresAt")
       VALUES ($1,$2,'Nuevo','agent','provisional-' || gen_random_uuid(), $3) RETURNING "id"`,
      [h.seed.a.id, email, new Date(h.clock.now().getTime() + 7 * DAY_MS)],
    );
    const issued = await h.credentials.issueInvitationToken({
      tenantId: h.seed.a.id,
      invitationId: rows[0].id as string,
    });
    return issued!.token;
  }

  it("aceptar invitacion: 73 bytes ASCII o multibyte dan 422 sobre el campo `password` y no crean el usuario", async () => {
    const token = await invite("largo@example.com");
    for (const password of [
      ascii(73),
      accented(36) /* 3 + 72 = 75 bytes */,
      `${"😀".repeat(19)}`,
    ]) {
      const res = await post("/invitations/accept", { token, password });
      expect(res.status, password.length.toString()).toBe(422);
      const body = ApiErrorResponseSchema.parse(res.body);
      expect(body).toMatchObject({ code: "VALIDATION_ERROR" });
      expect(JSON.stringify(res.body.errors)).toContain("password");
    }
    expect(await q(`SELECT 1 FROM "User" WHERE "emailNorm" = 'largo@example.com'`)).toHaveLength(0);
    // El rechazo no quema la invitacion: sigue valida para una contrasena aceptable.
    const ok = await post("/invitations/accept", { token, password: ascii(72) });
    expect(ok.status).toBe(201);
  });

  it("aceptar invitacion: exactamente 72 bytes con acentos entra y despues inicia sesion con ESA contraseña", async () => {
    const token = await invite("acentos@example.com");
    const password = `Aa1${"ñ".repeat(34)}x`; // 3 + 68 + 1 = 72 bytes, 38 caracteres
    expect(Buffer.byteLength(password, "utf8")).toBe(72);
    expect((await post("/invitations/accept", { token, password })).status).toBe(201);
    expect((await post("/login", { email: "acentos@example.com", password })).status).toBe(200);
    // Sin truncado silencioso: cambiar el ultimo caracter ya no entra.
    const wrong = `${password.slice(0, -1)}y`;
    expect((await post("/login", { email: "acentos@example.com", password: wrong })).status).toBe(
      401,
    );
  });

  it("restablecer: mas de 72 bytes da 422 y NO gasta el enlace; 72 bytes lo usa", async () => {
    const issued = await h.credentials.issuePasswordResetToken({
      tenantId: h.seed.a.id,
      userId: h.seed.a.ownerId,
    });
    const token = issued!.token;
    const tooLong = accented(37);
    const res = await post("/password/reset", { token, password: tooLong });
    expect(res.status).toBe(422);
    expect(JSON.stringify((res.body as { errors?: unknown }).errors)).toContain("password");
    const okPassword = `Bb2${"é".repeat(34)}z`;
    expect(Buffer.byteLength(okPassword, "utf8")).toBe(72);
    expect((await post("/password/reset", { token, password: okPassword })).status).toBe(200);
    expect(
      (await post("/login", { email: h.seed.a.ownerEmail, password: okPassword })).status,
    ).toBe(200);
  });

  it("login con mas de 72 bytes: 401 generico (nunca pudo existir una contraseña asi)", async () => {
    const res = await post("/login", { email: h.seed.a.ownerEmail, password: ascii(80) });
    expect(res.status).toBe(401);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code: "UNAUTHORIZED" });
  });
});

describe("forgot: trabajo equivalente y tiempos parejos para cuenta inexistente (B7)", () => {
  let h: AuthHarness;
  beforeAll(async () => {
    h = await startAuthHarness({ config: { forgotMinDurationMs: 150, forgotMaxDurationMs: 400 } });
  });
  afterEach(async () => {
    await h.reset();
  });
  afterAll(async () => {
    await h?.close();
  });

  /** Sentencias SQL que ejecuta una llamada (sin parametros ni datos). */
  async function statementsOf(email: string): Promise<string[]> {
    const seen: string[] = [];
    // `options` existe en runtime pero no en los tipos publicos de Sequelize.
    const settings = (h.sequelize as unknown as { options: { logging?: unknown } }).options;
    const previous = settings.logging;
    settings.logging = (sql: string) => {
      seen.push(
        sql
          .replace(/^Executing \([^)]*\): /, "")
          .split(/\s+/)[0]!
          .toUpperCase(),
      );
    };
    try {
      await h.credentials.requestPasswordReset({ email });
    } finally {
      settings.logging = previous;
    }
    return seen;
  }

  /**
   * Lo que se espera del camino ficticio: las mismas sentencias en el mismo orden, donde la escritura del
   * aviso (INSERT) se reemplaza por una lectura (SELECT) de costo parecido.
   */
  const equivalentTo = (real: string[]): string[] =>
    real.map((verb) => (verb === "INSERT" ? "SELECT" : verb));

  it("una cuenta inexistente hace el mismo trabajo en la base que una existente (misma forma de sentencias)", async () => {
    const real = await statementsOf(h.seed.a.ownerEmail);
    const missing = await statementsOf("no-existe@example.com");
    expect(real.length).toBeGreaterThanOrEqual(4); // busqueda, BEGIN, contexto, escritura, COMMIT
    expect(missing).toEqual(equivalentTo(real));
  });

  it("el superadmin (sin recuperacion por aqui) tambien hace el trabajo equivalente", async () => {
    const real = await statementsOf(h.seed.a.ownerEmail);
    expect(await statementsOf(h.seed.superadminEmail)).toEqual(equivalentTo(real));
  });

  it("el trabajo de una cuenta existente SI encola el aviso; el de una inexistente no deja nada", async () => {
    await h.credentials.requestPasswordReset({ email: "no-existe@example.com" });
    expect(
      (
        await h.migrator.query(
          `SELECT 1 FROM "OutboxJob" WHERE "payload"->>'template' = 'password_reset'`,
        )
      ).rows,
    ).toHaveLength(0);
    await h.credentials.requestPasswordReset({ email: h.seed.a.ownerEmail });
    expect(
      (
        await h.migrator.query(
          `SELECT 1 FROM "OutboxJob" WHERE "payload"->>'template' = 'password_reset'`,
        )
      ).rows,
    ).toHaveLength(1);
  });

  it("los tiempos de respuesta de existente e inexistente son parejos (diferencia media chica)", async () => {
    const time = async (email: string): Promise<number> => {
      const started = performance.now();
      await h.credentials.requestPasswordReset({ email });
      return performance.now() - started;
    };
    const emails = [
      h.seed.a.ownerEmail,
      h.seed.a.agentEmail,
      h.seed.b.ownerEmail,
      h.seed.b.agentEmail,
    ];
    // Calentamiento: llena la muestra del p99 con ambos caminos.
    for (let i = 0; i < 12; i += 1) {
      await time(emails[i % emails.length]!);
      await time(`caliente${i}@example.com`);
    }
    const existing: number[] = [];
    const missing: number[] = [];
    for (let i = 0; i < 12; i += 1) {
      existing.push(await time(emails[i % emails.length]!));
      missing.push(await time(`ausente${i}@example.com`));
    }
    const mean = (values: number[]): number => values.reduce((a, b) => a + b, 0) / values.length;
    // Ambos se rellenan hasta el mismo objetivo (>= 150 ms): cualquier diferencia es jitter.
    expect(Math.min(...existing, ...missing)).toBeGreaterThanOrEqual(145);
    expect(Math.abs(mean(existing) - mean(missing))).toBeLessThan(40);
  });
});
