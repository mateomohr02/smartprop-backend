import { createHash } from "node:crypto";
import request from "supertest";
import { FakeGoogleOAuthProvider } from "../src/integrations/google-oauth/index.js";
import { createTicketService, type TicketService } from "../src/shared/jwt/index.js";
import { startAuthHarness, type AuthHarness } from "./auth-harness.js";

export const APP_BASE_URL = "https://panel.example.test";
export const FAILURE_URL = `${APP_BASE_URL}/smartprop/ingresar?error=google`;
export const SUCCESS_PREFIX = `${APP_BASE_URL}/smartprop/sesion/google?ticket=`;
const TICKET_SECRET = "t".repeat(48);

export interface GoogleIdentityInput {
  email: string;
  sub: string;
  emailVerified?: boolean;
}

/**
 * Mundo de las pruebas de D28: la app de siempre mas el inicio de sesion con Google, con el proveedor FALSO en memoria
 * (ninguna prueba llama a Google). `signInWithGoogle` recorre inicio y callback como lo haria el navegador.
 */
export interface GoogleWorld {
  h: AuthHarness;
  provider: FakeGoogleOAuthProvider;
  tickets: TicketService;
  app: AuthHarness["app"];
  /** Inicio + callback con la identidad dada. Devuelve la respuesta del callback. */
  signInWithGoogle(
    identity: GoogleIdentityInput,
    overrides?: CallbackOverrides,
  ): Promise<request.Response>;
  start(): Promise<{ response: request.Response; state: string; cookie: string }>;
  callback(input: {
    code?: string;
    state?: string;
    cookie?: string;
    extraQuery?: Record<string, string>;
  }): Promise<request.Response>;
  exchange(ticket: string, origin?: string): Promise<request.Response>;
  /** Ticket de un callback exitoso. */
  ticketOf(response: request.Response): string;
  /** Reinicia el proveedor y la app (despues de `h.reset()`). */
  rebuild(): void;
}

export interface CallbackOverrides {
  /** Cambia el `state` que manda Google (CSRF). */
  state?: string;
  /** Cambia o quita la cookie. */
  cookie?: string | null;
  /** Codigo que se manda (por defecto, el registrado). */
  code?: string;
}

export async function startGoogleWorld(
  options: Parameters<typeof startAuthHarness>[0] = {},
): Promise<GoogleWorld> {
  const h = await startAuthHarness(options);
  let counter = 0;
  const world = {} as GoogleWorld;
  world.h = h;
  world.rebuild = () => {
    world.provider = new FakeGoogleOAuthProvider();
    world.tickets = createTicketService({
      secrets: [TICKET_SECRET],
      ttlSeconds: 60,
      clock: h.clock,
    });
    world.app = h.build({}, undefined, {
      google: { provider: world.provider, ticket: world.tickets, appBaseUrl: APP_BASE_URL },
    }).app;
  };
  world.rebuild();

  world.start = async () => {
    const response = await request(world.app).get("/api/v1/auth/google/start");
    const cookie = /sp_google=([^;]*)/.exec(String(response.headers["set-cookie"]))?.[1] ?? "";
    const state = world.provider.lastRequest?.state ?? "";
    return { response, state, cookie };
  };

  world.callback = ({ code, state, cookie, extraQuery }) => {
    const query = new URLSearchParams({
      ...(code !== undefined ? { code } : {}),
      ...(state !== undefined ? { state } : {}),
      ...extraQuery,
    });
    const req = request(world.app).get(`/api/v1/auth/google/callback?${query.toString()}`);
    return cookie !== undefined ? req.set("Cookie", `sp_google=${cookie}`) : req;
  };

  world.signInWithGoogle = async (identity, overrides = {}) => {
    const { state, cookie } = await world.start();
    counter += 1;
    const code = `code-${counter}`;
    world.provider.registerCode(code, {
      sub: identity.sub,
      email: identity.email,
      emailVerified: identity.emailVerified ?? true,
    });
    return world.callback({
      code: overrides.code ?? code,
      state: overrides.state ?? state,
      ...(overrides.cookie === null ? {} : { cookie: overrides.cookie ?? cookie }),
    });
  };

  world.exchange = (ticket, origin) => {
    const req = request(world.app).post("/api/v1/auth/google/exchange");
    return (origin ? req.set("Origin", origin) : req).send({ ticket });
  };

  world.ticketOf = (response) => {
    const location = String(response.headers.location);
    if (!location.startsWith(SUCCESS_PREFIX)) throw new Error("el callback no fue exitoso");
    return decodeURIComponent(location.slice(SUCCESS_PREFIX.length));
  };

  return world;
}

/** `code_challenge` de un verifier (para armar un proveedor falso coherente en pruebas sueltas). */
export const challengeOf = (verifier: string): string =>
  createHash("sha256").update(verifier).digest("base64url");
