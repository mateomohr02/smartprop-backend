import {
  FORGOT_PASSWORD_MESSAGE,
  type AcceptInvitationInput,
  type ForgotPasswordInput,
  type ForgotPasswordResponse,
  type LoginInput,
  type PasswordResetInput,
  type RefreshResponse,
  type TotpVerifyInput,
} from "@smartprop/shared";
import type { RequestHandler, Response } from "express";
import { forbidden } from "../../shared/http/errors.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { AppError } from "../../shared/errors/AppError.js";
import {
  RefreshRaceError,
  TwoFactorRetryError,
  type AuthService,
  type IssuedSession,
} from "./auth.service.js";
import type { CredentialsService } from "./credentials.service.js";
import { clearCookie, readCookie, setCookie } from "./cookies.js";

/** Los tokens van SOLO en cookies httpOnly; el cuerpo lleva la sesion (nunca un token). */
export function setSessionCookies(res: Response, issued: IssuedSession): void {
  setCookie(res, "access", issued.accessToken, issued.accessMaxAgeSeconds);
  setCookie(res, "refresh", issued.refreshToken, issued.refreshMaxAgeSeconds);
}

function clearSessionCookies(res: Response): void {
  clearCookie(res, "access");
  clearCookie(res, "refresh");
}

/**
 * Defensa extra para los endpoints que leen cookies del header `Cookie`: si el request trae `Origin`
 * (lo manda un navegador), debe ser uno de los orígenes permitidos. Las llamadas de servidor a servidor
 * (el servidor de SmartProp) no mandan `Origin`. Se suma a `SameSite=Lax` y a que la API no habilita
 * CORS con credenciales.
 */
export function requireTrustedOrigin(allowed: readonly string[]): RequestHandler {
  const set = new Set(allowed);
  return (req, _res, next) => {
    const origin = req.get("origin");
    next(origin === undefined || set.has(origin) ? undefined : forbidden());
  };
}

export function createAuthController(auth: AuthService, credentials: CredentialsService) {
  return {
    login: catchAsync(async (req, res) => {
      const outcome = await auth.login(req.body as LoginInput);
      if (outcome.kind === "two_factor") {
        // Todavia no hay sesion: solo el desafio, en una cookie de vida corta que viaja solo a /login/2fa.
        setCookie(res, "challenge", outcome.challenge.value, outcome.challenge.maxAgeSeconds);
        sendResponse(res, 200, { requiresTwoFactor: true as const });
        return;
      }
      setSessionCookies(res, outcome.issued);
      sendResponse(res, 200, outcome.issued.response);
    }),

    verifyTwoFactor: catchAsync(async (req, res) => {
      const { code } = req.body as TotpVerifyInput;
      let issued: IssuedSession;
      try {
        issued = await auth.verifyTwoFactor({
          challenge: readCookie(req, "challenge"),
          code,
        });
      } catch (error) {
        // Codigo incorrecto: el desafio usado ya no sirve; se entrega otro para reintentar (mismo 401).
        if (error instanceof TwoFactorRetryError) {
          setCookie(res, "challenge", error.nextChallenge.value, error.nextChallenge.maxAgeSeconds);
        } else if (error instanceof AppError && error.statusCode < 500) {
          // Cualquier otro rechazo (desafio usado/vencido, bloqueo, limite, usuario invalido) descarta el desafio.
          clearCookie(res, "challenge");
        }
        throw error;
      }
      clearCookie(res, "challenge");
      setSessionCookies(res, issued);
      sendResponse(res, 200, issued.response);
    }),

    refresh: catchAsync(async (req, res) => {
      try {
        const issued = await auth.refresh(readCookie(req, "refresh"));
        setSessionCookies(res, issued);
        const body: RefreshResponse = { session: issued.response.session };
        sendResponse(res, 200, body);
      } catch (error) {
        // Sesion invalida o reutilizada: el navegador debe descartar las cookies. La carrera de dos refresh
        // simultaneos (`RefreshRaceError`) NO las borra: el que gano ya dejo las nuevas en el navegador.
        if (!(error instanceof RefreshRaceError)) clearSessionCookies(res);
        throw error;
      }
    }),

    logout: catchAsync(async (req, res) => {
      await auth.logout(readCookie(req, "refresh"));
      clearSessionCookies(res);
      clearCookie(res, "challenge");
      sendResponse(res, 200, null, "Sesion cerrada");
    }),

    acceptInvitation: catchAsync(async (req, res) => {
      await credentials.acceptInvitation(req.body as AcceptInvitationInput);
      sendResponse(res, 201, null, "Cuenta creada. Ya puede iniciar sesion.");
    }),

    forgotPassword: catchAsync(async (req, res) => {
      await credentials.requestPasswordReset(req.body as ForgotPasswordInput);
      const body: ForgotPasswordResponse = { accepted: true };
      sendResponse(res, 200, body, FORGOT_PASSWORD_MESSAGE);
    }),

    resetPassword: catchAsync(async (req, res) => {
      await credentials.resetPassword(req.body as PasswordResetInput);
      sendResponse(res, 200, null, "Contrasena actualizada. Inicie sesion de nuevo.");
    }),
  };
}
