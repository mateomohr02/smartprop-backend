import type { AuthProviders, GoogleExchangeInput } from "@smartprop/shared";
import type { Request, RequestHandler, Response } from "express";
import type { Logger } from "pino";
import { notFound } from "../../shared/http/errors.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { clearCookie, readCookie, setCookie } from "./cookies.js";
import { GOOGLE_COOKIE_MAX_AGE_SECONDS, type GoogleLoginService } from "./google.service.js";
import type { IssuedSession } from "./auth.service.js";

/** Primer valor de un parametro de la query si es un texto; cualquier otra forma (arreglo, objeto) cuenta como ausente. */
function queryText(req: Request, name: string): string | undefined {
  const value = req.query[name];
  return typeof value === "string" ? value : undefined;
}

/** El navegador no guarda estas respuestas (llevan `state`, codigos y tickets en la URL). */
function noStore(res: Response): void {
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Referrer-Policy", "no-referrer");
}

export interface GoogleControllerDeps {
  /** `undefined` = Google apagado (sin variables de entorno): inicio y callback responden 404. */
  google: GoogleLoginService | undefined;
  logger?: Pick<Logger, "error"> | undefined;
  setSessionCookies: (res: Response, issued: IssuedSession) => void;
}

/**
 * Rutas de Google (D28). El inicio y el callback los visita el NAVEGADOR (redireccion de Google), no el servidor de
 * SmartProp: por eso responden con redirecciones y NUNCA con el cuerpo de un error. El destino final sale siempre de
 * `APP_BASE_URL` (origen configurado): ningun parametro del request decide a donde se redirige (sin redireccion abierta).
 */
export function createGoogleController(deps: GoogleControllerDeps) {
  const { google } = deps;

  return {
    providers: catchAsync((_req, res) => {
      const body: AuthProviders = { google: google !== undefined };
      res.setHeader("Cache-Control", "no-store");
      sendResponse(res, 200, body);
    }),

    start: catchAsync((req, res) => {
      if (!google) throw notFound();
      noStore(res);
      // Sin `bh` valido (el binding del navegador, calculado por el panel) no se inicia nada: mismo destino de fallo.
      const started = google.start(queryText(req, "bh"));
      if (!started) {
        res.redirect(302, google.failureUrl());
        return;
      }
      setCookie(res, "google", started.cookieValue, GOOGLE_COOKIE_MAX_AGE_SECONDS);
      res.redirect(302, started.redirectUrl);
    }),

    callback: catchAsync(async (req, res) => {
      if (!google) throw notFound();
      noStore(res);
      const cookie = readCookie(req, "google");
      // La cookie de un solo flujo se descarta siempre, salga bien o mal.
      clearCookie(res, "google");
      // Si Google devolvio un error (el usuario cancelo, etc.) ni siquiera se intenta el canje.
      if (queryText(req, "error") !== undefined) {
        res.redirect(302, google.failureUrl());
        return;
      }
      try {
        const { ticket } = await google.handleCallback({
          code: queryText(req, "code"),
          state: queryText(req, "state"),
          cookie,
        });
        res.redirect(302, google.successUrl(ticket));
      } catch (error) {
        // Cualquier rechazo (401 generico) y cualquier falla inesperada terminan igual para la persona. De una falla
        // inesperada solo queda el NOMBRE del error: nunca su mensaje (podria traer email, token o `sub`).
        if ((error as { statusCode?: number }).statusCode === undefined) {
          deps.logger?.error(
            { errorName: error instanceof Error ? error.name : "unknown" },
            "google callback failed",
          );
        }
        res.redirect(302, google.failureUrl());
      }
    }),

    exchange: catchAsync(async (req, res) => {
      if (!google) throw notFound();
      const { ticket, binding } = req.body as GoogleExchangeInput;
      const issued = await google.exchange(ticket, binding);
      deps.setSessionCookies(res, issued);
      sendResponse(res, 200, issued.response);
    }),
  } satisfies Record<string, RequestHandler>;
}
