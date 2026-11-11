import { ApiErrorResponseSchema } from "@smartprop/shared";
import type { RequestHandler } from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { sendResponse } from "../../src/shared/http/sendResponse.js";
import {
  cookieHeader,
  loginBody,
  parseSetCookies,
  startAuthHarness,
  type AuthHarness,
  type Credentials,
} from "../../test-utils/auth-harness.js";

/** M1-04b · B (M1 refresh simultaneo) y B12 (orden de la cadena `authenticate(admin)`). */
describe("refresh con ventana de gracia (M1) y cadena authenticate (B12)", () => {
  let h: AuthHarness;
  let handlerCalls: string[];
  let app: ReturnType<AuthHarness["build"]>["app"];

  beforeAll(async () => {
    h = await startAuthHarness();
    // Rutas de sondeo que REGISTRAN si su handler corrio (para B12).
    const probe: RequestHandler = (req, res) => {
      handlerCalls.push(req.path);
      sendResponse(res, 200, { reached: true });
    };
    app = h.build({}, (registry) => {
      registry.defineRoute({
        method: "post",
        path: "/api/v1/admin/probe",
        surface: "admin",
        handler: probe,
      });
      registry.defineRoute({
        method: "post",
        path: "/api/v1/probe",
        surface: "panel",
        handler: probe,
      });
    }).app;
  });
  beforeAll(() => {
    handlerCalls = [];
  });
  afterEach(async () => {
    handlerCalls = [];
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
  const signInRoot = async () => {
    const first = await request(h.app).post("/api/v1/auth/login").send(loginBody(h.passwords.root));
    const res = await request(h.app)
      .post("/api/v1/auth/login/2fa")
      .set("Cookie", cookieHeader({ challenge: parseSetCookies(first).sp_2fa!.value }))
      .send({ code: h.totp() });
    expect(res.status).toBe(200);
    const cookies = parseSetCookies(res);
    return { access: cookies.sp_access!.value, refresh: cookies.sp_refresh!.value };
  };
  const refresh = (token: string) =>
    request(h.app)
      .post("/api/v1/auth/refresh")
      .set("Cookie", cookieHeader({ refresh: token }));
  const fail = (res: request.Response, status: number, code: string) => {
    expect(res.status).toBe(status);
    expect(ApiErrorResponseSchema.parse(res.body)).toMatchObject({ code });
  };
  const q = async (sql: string, params: unknown[] = []) =>
    (await h.migrator.query(sql, params)).rows;
  const live = async () =>
    (await q(`SELECT 1 FROM "RefreshToken" WHERE "revokedAt" IS NULL`)).length;
  const reuseAudits = async () =>
    (await q(`SELECT 1 FROM "AuditLog" WHERE "action" = 'auth.refresh_reuse_detected'`)).length;

  describe("M1 · refresh simultaneo", () => {
    it("reutilizar un token recien rotado, dentro de la ventana: 401 sin revocar la familia ni borrar cookies", async () => {
      const session = await signIn(h.passwords.ownerA);
      const winner = parseSetCookies(await refresh(session.refresh));

      h.clock.advance(9_000);
      const late = await refresh(session.refresh);
      fail(late, 401, "UNAUTHORIZED");
      expect(late.headers["set-cookie"]).toBeUndefined();
      expect(await live()).toBe(1);
      expect(await reuseAudits()).toBe(0);
      // La sesion del ganador sigue intacta.
      expect((await refresh(winner.sp_refresh!.value)).status).toBe(200);
    });

    it("fuera de la ventana la reutilizacion revoca la familia, borra las cookies y se audita", async () => {
      const session = await signIn(h.passwords.ownerA);
      const winner = parseSetCookies(await refresh(session.refresh));

      h.clock.advance(10_000); // exactamente la ventana: ya es reutilizacion
      const reuse = await refresh(session.refresh);
      fail(reuse, 401, "UNAUTHORIZED");
      expect(parseSetCookies(reuse).sp_refresh!.attrs).toContain("Max-Age=0");
      expect(await live()).toBe(0);
      expect(await reuseAudits()).toBe(1);
      fail(await refresh(winner.sp_refresh!.value), 401, "UNAUTHORIZED");
    });

    it("la gracia no alcanza a un token revocado por logout ni a uno de una familia ya revocada", async () => {
      const session = await signIn(h.passwords.ownerA);
      await request(h.app)
        .post("/api/v1/auth/logout")
        .set("Cookie", cookieHeader({ refresh: session.refresh }));
      const res = await refresh(session.refresh);
      fail(res, 401, "UNAUTHORIZED");
      // Cookies descartadas: no es una carrera, la sesion termino.
      expect(parseSetCookies(res).sp_refresh!.attrs).toContain("Max-Age=0");
    });

    it("dentro de la ventana, ni siquiera N reintentos del perdedor revocan la sesion", async () => {
      const session = await signIn(h.passwords.agentA);
      const winner = parseSetCookies(await refresh(session.refresh));
      for (let i = 0; i < 5; i += 1) {
        h.clock.advance(1_000);
        fail(await refresh(session.refresh), 401, "UNAUTHORIZED");
      }
      expect(await live()).toBe(1);
      expect((await refresh(winner.sp_refresh!.value)).status).toBe(200);
    });

    it("tambien aplica a la sesion del superadmin", async () => {
      const session = await signInRoot();
      const winner = parseSetCookies(await refresh(session.refresh));
      fail(await refresh(session.refresh), 401, "UNAUTHORIZED");
      expect(await live()).toBe(1);
      expect((await refresh(winner.sp_refresh!.value)).status).toBe(200);
    });
  });

  describe("B12 · ningun handler corre antes de `revalidate` en authenticate", () => {
    const adminProbe = (access: string) =>
      request(app).post("/api/v1/admin/probe").set("Authorization", `Bearer ${access}`);
    const panelProbe = (access: string) =>
      request(app).post("/api/v1/probe").set("Authorization", `Bearer ${access}`);

    it("sesion valida: el handler corre una vez, ya con la sesion definitiva de la base", async () => {
      const root = await signInRoot();
      expect((await adminProbe(root.access)).status).toBe(200);
      expect(handlerCalls).toEqual(["/api/v1/admin/probe"]);
    });

    it("cada rechazo de `revalidate` corta ANTES del handler (admin)", async () => {
      const root = await signInRoot();
      // 1. Sesion revocada (el JWT sigue firmado y vigente).
      await h.migrator.query(`UPDATE "RefreshToken" SET "revokedAt" = now()`);
      fail(await adminProbe(root.access), 401, "UNAUTHORIZED");
      await h.migrator.query(`UPDATE "RefreshToken" SET "revokedAt" = NULL`);
      expect((await adminProbe(root.access)).status).toBe(200);
      handlerCalls.length = 0;

      // 2. Sesion sin marca de 2FA.
      await h.migrator.query(`UPDATE "RefreshToken" SET "mfaVerifiedAt" = NULL`);
      fail(await adminProbe(root.access), 401, "UNAUTHORIZED");
      await h.migrator.query(`UPDATE "RefreshToken" SET "mfaVerifiedAt" = now()`);

      // 3. Superadmin desactivado.
      await h.migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        h.seed.superadminId,
      ]);
      fail(await adminProbe(root.access), 401, "UNAUTHORIZED");
      await h.migrator.query(`UPDATE "User" SET "isActive" = true WHERE "id" = $1`, [
        h.seed.superadminId,
      ]);

      // 4. Sesion vencida.
      await h.migrator.query(`UPDATE "RefreshToken" SET "expiresAt" = $1`, [
        new Date(h.clock.now().getTime() - 1_000),
      ]);
      fail(await adminProbe(root.access), 401, "UNAUTHORIZED");

      // En ningun rechazo corrio el handler.
      expect(handlerCalls).toEqual([]);
    });

    it("token sin firma valida, sin token y token de otra superficie: el handler tampoco corre", async () => {
      const owner = await signIn(h.passwords.ownerA);
      const root = await signInRoot();
      fail(await adminProbe("x.y.z"), 401, "UNAUTHORIZED");
      fail(await request(app).post("/api/v1/admin/probe"), 401, "UNAUTHORIZED");
      // Un token de panel en el admin (y al reves): 403 antes de cualquier transaccion o handler.
      fail(await adminProbe(owner.access), 403, "FORBIDDEN");
      fail(await panelProbe(root.access), 403, "FORBIDDEN");
      expect(handlerCalls).toEqual([]);
    });

    it("panel: sesion revocada, usuario inactivo o de otro tenant no llegan al handler", async () => {
      const owner = await signIn(h.passwords.ownerA);
      expect((await panelProbe(owner.access)).status).toBe(200);
      handlerCalls.length = 0;
      await h.migrator.query(`UPDATE "RefreshToken" SET "revokedAt" = now()`);
      fail(await panelProbe(owner.access), 401, "UNAUTHORIZED");
      await h.migrator.query(`UPDATE "RefreshToken" SET "revokedAt" = NULL`);
      await h.migrator.query(`UPDATE "User" SET "isActive" = false WHERE "id" = $1`, [
        h.seed.a.ownerId,
      ]);
      fail(await panelProbe(owner.access), 401, "UNAUTHORIZED");
      expect(handlerCalls).toEqual([]);
    });

    it("el orden de la cadena es [verificar token, abrir transaccion, revalidar] y el handler va despues", async () => {
      // El handler ve `res.locals.session` ya fijada por `revalidate` (rol de la DB), no la declarada por el token:
      // si corriera antes, `tenantStatus` seguiria en `null` para un usuario de tenant.
      let seen: { tenantStatus: string | null; role: string } | undefined;
      const { app: probeApp } = h.build({}, (registry) => {
        registry.defineRoute({
          method: "get",
          path: "/api/v1/probe-session",
          surface: "panel",
          handler: (_req, res) => {
            const session = res.locals.session!;
            seen = { tenantStatus: session.tenantStatus, role: session.role };
            sendResponse(res, 200, null);
          },
        });
      });
      const owner = await signIn(h.passwords.ownerA);
      // El rol que importa es el de la base: se baja a agente DESPUES de emitir el token.
      await h.migrator.query(`UPDATE "User" SET "role" = 'admin' WHERE "id" = $1`, [
        h.seed.a.ownerId,
      ]);
      const res = await request(probeApp)
        .get("/api/v1/probe-session")
        .set("Authorization", `Bearer ${owner.access}`);
      expect(res.status).toBe(200);
      expect(seen).toEqual({ tenantStatus: "active", role: "admin" });
    });
  });
});
