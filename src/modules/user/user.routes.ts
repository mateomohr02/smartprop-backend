import { InviteUserSchema, TransferOwnershipSchema, UpdateUserSchema } from "@smartprop/shared";
import type { InviteUserInput, TransferOwnershipInput, UpdateUserInput } from "@smartprop/shared";
import type { Clock } from "../../shared/clock/index.js";
import type { RateLimiter } from "../../shared/ratelimit/index.js";
import { requireSession } from "../../shared/http/locals.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import { sessionRateLimits } from "../catalog/catalog.http.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { createUserService, type InvitationLimits } from "./user.service.js";

export interface UserModuleDeps {
  clock: Clock;
  invitationTtlDays: number;
  limiter: RateLimiter;
  invitationLimits?: InvitationLimits;
}

/** Lecturas de `GET /users/lookup`: por inmobiliaria y por usuario de la SESION (ventana de un minuto). */
export const USER_LOOKUP_SCOPES = {
  tenant: "users:lookup:tenant",
  user: "users:lookup:user",
} as const;
const LOOKUP_PER_TENANT_PER_MINUTE = 300;
const LOOKUP_PER_USER_PER_MINUTE = 60;
const MINUTE_MS = 60_000;

const USER_RESOURCE = { param: "id", model: "User" } as const;
const INVITATION_RESOURCE = { param: "id", model: "Invitation" } as const;

/**
 * Usuarios del tenant (D10): invitar y desactivar son de dueño y admin; transferir la titularidad, solo
 * del dueño. Todo en la transaccion del request (L01): `authenticate` ya abrio el contexto del tenant.
 */
export function registerUserRoutes(registry: RouteRegistry, deps: UserModuleDeps): void {
  const service = createUserService(deps);
  const lookupLimits = sessionRateLimits(
    deps.limiter,
    {
      tenant: {
        scope: USER_LOOKUP_SCOPES.tenant,
        limit: LOOKUP_PER_TENANT_PER_MINUTE,
        windowMs: MINUTE_MS,
      },
      user: {
        scope: USER_LOOKUP_SCOPES.user,
        limit: LOOKUP_PER_USER_PER_MINUTE,
        windowMs: MINUTE_MS,
      },
    },
    true,
  );
  const id = (req: { params: Record<string, unknown> }): string => String(req.params.id);

  registry
    .defineRoute({
      // Sesion del panel (cualquier rol del tenant): userId, rol y zona horaria, sin datos personales.
      method: "get",
      path: "/api/v1/session",
      surface: "panel",
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await service.panelSession(requireSession(res)));
      }),
    })
    .defineRoute({
      // Lista minima (id y nombre) de usuarios activos: tambien la lee el agente, para reasignar leads.
      method: "get",
      path: "/api/v1/users/lookup",
      surface: "panel",
      lists: "User",
      middlewares: lookupLimits,
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await service.lookup());
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/users",
      surface: "panel",
      roles: ["owner", "admin"],
      lists: "User",
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await service.list());
      }),
    })
    .defineRoute({
      method: "get",
      path: "/api/v1/users/invitations",
      surface: "panel",
      roles: ["owner", "admin"],
      lists: "Invitation",
      handler: catchAsync(async (_req, res) => {
        sendResponse(res, 200, await service.listInvitations());
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/users",
      surface: "panel",
      roles: ["owner", "admin"],
      body: InviteUserSchema,
      handler: catchAsync(async (req, res) => {
        const invitation = await service.invite(requireSession(res), req.body as InviteUserInput);
        sendResponse(res, 201, invitation, "Invitacion enviada");
      }),
    })
    .defineRoute({
      // D29 · reenvia el email de una invitacion pendiente: el enlace anterior deja de servir y sale uno de 30 min.
      method: "post",
      path: "/api/v1/users/invitations/:id/resend",
      surface: "panel",
      roles: ["owner", "admin"],
      resource: INVITATION_RESOURCE,
      handler: catchAsync(async (req, res) => {
        const invitation = await service.resendInvitation(requireSession(res), id(req));
        sendResponse(res, 200, invitation, "Invitacion reenviada");
      }),
    })
    .defineRoute({
      method: "put",
      path: "/api/v1/users/:id",
      surface: "panel",
      roles: ["owner", "admin"],
      resource: USER_RESOURCE,
      body: UpdateUserSchema,
      handler: catchAsync(async (req, res) => {
        const user = await service.update(
          requireSession(res),
          id(req),
          req.body as UpdateUserInput,
        );
        sendResponse(res, 200, user);
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/users/:id/deactivate",
      surface: "panel",
      roles: ["owner", "admin"],
      resource: USER_RESOURCE,
      handler: catchAsync(async (req, res) => {
        sendResponse(res, 200, await service.deactivate(requireSession(res), id(req)));
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/tenant/transfer-ownership",
      surface: "panel",
      roles: ["owner"],
      body: TransferOwnershipSchema,
      handler: catchAsync(async (req, res) => {
        const result = await service.transferOwnership(
          requireSession(res),
          req.body as TransferOwnershipInput,
        );
        sendResponse(res, 200, result, "Titularidad transferida");
      }),
    });
}
