import {
  ApproveCatalogItemSchema,
  CatalogReviewListQuerySchema,
  CorrectCatalogNameSchema,
  MergeCatalogItemsSchema,
  mergeCatalogItemsSchemaFor,
  type CatalogReviewListQuery,
  type CorrectCatalogNameInput,
  type MergeCatalogItemsInput,
} from "@smartprop/shared";
import type { RequestHandler } from "express";
import type { Sequelize } from "sequelize";
import { z } from "zod";
import { createCatalogAdminRepository } from "../../db/repositories/catalog-admin.repository.js";
import type { Clock } from "../../shared/clock/index.js";
import { validationError } from "../../shared/http/errors.js";
import { requireSession } from "../../shared/http/locals.js";
import type { RouteRegistry } from "../../shared/http/route-registry.js";
import { sendResponse } from "../../shared/http/sendResponse.js";
import { requireUuidParam } from "../../shared/middlewares/requireUuidParam.js";
import { validateBody } from "../../shared/middlewares/validateBody.js";
import { catchAsync } from "../../shared/utils/catchAsync.js";
import { createCatalogAdminService } from "./catalog-admin.service.js";
import {
  createCatalogReferenceRegistry,
  registerDefaultReferences,
  type CatalogReferenceRegistry,
} from "./catalog-references.js";
import { type CatalogConfig, resolveCatalogConfig } from "./catalog.config.js";
import { validateQuery } from "./catalog.http.js";

export interface CatalogAdminModuleDeps {
  /** Conexion del rol `app` (las consultas corren en la transaccion `superadmin` del request). */
  sequelize: Sequelize;
  clock: Clock;
  config?: Partial<CatalogConfig>;
  /**
   * Referencias a `Neighborhood` que la fusion reasigna (ver `catalog-references.ts`). Los modulos que
   * referencian barrios la reciben de `registerModuleRoutes` y registran su tabla ahi.
   */
  references?: CatalogReferenceRegistry;
}

/** El cuerpo de `approve` es opcional: un POST sin cuerpo se trata como `{}` (Express 5 deja `req.body` indefinido). */
const ApproveBodySchema = z.preprocess((value) => value ?? {}, ApproveCatalogItemSchema);

/**
 * "Destino distinto del origen" depende del `:id` de la ruta, que el schema de `packages/shared` no conoce:
 * se valida con `mergeCatalogItemsSchemaFor(params.id)` (422 con el detalle por campo).
 */
const rejectSelfMerge: RequestHandler = (req, _res, next) => {
  const result = mergeCatalogItemsSchemaFor(String(req.params.id)).safeParse(req.body);
  if (result.success) {
    next();
    return;
  }
  next(
    validationError(
      result.error.issues.map((issue) => ({ field: issue.path.join("."), message: issue.message })),
    ),
  );
};

/** Registro de produccion: las referencias por defecto (`Property.neighborhoodId`, de tenant). */
function defaultReferences(): CatalogReferenceRegistry {
  const registry = createCatalogReferenceRegistry();
  registerDefaultReferences(registry);
  return registry;
}

/**
 * Backoffice de catalogo (D9 ampliada, D20). Superficie `admin`: JWT `aud=admin`, 2FA completo y rol
 * `superadmin` (el registro monta `authenticate(admin)` + `restrictTo("superadmin")`, y abre la transaccion
 * con `app.role = 'superadmin'`). Sin suscripcion ni tenant. El recurso `:id` es un barrio (tabla global): un
 * UUID invalido o inexistente responde 404.
 */
export function registerCatalogAdminRoutes(
  registry: RouteRegistry,
  deps: CatalogAdminModuleDeps,
): { references: CatalogReferenceRegistry } {
  const references = deps.references ?? defaultReferences();
  const service = createCatalogAdminService({
    repository: createCatalogAdminRepository(deps.sequelize),
    references,
    clock: deps.clock,
    config: resolveCatalogConfig(deps.config),
  });
  const idParam = requireUuidParam("id");

  registry
    .defineRoute({
      method: "get",
      path: "/api/v1/admin/catalog/reviews",
      surface: "admin",
      middlewares: [validateQuery(CatalogReviewListQuerySchema)],
      handler: catchAsync(async (_req, res) => {
        sendResponse(
          res,
          200,
          await service.listReviews(res.locals.query as CatalogReviewListQuery),
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/catalog/:id/approve",
      surface: "admin",
      // `:id` antes que el cuerpo: un id invalido es 404 aunque el cuerpo tambien lo sea (no 422).
      middlewares: [idParam, validateBody(ApproveBodySchema)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await service.approve(requireSession(res), String(req.params.id)),
          "Barrio aprobado.",
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/catalog/:id/correct",
      surface: "admin",
      // `:id` antes que el cuerpo: un id invalido es 404 aunque el cuerpo tambien lo sea (no 422).
      middlewares: [idParam, validateBody(CorrectCatalogNameSchema)],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await service.correct(
            requireSession(res),
            String(req.params.id),
            req.body as CorrectCatalogNameInput,
          ),
          "Nombre corregido. El barrio sigue en revisión.",
        );
      }),
    })
    .defineRoute({
      method: "post",
      path: "/api/v1/admin/catalog/:id/merge",
      surface: "admin",
      // `:id` antes que el cuerpo: un id invalido es 404 aunque el cuerpo tambien lo sea (no 422).
      middlewares: [idParam, validateBody(MergeCatalogItemsSchema), rejectSelfMerge],
      handler: catchAsync(async (req, res) => {
        sendResponse(
          res,
          200,
          await service.merge(
            requireSession(res),
            String(req.params.id),
            req.body as MergeCatalogItemsInput,
          ),
          "Barrios fusionados.",
        );
      }),
    });

  return { references };
}
