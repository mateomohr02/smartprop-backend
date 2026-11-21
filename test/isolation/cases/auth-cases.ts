import { createHash, randomBytes } from "node:crypto";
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

/** Ventana de gracia del refresh (default de `AuthConfig.refreshReuseGraceSeconds`). */
const REFRESH_REUSE_GRACE_SECONDS = 10;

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
    // Contrato del desafio (un solo uso, reintento por Set-Cookie). Paso TOTP nuevo: el de arriba ya se uso.
    world.clock.advance(60_000);
    const first = await post(world, PATHS.login, loginBody(world.passwords.root));
    const c1 = parseSetCookies(first).sp_2fa?.value;
    if (!c1) {
      out.push("el login del superadmin no entrego desafio de 2FA");
    } else {
      const wrongCode = world.harness.totp(5); // fuera de la ventana: siempre incorrecto
      const bad = await post(
        world,
        PATHS.twoFactor,
        { code: wrongCode },
        cookieHeader({ challenge: c1 }),
      );
      const c2 = parseSetCookies(bad).sp_2fa?.value;
      if (bad.status !== 401 || !c2 || c2 === c1) {
        out.push(
          "2FA con codigo incorrecto: debe dar 401 con un desafio de reintento NUEVO en Set-Cookie",
        );
      }
      if (parseSetCookies(bad).sp_access)
        out.push("2FA con codigo incorrecto entrego un access token");
      // El desafio ya usado no se reutiliza (nonce consumido), ni siquiera con el codigo correcto.
      const replay = await post(
        world,
        PATHS.twoFactor,
        { code: world.harness.totp() },
        cookieHeader({ challenge: c1 }),
      );
      if (replay.status !== 401 || parseSetCookies(replay).sp_access) {
        out.push("un desafio de 2FA ya consumido se pudo reutilizar");
      }
      if (c2) {
        const ok = await post(
          world,
          PATHS.twoFactor,
          { code: world.harness.totp() },
          cookieHeader({ challenge: c2 }),
        );
        if (ok.status !== 200 || !parseSetCookies(ok).sp_access) {
          out.push(`2FA con el desafio de reintento y el codigo correcto: respondio ${ok.status}`);
        }
        const again = await post(
          world,
          PATHS.twoFactor,
          { code: world.harness.totp() },
          cookieHeader({ challenge: c2 }),
        );
        if (again.status !== 401 || parseSetCookies(again).sp_access) {
          out.push("el desafio de reintento se pudo usar dos veces");
        }
      }
    }
    // Un desafio emitido para un usuario de A o de B no abre sesion de superadmin ni toca nada.
    world.clock.advance(60_000); // un paso TOTP nuevo: el codigo correcto de arriba ya se uso
    const beforeForeign = {
      a: await snapshotTenant(world.migrator, world.seed.a.id),
      b: await bState(world),
    };
    for (const userId of [world.seed.a.ownerId, world.seed.b.ownerId, world.seed.a.agentId]) {
      const foreign = await post(
        world,
        PATHS.twoFactor,
        { code: world.harness.totp() },
        cookieHeader({ challenge: world.harness.challenge.issue(userId).value }),
      );
      const cookies = parseSetCookies(foreign);
      if (foreign.status !== 401 || cookies.sp_access || cookies.sp_refresh) {
        out.push(`un desafio de un usuario de tenant (${userId}) abrio una sesion o no dio 401`);
      }
      leaks("2FA con desafio ajeno", foreign.text, world, out);
    }
    const afterForeign = {
      a: diffSnapshots(beforeForeign.a, await snapshotTenant(world.migrator, world.seed.a.id)),
      b: diffSnapshots(beforeForeign.b, await bState(world)),
    };
    if (afterForeign.a.length + afterForeign.b.length > 0) {
      out.push(
        `2FA con desafios ajenos: cambiaron tenants: ${[...afterForeign.a, ...afterForeign.b].join(", ")}`,
      );
    }

    // D21.1 · el bloqueo del 2FA (10 fallos acumulados) deja un aviso GLOBAL (OutboxJob sin tenant) que ningun
    // tenant ve, y no toca a A ni a B. Un 2FA exitoso (arriba) dejo el contador en cero.
    const wrong = world.harness.totp(5);
    const loginChallenge = async (): Promise<string | undefined> =>
      parseSetCookies(await post(world, PATHS.login, loginBody(world.passwords.root))).sp_2fa
        ?.value;
    let challengeValue = await loginChallenge();
    let lastFailure: Awaited<ReturnType<typeof post>> | undefined;
    for (let attempt = 1; attempt <= 10 && challengeValue; attempt += 1) {
      if (attempt === 6) {
        world.clock.advance(10 * 60_000); // el limite de 5 intentos por ventana corre aparte
        challengeValue = await loginChallenge();
      }
      lastFailure = await post(
        world,
        PATHS.twoFactor,
        { code: wrong },
        cookieHeader({ challenge: challengeValue ?? "" }),
      );
      challengeValue = parseSetCookies(lastFailure).sp_2fa?.value || undefined;
    }
    if (!lastFailure || challengeValue) {
      out.push("el 10.o fallo de 2FA no invalido el desafio (debia bloquear)");
    }
    const lockedChallenge = await loginChallenge();
    const locked = await post(
      world,
      PATHS.twoFactor,
      { code: world.harness.totp() },
      cookieHeader({ challenge: lockedChallenge ?? "" }),
    );
    if (
      locked.status !== 429 ||
      !locked.headers["retry-after"] ||
      parseSetCookies(locked).sp_access
    ) {
      out.push(`2FA bloqueado con el codigo correcto: respondio ${locked.status}, se esperaba 429`);
    }
    const alerts = (
      await world.migrator.query(
        `SELECT "tenantId","payload" FROM "OutboxJob" WHERE "payload"->>'template' = 'superadmin_2fa_locked'`,
      )
    ).rows;
    if (alerts.length !== 1 || alerts[0].tenantId !== null) {
      out.push("el bloqueo del 2FA debia dejar UN aviso admin_alert sin tenant");
    }
    for (const tenantId of [world.seed.a.id, world.seed.b.id]) {
      await inContext(world.appClient, { tenantId }, async (client) => {
        const rows = (await client.query(`SELECT 1 FROM "OutboxJob" WHERE "tenantId" IS NULL`))
          .rows;
        if (rows.length > 0) out.push(`un tenant (${tenantId}) ve los avisos globales del outbox`);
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
    // Rama 1: reutilizacion DENTRO de la ventana de gracia (carrera de dos pedidos del mismo navegador):
    // 401 sin Set-Cookie (el navegador conserva sus cookies), la familia de A sigue viva y B no cambia.
    const early = await post(world, PATHS.refresh, {}, cookieHeader({ refresh: a.refresh }));
    if (early.status !== 401)
      out.push(
        `refresh reutilizado dentro de la gracia: respondio ${early.status}, se esperaba 401`,
      );
    if (early.headers["set-cookie"] !== undefined)
      out.push("refresh reutilizado dentro de la gracia: no debe fijar ni borrar cookies");
    let newest = next;
    if (next) {
      const alive = await post(world, PATHS.refresh, {}, cookieHeader({ refresh: next }));
      newest = parseSetCookies(alive).sp_refresh?.value;
      if (alive.status !== 200 || !newest)
        out.push("la familia de A se revoco dentro de la ventana de gracia (debia seguir viva)");
    }
    const midChange = diffSnapshots(beforeB, await bState(world));
    if (midChange.length > 0)
      out.push(`refresh de A dentro de la gracia: el tenant B CAMBIO: ${midChange.join(", ")}`);

    // Rama 2: pasada la ventana, reutilizar un token ya rotado revoca TODA la familia de A (y solo la de A).
    world.clock.advance((REFRESH_REUSE_GRACE_SECONDS + 1) * 1000);
    const late = await post(world, PATHS.refresh, {}, cookieHeader({ refresh: a.refresh }));
    if (late.status !== 401)
      out.push(`refresh reutilizado fuera de la gracia: respondio ${late.status}, se esperaba 401`);
    if (parseSetCookies(late).sp_refresh?.attrs.includes("Max-Age=0") !== true)
      out.push("refresh reutilizado fuera de la gracia: debe borrar las cookies (Max-Age=0)");
    for (const token of [next, newest]) {
      if (!token) continue;
      const dead = await post(world, PATHS.refresh, {}, cookieHeader({ refresh: token }));
      if (dead.status !== 401)
        out.push("la familia de A no se revoco tras la reutilizacion tardia");
    }
    const rotatedAccess = parseSetCookies(rotated).sp_access?.value;
    if (rotatedAccess) {
      const probe = await request(world.app).get("/api/v1/users").set(bearer(rotatedAccess));
      if (probe.status !== 401) out.push("el access token de la familia revocada sigue sirviendo");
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
  covers: ["SEC-01", "SEC-15"],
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

    // Dos transferencias simultaneas del mismo titular: una entra, la otra no, y queda UN solo titular.
    const owners = async (tenantId: string) =>
      Number(
        (
          await world.migrator.query<{ n: string }>(
            `SELECT count(*) AS n FROM "User" WHERE "tenantId" = $1 AND "role" = 'owner'`,
            [tenantId],
          )
        ).rows[0]!.n,
      );
    const ownersB = await owners(world.seed.b.id);
    const results = await Promise.all([send(world.seed.a.agentId), send(world.adminIds.a)]);
    const statuses = results.map((res) => res.status).sort();
    if (statuses.filter((status) => status === 200).length !== 1) {
      out.push(
        `dos transferencias simultaneas: estados ${statuses.join(",")}; debia entrar exactamente una`,
      );
    }
    // La perdedora lee el titular con FOR UPDATE (409), llega despues del commit y ya no es titular (404, el
    // servicio no distingue "no es titular" de un recurso inexistente) o ya no autentica porque el titular
    // perdio sus sesiones (401/403). Cual ocurre depende solo del orden de llegada; el invariante (un unico
    // ganador, un unico titular, B intacto) se verifica abajo y no se relaja.
    for (const loser of results.filter((res) => res.status !== 200)) {
      if (![401, 403, 404, 409].includes(loser.status)) {
        out.push(
          `la transferencia perdedora respondio ${loser.status}, se esperaba 409 (o 404/401/403 si ya no es titular o no autentica)`,
        );
      }
    }
    if ((await owners(world.seed.a.id)) !== 1)
      out.push("el tenant A no quedo con exactamente un titular");
    if ((await owners(world.seed.b.id)) !== ownersB)
      out.push("cambio la cantidad de titulares de B");
    const afterRace = diffSnapshots(beforeB, await bState(world));
    if (afterRace.length > 0) {
      out.push(`transferencias simultaneas en A: el tenant B CAMBIO: ${afterRace.join(", ")}`);
    }
    // Deja el mundo como estaba: los casos siguientes usan al titular original de A.
    await world.reset();
    return out;
  },
};

// --- D28 · inicio de sesion con Google ---------------------------------------------------------------------------------

const GOOGLE_FAILURE = "https://panel.example.test/smartprop/ingresar?error=google";

/** Binding (secreto de la cookie del panel) del ultimo `googleCallback`; `bh` es su SHA-256 en base64url. */
let lastGoogleBinding = "";
const bhOfBinding = (binding: string): string =>
  createHash("sha256").update(binding).digest("base64url");

/** Inicio + callback con una identidad de Google (proveedor falso). Devuelve la respuesta del callback. */
async function googleCallback(
  world: IsolationWorld,
  identity: { email: string; sub: string; emailVerified?: boolean },
): Promise<request.Response> {
  lastGoogleBinding = randomBytes(32).toString("base64url");
  const started = await request(world.app).get(
    `/api/v1/auth/google/start?bh=${bhOfBinding(lastGoogleBinding)}`,
  );
  const cookie = /sp_google=([^;]*)/.exec(String(started.headers["set-cookie"]))?.[1] ?? "";
  const state = world.google.provider.lastRequest?.state ?? "";
  const code = randomBytes(12).toString("base64url");
  world.google.provider.registerCode(code, { emailVerified: true, ...identity });
  return request(world.app)
    .get(`/api/v1/auth/google/callback?code=${code}&state=${state}`)
    .set("Cookie", `sp_google=${cookie}`);
}

const googleTicketOf = (res: request.Response): string | null => {
  const location = String(res.headers.location ?? "");
  const prefix = "https://panel.example.test/smartprop/sesion/google?ticket=";
  return location.startsWith(prefix) ? decodeURIComponent(location.slice(prefix.length)) : null;
};

const googleProviders: CustomCase = {
  kind: "custom",
  covers: ["SEC-01", "D28"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const beforeB = await bState(world);
    const res = await request(world.app).get("/api/v1/auth/providers");
    const data = (res.body as { data?: unknown }).data;
    if (res.status !== 200 || JSON.stringify(data) !== JSON.stringify({ google: true })) {
      out.push("providers: debia responder solo { google: true }");
    }
    leaks("providers", res.text, world, out);
    const changed = diffSnapshots(beforeB, await bState(world));
    if (changed.length > 0) out.push(`providers: el tenant B CAMBIO: ${changed.join(", ")}`);
    return out;
  },
};

const googleStart: CustomCase = {
  kind: "custom",
  covers: ["SEC-01", "D28"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const beforeB = await bState(world);
    // El inicio no recibe tenant ni usuario: ni la query ni los headers lo cambian.
    const res = await request(world.app)
      .get(
        `/api/v1/auth/google/start?bh=${bhOfBinding(randomBytes(32).toString("base64url"))}&tenantId=${world.seed.b.id}&email=${world.seed.b.ownerEmail}`,
      )
      .set("X-Tenant-Id", world.seed.b.id);
    if (res.status !== 302) out.push(`inicio: respondio ${res.status}, se esperaba 302`);
    leaks(
      "inicio",
      `${String(res.headers.location ?? "")}${res.text}${String(res.headers["set-cookie"])}`,
      world,
      out,
    );
    // Sin `bh` valido no se inicia nada: redireccion de fallo, sin cookie.
    for (const bh of ["", "corto", "b".repeat(44)]) {
      const bad = await request(world.app).get(`/api/v1/auth/google/start?bh=${bh}`);
      if (
        bad.status !== 302 ||
        bad.headers.location !== GOOGLE_FAILURE ||
        bad.headers["set-cookie"]
      ) {
        out.push(`inicio con bh "${bh}": debia redirigir al fallo sin cookie`);
      }
    }
    const missing = await request(world.app).get("/api/v1/auth/google/start");
    if (missing.headers.location !== GOOGLE_FAILURE || missing.headers["set-cookie"]) {
      out.push("inicio sin bh: debia redirigir al fallo sin cookie");
    }
    const changed = diffSnapshots(beforeB, await bState(world));
    if (changed.length > 0) out.push(`inicio: el tenant B CAMBIO: ${changed.join(", ")}`);
    return out;
  },
};

const googleCallbackCase: CustomCase = {
  kind: "custom",
  covers: ["SEC-01", "SEC-14", "SEC-15", "D28"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const beforeB = await bState(world);
    const subOf = async (userId: string) =>
      (
        await world.migrator.query<{ googleSub: string | null }>(
          `SELECT "googleSub" FROM "User" WHERE "id" = $1`,
          [userId],
        )
      ).rows[0]?.googleSub ?? null;

    // A entra con su cuenta: se vincula el sub de A y B no cambia.
    const ok = await googleCallback(world, { email: world.seed.a.ownerEmail, sub: "iso-sub-a" });
    if (!googleTicketOf(ok)) out.push("callback de A: no entrego ticket");
    if ((await subOf(world.seed.a.ownerId)) !== "iso-sub-a") {
      out.push("callback de A: no vinculo el sub de A");
    }
    leaks(
      "callback de A",
      `${String(ok.headers.location ?? "")}${String(ok.headers["set-cookie"])}`,
      world,
      out,
    );
    if (diffSnapshots(beforeB, await bState(world)).length > 0) {
      out.push("callback de A: el tenant B CAMBIO");
    }

    // SEC-14: el sub de A no abre la cuenta de B (existente), tampoco una inexistente ni el superadmin: misma respuesta y nada cambia.
    const attempts = [
      await googleCallback(world, { email: world.seed.b.ownerEmail, sub: "iso-sub-a" }),
      await googleCallback(world, { email: "nadie-existe@example.com", sub: "iso-sub-a" }),
      await googleCallback(world, { email: world.seed.superadminEmail, sub: "iso-sub-a" }),
      await googleCallback(world, { email: world.seed.a.ownerEmail, sub: "iso-otro-sub" }),
    ];
    for (const res of attempts) {
      if (res.status !== 302 || res.headers.location !== GOOGLE_FAILURE) {
        out.push(
          `rechazo: respondio ${res.status} ${String(res.headers.location)}, se esperaba 302 al error generico`,
        );
      }
      if (
        JSON.stringify(res.headers["set-cookie"]) !==
        JSON.stringify(attempts[0]?.headers["set-cookie"])
      ) {
        out.push("rechazo: las cookies de dos rechazos se distinguen");
      }
    }
    if ((await subOf(world.seed.b.ownerId)) !== null)
      out.push("B quedo con un sub vinculado por A");
    if ((await subOf(world.seed.superadminId)) !== null) {
      out.push("el superadmin quedo con un sub");
    }
    if ((await subOf(world.seed.a.ownerId)) !== "iso-sub-a") out.push("el sub de A cambio");
    if (diffSnapshots(beforeB, await bState(world)).length > 0) {
      out.push("rechazos del callback: el tenant B CAMBIO");
    }
    return out;
  },
};

const googleExchange: CustomCase = {
  kind: "custom",
  covers: ["SEC-01", "SEC-14", "D28"],
  async run(world) {
    const out: string[] = [];
    await world.reset();
    const exchange = (ticket: string, binding: string) =>
      request(world.app).post("/api/v1/auth/google/exchange").send({ ticket, binding });

    const real = googleTicketOf(
      await googleCallback(world, { email: world.seed.a.ownerEmail, sub: "iso-sub-x" }),
    );
    if (!real) return ["el callback de preparacion no entrego ticket"];
    const realBinding = lastGoogleBinding;
    const beforeB = await bState(world);
    const { tickets } = world.google;
    const bad = await post(world, PATHS.login, {
      email: world.seed.a.ownerEmail,
      password: `incorrecta-${randomBytes(4).toString("hex")}`,
    });
    const forgedBinding = randomBytes(32).toString("base64url");
    const bh = bhOfBinding(forgedBinding);
    const forged: [string, string][] = [
      [
        "tenant cruzado",
        tickets.issue({ userId: world.seed.a.ownerId, tenantId: world.seed.b.id, bh }),
      ],
      [
        "usuario de B con el tenant de A",
        tickets.issue({ userId: world.seed.b.ownerId, tenantId: world.seed.a.id, bh }),
      ],
      [
        "superadmin",
        tickets.issue({ userId: world.seed.superadminId, tenantId: world.seed.a.id, bh }),
      ],
      ["basura", "x".repeat(60)],
    ];
    for (const [label, ticket] of forged) {
      const res = await exchange(ticket, forgedBinding);
      if (
        res.status !== 401 ||
        JSON.stringify(res.body) !== JSON.stringify(bad.body) ||
        res.headers["set-cookie"] !== undefined
      ) {
        out.push(
          `intercambio (${label}): debia ser el 401 generico sin cookies (respondio ${res.status})`,
        );
      }
    }
    // Anti login CSRF: el ticket de A canjeado con el binding de OTRO navegador da el 401 generico y NO se quema.
    const stolen = await exchange(real, forgedBinding);
    if (
      stolen.status !== 401 ||
      JSON.stringify(stolen.body) !== JSON.stringify(bad.body) ||
      stolen.headers["set-cookie"] !== undefined
    ) {
      out.push(
        `intercambio con binding ajeno: debia ser el 401 generico sin cookies (respondio ${stolen.status})`,
      );
    }
    const good = await exchange(real, realBinding);
    if (good.status !== 200) out.push(`intercambio valido: respondio ${good.status}`);
    else if (tokenTenant(parseSetCookies(good).sp_access?.value ?? "") !== world.seed.a.id) {
      out.push("intercambio de A: la sesion no es del tenant A");
    }
    leaks("intercambio de A", good.text, world, out);
    if ((await exchange(real, realBinding)).status !== 401)
      out.push("el ticket se pudo usar dos veces");
    if (diffSnapshots(beforeB, await bState(world)).length > 0) {
      out.push("intercambio: el tenant B CAMBIO");
    }
    return out;
  },
};

export const AUTH_CASES: Record<string, CustomCase> = {
  "GET /api/v1/auth/providers": googleProviders,
  "GET /api/v1/auth/google/start": googleStart,
  "GET /api/v1/auth/google/callback": googleCallbackCase,
  "POST /api/v1/auth/google/exchange": googleExchange,
  "POST /api/v1/auth/login": login,
  "POST /api/v1/auth/login/2fa": twoFactor,
  "POST /api/v1/auth/refresh": refresh,
  "POST /api/v1/auth/logout": logout,
  "POST /api/v1/auth/invitations/accept": accept,
  "POST /api/v1/auth/password/forgot": forgot,
  "POST /api/v1/auth/password/reset": reset,
  "POST /api/v1/tenant/transfer-ownership": transferOwnership,
};
