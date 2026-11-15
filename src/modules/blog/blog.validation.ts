import { makePostBodySchemas } from "@smartprop/shared";
import type { RequestHandler } from "express";
import { validationError } from "../../shared/http/errors.js";
import { requireSession } from "../../shared/http/locals.js";

/**
 * Segunda pasada de validacion del cuerpo de una nota, ya con el TENANT DE LA SESION (nunca del body): las imagenes (la
 * portada y las del cuerpo) tienen que estar en la carpeta del blog de ESE tenant (`smartprop/<tenantId>/blog/`). La
 * primera pasada (`validateBody` del registro, con el schema sin tenant) valida la forma y NORMALIZA el documento con
 * `parseTiptapDocument`; esta lo vuelve a normalizar con la restriccion de carpeta y deja en `req.body` SOLO la salida
 * normalizada: la entrada cruda no llega nunca al servicio ni a la base.
 *
 * El rechazo de contenido hostil (nodos fuera de la lista blanca, `javascript:`, `data:`, atributos de evento, arbol
 * demasiado profundo o grande, imagen de otro tenant) es un 422 con la RUTA del problema (`translations.0.contentJson...`)
 * y sin devolver el valor rechazado. El cuerpo se acota ademas por el limite global del parser (100 KB).
 */
export function validatePostBody(kind: "create" | "update"): RequestHandler {
  return (req, res, next) => {
    const { tenantId } = requireSession(res);
    if (tenantId === null) {
      next(validationError([{ field: "tenant", message: "La sesión no tiene inmobiliaria" }]));
      return;
    }
    const schemas = makePostBodySchemas(tenantId);
    const result = schemas[kind].safeParse(req.body);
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
    req.body = kind === "update" ? keepOmittedStatus(req.body, result.data) : result.data;
    next();
  };
}

/**
 * `UpdatePostSchema` de shared aplica `status: "draft"` por defecto a cada traduccion, y en una EDICION eso pisaria una traduccion
 * `approved` cuando el cliente no manda `status`. Aca se vuelve a quitar el valor por defecto de las traducciones cuyo `status` NO
 * viajo en el pedido (se conserva el actual). Pedido para contracts: `status` opcional sin default en el schema de actualizacion.
 */
function keepOmittedStatus(raw: unknown, parsed: unknown): unknown {
  const rawList = (raw as { translations?: unknown })?.translations;
  const out = parsed as { translations?: Array<Record<string, unknown>> };
  if (!Array.isArray(rawList) || !Array.isArray(out.translations)) return parsed;
  out.translations.forEach((translation, index) => {
    const sent = (rawList[index] as { status?: unknown } | undefined)?.status;
    if (sent === undefined) delete translation.status;
  });
  return parsed;
}
