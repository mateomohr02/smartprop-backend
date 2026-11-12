import type { Request, RequestHandler } from "express";
import type { z } from "zod";
import { validationError } from "../../shared/http/errors.js";
import { rateLimit, type RateLimiter } from "../../shared/ratelimit/index.js";

/** Valida `req.query` con un schema de `packages/shared` y deja el resultado en `res.locals.query`. */
export function validateQuery(schema: z.ZodType): RequestHandler {
  return (req, res, next) => {
    const result = schema.safeParse(req.query);
    if (!result.success) {
      next(
        validationError(
          result.error.issues.map((issue) => ({
            field: issue.path.join("."),
            message: issue.message,
          })),
        ),
      );
      return;
    }
    res.locals.query = result.data;
    next();
  };
}

export interface BucketLimit {
  scope: string;
  limit: number;
  windowMs: number;
}

/**
 * Rate limit por tenant y por usuario de la SESION (ya autenticada: nunca del body ni de headers). Corre
 * despues de `authenticate`, asi que el tenant y el usuario son los verificados. `failOpen` solo para
 * lecturas (si el almacen de contadores falla, el autocompletado sigue funcionando).
 */
export function sessionRateLimits(
  limiter: RateLimiter,
  buckets: { tenant: BucketLimit; user: BucketLimit },
  failOpen: boolean,
): RequestHandler[] {
  const session = (req: Request) => req.res?.locals.session;
  return [
    rateLimit({
      limiter,
      limit: buckets.tenant.limit,
      windowMs: buckets.tenant.windowMs,
      failOpen,
      keys: (req) => [{ scope: buckets.tenant.scope, value: session(req)?.tenantId ?? undefined }],
    }),
    rateLimit({
      limiter,
      limit: buckets.user.limit,
      windowMs: buckets.user.windowMs,
      failOpen,
      keys: (req) => [{ scope: buckets.user.scope, value: session(req)?.userId }],
    }),
  ];
}
