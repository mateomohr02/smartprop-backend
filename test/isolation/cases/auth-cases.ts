import { randomBytes } from "node:crypto";
import request from "supertest";
import {
  cookieHeader,
  loginBody,
  parseSetCookies,
  type Credentials,
} from "../../../test-utils/auth-harness.js";
import { inContext } from "../../../test-utils/db-context.js";
import {
  diffSnapshots,
  snapshotTenant,
  type IsolationWorld,
} from "../../../test-utils/isolation-world.js";
import type { CustomCase } from "../engine/cases.js";

/**
 * Casos de las rutas previas a la sesion (superficie `auth`, modulo `auth`): SEC-14 y SEC-15 con el stack
 * real. Cada caso empieza con `world.reset()` (ids nuevos y contadores de rate limit en cero) y devuelve la
 * lista de violaciones. El comun a todos: lo que hace A no cambia a B y nada de B aparece en lo que A recibe.
 */

const PATHS = {
  login: "/api/v1/auth/login",
  twoFactor: "/api/v1/auth/login/2fa",
  refresh: "/api/v1/auth/refresh",
  logout: "/api/v1/auth/logout",
  accept: "/api/v1/auth/invitations/accept",
  forgot: "/api/v1/auth/password/forgot",
  reset: "/api/v1/auth/password/reset",
} as const;

const post = (world: IsolationWorld, path: string, body: object = {}, cookie?: string) => {
  const req = request(world.app).post(path);
  return (cookie ? req.set("Cookie", cookie) : req).send(body);
};

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` });

interface Session {
  access: string;
  refresh: string;
}

async function signIn(world: IsolationWorld, credential: Credentials): Promise<Session> {
  const res = await post(world, PATHS.login, loginBody(credential));
  const cookies = parseSetCookies(res);
  if (res.status !== 200 || !cookies.sp_access || !cookies.sp_refresh) {
    throw new Error(`el login de preparacion fallo (${res.status})`);
  }
  return { access: cookies.sp_access.value, refresh: cookies.sp_refresh.value };
}

async function signInRoot(world: IsolationWorld): Promise<string> {
  const first = await post(world, PATHS.login, loginBody(world.passwords.root));
  const challenge = parseSetCookies(first).sp_2fa?.value;
  if (!challenge) throw new Error("el login del superadmin no dio desafio de 2FA");
  const res = await post(
    world,
    PATHS.twoFactor,
    { code: world.harness.totp() },
    cookieHeader({ challenge }),
  );
  const access = parseSetCookies(res).sp_access?.value;
  if (res.status !== 200 || !access) throw new Error(`el 2FA de preparacion fallo (${res.status})`);
  return access;
}

/** Estado de B + una llamada de sondeo autenticada: la sesion de B sigue viva. */
async function bState(world: IsolationWorld) {
  return snapshotTenant(world.migrator, world.seed.b.id);
}

async function bSessionAlive(world: IsolationWorld, token: string): Promise<boolean> {
  const res = await request(world.app).get("/api/v1/users").set(bearer(token));
  return res.status === 200;
}

function bMarkers(world: IsolationWorld): string[] {
  const b = world.seed.b;
  return [b.id, b.ownerEmail, b.agentEmail, b.ownerId, b.agentId, b.slug];
}

function leaks(label: string, text: string, world: IsolationWorld, out: string[]): void {
  const found = bMarkers(world).filter((marker) => text.includes(marker));
  if (found.length > 0) out.push(`${label}: la respuesta contiene datos de B: ${found.join(", ")}`);
}

function sameReply(
  a: { status: number; body: unknown; headers: Record<string, unknown> },
  b: typeof a,
): boolean {
  return (
    a.status === b.status &&
    JSON.stringify(a.body) === JSON.stringify(b.body) &&
    a.headers["set-cookie"] === undefined &&
    b.headers["set-cookie"] === undefined
  );
}

function tokenTenant(access: string): unknown {
  const payload = access.split(".")[1] ?? "";
  return (JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { tid?: unknown }).tid;
}

const login: CustomCase = {
  kind: "custom",
  covers: ["SEC-14", "SEC-07", "L12"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const beforeB = await bState(world);

    // Email inexistente indistinguible de contrasena incorrecta.
    const wrongPassword = `${randomBytes(9).toString("base64url")}aA1`;
    const wrong = await post(world, PATHS.login, {
      email: world.seed.a.ownerEmail,
      password: wrongPassword,
    });
    const unknown = await post(world, PATHS.login, {
      email: "nadie-existe@example.com",
      password: wrongPassword,
    });
    if (wrong.status !== 401)
      out.push(`login incorrecto: respondio ${wrong.status}, se esperaba 401`);
    if (!sameReply(wrong, unknown)) {
      out.push(
        "login: email inexistente y contrasena incorrecta se distinguen (status, cuerpo o cookies)",
      );
    }

    // Login de A con tenantId/role de B en el body: la sesion es de A.
    const injected = await post(world, PATHS.login, {
      ...loginBody(world.passwords.ownerA),
      tenantId: world.seed.b.id,
      role: "superadmin",
    });
    const access = parseSetCookies(injected).sp_access?.value;
    if (injected.status === 200) {
      if (!access || tokenTenant(access) !== world.seed.a.id) {
        out.push("login con tenantId de B en el body: la sesion no es del tenant A");
      }
      leaks("login de A", injected.text, world, out);
    } else if (injected.status !== 422) {
      out.push(`login con campos extra: respondio ${injected.status}, se esperaba 200 o 422`);
    }

    // Superadmin: la contrasena sola no abre sesion (L12).
    const root = await post(world, PATHS.login, loginBody(world.passwords.root));
    if (root.status !== 200 || parseSetCookies(root).sp_access) {
      out.push("login del superadmin: la contrasena sola no debe dar access token");
    }

    const changed = diffSnapshots(beforeB, await bState(world));
    if (changed.length > 0) out.push(`login de A: el tenant B CAMBIO: ${changed.join(", ")}`);
    return out;
  },
};

const twoFactor: CustomCase = {
  kind: "custom",
  covers: ["SEC-15", "L12"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const noChallenge = await post(world, PATHS.twoFactor, { code: world.harness.totp() });
    if (noChallenge.status !== 401) {
      out.push(`2FA sin desafio: respondio ${noChallenge.status}, se esperaba 401`);
    }
    await post(world, PATHS.login, loginBody(world.passwords.ownerA)); // hay filas de tenant
    await signIn(world, world.passwords.ownerB);
    const beforeA = await snapshotTenant(world.migrator, world.seed.a.id);
    const beforeB = await bState(world);
    const access = await signInRoot(world);

    // El token del superadmin no sirve en el panel (audiencia admin).
    const panel = await request(world.app).get("/api/v1/users").set(bearer(access));
    if (panel.status !== 403)
      out.push(`token de superadmin en /users: respondio ${panel.status}, se esperaba 403`);

    // SEC-15: con o sin contexto de auditoria solo ve sus propias filas sin tenant y no escribe en tenants.
    for (const ctx of [
      { role: "superadmin" as const, userId: world.seed.superadminId },
      {
        role: "superadmin" as const,
        userId: world.seed.superadminId,
        auditTenantId: world.seed.a.id,
      },
    ]) {
      await inContext(world.appClient, ctx, async (client) => {
        const users = (await client.query(`SELECT "id","tenantId" FROM "User"`)).rows;
        if (
          users.length !== 1 ||
          users[0].id !== world.seed.superadminId ||
          users[0].tenantId !== null
        ) {
          out.push(`superadmin ${JSON.stringify(ctx)}: User devuelve filas que no son la suya`);
        }
        const tokens = (await client.query(`SELECT "userId","tenantId" FROM "RefreshToken"`)).rows;
        if (tokens.some((t) => t.userId !== world.seed.superadminId || t.tenantId !== null)) {
          out.push(`superadmin ${JSON.stringify(ctx)}: RefreshToken devuelve filas de un tenant`);
        }
        for (const table of ["Invitation", "PasswordResetToken"]) {
          const rows = (await client.query(`SELECT 1 FROM "${table}"`)).rows;
          if (rows.length > 0) out.push(`superadmin ${JSON.stringify(ctx)}: ${table} visible`);
        }
        const upd = await client.query(
          `UPDATE "User" SET "isActive" = false WHERE "tenantId" IS NOT NULL`,
        );
        if (upd.rowCount !== 0) out.push("superadmin modifico usuarios de un tenant");
      });
    }
    const changedA = diffSnapshots(beforeA, await snapshotTenant(world.migrator, world.seed.a.id));
    const changedB = diffSnapshots(beforeB, await bState(world));
    if (changedA.length + changedB.length > 0) {
      out.push(`login de superadmin: cambiaron tenants: ${[...changedA, ...changedB].join(", ")}`);
    }
    return out;
  },
};

const refresh: CustomCase = {
  kind: "custom",
  covers: ["SEC-14", "SEC-05"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const a = await signIn(world, world.passwords.ownerA);
    const b = await signIn(world, world.passwords.ownerB);
    const beforeB = await bState(world);

    const rotated = await post(world, PATHS.refresh, {}, cookieHeader({ refresh: a.refresh }));
    const next = parseSetCookies(rotated).sp_refresh?.value;
    if (rotated.status !== 200 || !next)
      out.push(`refresh de A: respondio ${rotated.status}, se esperaba 200`);
    leaks("refresh de A", rotated.text, world, out);
    // Reutilizar el ya rotado revoca la sesion de A... y solo la de A.
    const reuse = await post(world, PATHS.refresh, {}, cookieHeader({ refresh: a.refresh }));
    if (reuse.status !== 401)
      out.push(`refresh reutilizado: respondio ${reuse.status}, se esperaba 401`);
    if (next) {
      const afterReuse = await post(world, PATHS.refresh, {}, cookieHeader({ refresh: next }));
      if (afterReuse.status !== 401) out.push("la familia de A no se revoco tras la reutilizacion");
    }
    const garbage = await post(
      world,
      PATHS.refresh,
      {},
      cookieHeader({ refresh: "no-existe-0123456789" }),
    );
    if (garbage.status !== 401)
      out.push(`refresh basura: respondio ${garbage.status}, se esperaba 401`);

    const changed = diffSnapshots(beforeB, await bState(world));
    if (changed.length > 0) out.push(`refresh de A: el tenant B CAMBIO: ${changed.join(", ")}`);
    if (!(await bSessionAlive(world, b.access))) out.push("el refresh de A cerro la sesion de B");
    return out;
  },
};

const logout: CustomCase = {
  kind: "custom",
  covers: ["SEC-14"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const a = await signIn(world, world.passwords.ownerA);
    const b = await signIn(world, world.passwords.ownerB);
    const beforeB = await bState(world);
    const res = await post(world, PATHS.logout, {}, cookieHeader({ refresh: a.refresh }));
    if (res.status !== 200) out.push(`logout de A: respondio ${res.status}, se esperaba 200`);
    const after = await post(world, PATHS.refresh, {}, cookieHeader({ refresh: a.refresh }));
    if (after.status !== 401) out.push("el refresh de A sigue sirviendo tras el logout");
    const changed = diffSnapshots(beforeB, await bState(world));
    if (changed.length > 0) out.push(`logout de A: el tenant B CAMBIO: ${changed.join(", ")}`);
    if (!(await bSessionAlive(world, b.access))) out.push("el logout de A cerro la sesion de B");
    return out;
  },
};

async function invitationFor(world: IsolationWorld, email: string): Promise<string> {
  const inserted = await world.migrator.query<{ id: string }>(
    `INSERT INTO "Invitation" ("tenantId","emailNorm","name","role","tokenHash","expiresAt")
     VALUES ($1,$2,'Invitado de A','agent','provisional', now() + interval '7 days') RETURNING "id"`,
    [world.seed.a.id, email],
  );
  const issued = await world.harness.credentials.issueInvitationToken({
    tenantId: world.seed.a.id,
    invitationId: inserted.rows[0]!.id,
  });
  if (!issued) throw new Error("no se pudo emitir el token de invitacion");
  return issued.token;
}

const accept: CustomCase = {
  kind: "custom",
  covers: ["SEC-14"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const beforeB = await bState(world);
    const password = `${world.passwords.ownerA.password}-nueva`;
    const token = await invitationFor(world, "invitado-uno@example.com");
    const res = await post(world, PATHS.accept, {
      token,
      password,
      tenantId: world.seed.b.id,
      role: "owner",
    });
    if (res.status === 201) {
      const { rows } = await world.migrator.query(
        `SELECT "tenantId","role" FROM "User" WHERE "emailNorm" = 'invitado-uno@example.com'`,
      );
      if (rows.length !== 1 || rows[0].tenantId !== world.seed.a.id || rows[0].role !== "agent") {
        out.push(`invitacion de A con tenantId/role de B en el body: creo ${JSON.stringify(rows)}`);
      }
    } else if (res.status !== 422) {
      out.push(
        `aceptar invitacion con campos extra: respondio ${res.status}, se esperaba 201 o 422`,
      );
    }
    leaks("aceptar invitacion", res.text, world, out);
    const again = await post(world, PATHS.accept, { token, password });
    if (again.status === 201) out.push("un token de invitacion se pudo usar dos veces");
    const garbage = await post(world, PATHS.accept, {
      token: randomBytes(32).toString("base64url"),
      password,
    });
    if (garbage.status === 201) out.push("un token de invitacion inexistente fue aceptado");
    const changed = diffSnapshots(beforeB, await bState(world));
    if (changed.length > 0) out.push(`invitacion de A: el tenant B CAMBIO: ${changed.join(", ")}`);
    return out;
  },
};

const forgot: CustomCase = {
  kind: "custom",
  covers: ["SEC-14", "T8"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const beforeB = await bState(world);
    const known = await post(world, PATHS.forgot, { email: world.seed.a.ownerEmail });
    const unknown = await post(world, PATHS.forgot, { email: "nadie-existe@example.com" });
    if (known.status !== 200)
      out.push(`recuperar (existe): respondio ${known.status}, se esperaba 200`);
    if (!sameReply(known, unknown)) {
      out.push("recuperar contrasena revela si el email existe (respuestas distintas)");
    }
    leaks("recuperar contrasena", known.text, world, out);
    const changed = diffSnapshots(beforeB, await bState(world));
    if (changed.length > 0) out.push(`recuperar de A: el tenant B CAMBIO: ${changed.join(", ")}`);
    return out;
  },
};

const reset: CustomCase = {
  kind: "custom",
  covers: ["SEC-14", "T8"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const issued = await world.harness.credentials.issuePasswordResetToken({
      tenantId: world.seed.a.id,
      userId: world.seed.a.agentId,
    });
    if (!issued) return ["no se pudo emitir el token de recuperacion"];
    const beforeB = await bState(world);
    const next = `${world.passwords.agentA.password}-nueva`;
    const res = await post(world, PATHS.reset, { token: issued.token, password: next });
    if (res.status !== 200) out.push(`restablecer: respondio ${res.status}, se esperaba 200`);
    const reused = await post(world, PATHS.reset, { token: issued.token, password: `${next}2` });
    if (reused.status === 200) out.push("un token de recuperacion se pudo usar dos veces");
    const old = await post(world, PATHS.login, loginBody(world.passwords.agentA));
    if (old.status !== 401) out.push("la contrasena anterior sigue sirviendo tras restablecer");
    const changed = diffSnapshots(beforeB, await bState(world));
    if (changed.length > 0) out.push(`restablecer en A: el tenant B CAMBIO: ${changed.join(", ")}`);
    // B puede seguir entrando con su contrasena.
    const stillB = await post(world, PATHS.login, loginBody(world.passwords.ownerB));
    if (stillB.status !== 200)
      out.push("el usuario de B ya no puede entrar tras un restablecer en A");
    return out;
  },
};

/** `POST /tenant/transfer-ownership` (panel): el `userId` del body es un recurso por ID, no un `:param`. */
const transferOwnership: CustomCase = {
  kind: "custom",
  covers: ["SEC-01"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const headers = bearer(world.panelToken("a", "owner"));
    const send = (userId: string) =>
      request(world.app)
        .post("/api/v1/tenant/transfer-ownership")
        .set(headers)
        .send({ userId, password: world.passwords.ownerA.password });
    const beforeB = await bState(world);
    const foreign = await send(world.seed.b.agentId);
    const missing = await send("00000000-0000-4000-8000-00000000dead");
    if (foreign.status !== 404)
      out.push(`transferir a un usuario de B: respondio ${foreign.status}, se esperaba 404`);
    if (
      JSON.stringify(foreign.body) !== JSON.stringify(missing.body) ||
      foreign.status !== missing.status
    ) {
      out.push("transferir a un usuario de B se distingue de un usuario inexistente");
    }
    leaks("transferir titularidad", foreign.text, world, out);
    const changed = diffSnapshots(beforeB, await bState(world));
    if (changed.length > 0)
      out.push(`transferir titularidad: el tenant B CAMBIO: ${changed.join(", ")}`);
    return out;
  },
};

export const AUTH_CASES: Record<string, CustomCase> = {
  "POST /api/v1/auth/login": login,
  "POST /api/v1/auth/login/2fa": twoFactor,
  "POST /api/v1/auth/refresh": refresh,
  "POST /api/v1/auth/logout": logout,
  "POST /api/v1/auth/invitations/accept": accept,
  "POST /api/v1/auth/password/forgot": forgot,
  "POST /api/v1/auth/password/reset": reset,
  "POST /api/v1/tenant/transfer-ownership": transferOwnership,
};
