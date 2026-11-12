import { InviteUserSchema, UpdateUserSchema } from "@smartprop/shared";
import type { InviteUserInput, UpdateUserInput } from "@smartprop/shared";
import type { Clock } from "../../shared/clock/index.js";
import type { RateLimiter } from "../../shared/ratelimit/index.js";
import { requireSession } from "../../shared/http/locals.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { TransferOwnershipSchema, type TransferOwnershipInput } from "./user.schemas.js";
import { createUserService, type InvitationLimits } from "./user.service.js";

export interface UserModuleDeps {
  clock: Clock;
  invitationTtlDays: number;
  limiter: RateLimiter;
  invitationLimits?: InvitationLimits;
}

const USER_RESOURCE = { param: "id", model: "User" } as const;

/**
 * Usuarios del tenant (D10): invitar y desactivar son de dueño y admin; transferir la titularidad, solo
 * del dueño. Todo en la transaccion del request (L01): `authenticate` ya abrio el contexto del tenant.
 */
export function registerUserRoutes(registry: RouteRegistry, deps: UserModuleDeps): void {
  const service = createUserService(deps);
  const id = (req: { params: Record<string, unknown> }): string => String(req.params.id);

  registry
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
