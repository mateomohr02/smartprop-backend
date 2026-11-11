import type { Request, RequestHandler, Response } from "express";
import type { Sequelize } from "sequelize";
import { AppError } from "../errors/AppError.js";
import { runWithContext } from "./context.js";
import { openContext, type ContextSpec } from "./with-context.js";

/**
 * Actor ya autenticado. Lo produce un middleware anterior (sesion del panel o firma HMAC del sitio),
 * NUNCA el body, la URL ni los headers del navegador.
 */
export type RequestActor =
  | { kind: "tenant"; tenantId: string }
  /** Superadmin con 2FA ya validado: `userId` es el de la sesion; nunca lleva `tenantId`. */
  | { kind: "superadmin"; userId: string; auditTenantId?: string };

export interface TenantTransactionOptions {
  sequelize: Sequelize;
  /** Devuelve el actor autenticado de este request, o `undefined` si no hay (responde 401). */
  resolveActor: (req: Request, res: Response) => RequestActor | undefined;
}

type EndFn = (...args: unknown[]) => Response;

/**
 * Transaccion por request (L01, paso de contexto de tenant). Abre una transaccion con
 * `app.tenant_id` / `app.role` fijados, la deja disponible para todo el resto de la cadena
 * (AsyncLocalStorage) y la termina ANTES de enviar la respuesta:
 * - status < 400: commit; si el commit falla, se responde 500 en lugar de la respuesta original.
 * - status >= 400, o el cliente corta la conexion: rollback.
 * Confirmar antes de responder evita que el cliente vea la respuesta de algo que aun no se persistio.
 */
export function createTenantTransactionMiddleware(
  options: TenantTransactionOptions,
): RequestHandler {
  const { sequelize, resolveActor } = options;

  return (req, res, next) => {
    const actor = resolveActor(req, res);
    if (!actor) {
      next(new AppError("No autenticado", 401));
      return;
    }

    const spec: ContextSpec =
      actor.kind === "tenant"
        ? { kind: "tenant", tenantId: actor.tenantId }
        : { kind: "superadmin", userId: actor.userId, auditTenantId: actor.auditTenantId };
    openContext(sequelize, spec).then(
      (open) => {
        let settled = false;
        const originalEnd = res.end as unknown as EndFn;

        res.end = function patchedEnd(this: Response, ...args: unknown[]): Response {
          if (settled) return originalEnd.apply(this, args);
          settled = true;
          const finish = res.statusCode < 400 ? open.commit() : open.rollback();
          finish.then(
            () => {
              originalEnd.apply(this, args);
            },
            () => {
              if (res.headersSent) {
                originalEnd.apply(this, []);
                return;
              }
              res.removeHeader("Content-Length");
              res.statusCode = 500;
              res.setHeader("Content-Type", "application/json; charset=utf-8");
              originalEnd.call(
                this,
                JSON.stringify({ status: "error", message: "Error interno del servidor" }),
              );
            },
          );
          return this;
        } as Response["end"];

        res.once("close", () => {
          if (settled) return;
          settled = true;
          open.rollback().catch(() => undefined);
        });

        try {
          runWithContext(open.context, () => next());
        } catch (error) {
          next(error);
        }
      },
      (error: unknown) => next(error),
    );
  };
}
