import { z } from "zod";

/**
 * Payload del outbox: SOLO identificadores y etiquetas fijas (modelo-datos §4.5: "sin PII completa,
 * guarda IDs y el worker lee los datos al ejecutar"). Es una lista blanca de formas, no de contenido:
 * - `<algo>Id`: UUID.            Ej.: `leadId`. NUNCA `tenantId`: lo fija el contexto.
 * - `<algo>Ids`: lista de UUID.  Ej.: `propertyIds`.
 * - `template` | `event` | `kind`: etiqueta tecnica (`lead_new`, `listing.published`), nunca texto libre.
 * Toda clave que contenga `tenant` (sin distinguir mayusculas) esta prohibida: el tenant del job sale SOLO del contexto (columna `tenantId`),
 * y un payload con otro tenant seria una via para actuar sobre datos ajenos.
 * Ademas, la clave no puede sugerir datos personales (email, telefono, nombre, cuerpo, ...): el nombre
 * de la clave delata el intento antes de que el dato llegue a la base.
 */
const UUID = z.uuid();
const LABEL = z.string().regex(/^[a-z][a-z0-9_.:-]{0,63}$/, "debe ser una etiqueta tecnica");
const LABEL_KEYS = new Set(["template", "event", "kind"]);
const ID_KEY = /^[a-z][A-Za-z0-9]*Id$/;
const IDS_KEY = /^[a-z][A-Za-z0-9]*Ids$/;
/** Fragmentos de nombre de clave que indican datos personales o secretos. */
const PII_KEY =
  /(mail|phone|telefono|celular|mobile|name|nombre|apellido|body|message|mensaje|address|direccion|dni|cuit|cuil|password|clave|token|secret|content|text|subject|asunto|comment)/i;

/** Cualquier clave que mencione al tenant (`tenantId`, `tenant_id`, `targetTenantId`...): el tenant lo da el contexto. */
const TENANT_KEY = /tenant/i;

export const MAX_PAYLOAD_KEYS = 20;
export const MAX_IDS_PER_KEY = 100;

export const OutboxPayloadSchema = z.record(z.string(), z.unknown()).superRefine((payload, ctx) => {
  const keys = Object.keys(payload);
  if (keys.length > MAX_PAYLOAD_KEYS) {
    ctx.addIssue({ code: "custom", message: `el payload admite hasta ${MAX_PAYLOAD_KEYS} claves` });
  }
  for (const key of keys) {
    const value = payload[key];
    if (TENANT_KEY.test(key)) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: "el tenant sale del contexto, no del payload",
      });
      continue;
    }
    if (PII_KEY.test(key)) {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: "la clave sugiere datos personales: el outbox solo guarda IDs",
      });
      continue;
    }
    if (LABEL_KEYS.has(key)) {
      if (!LABEL.safeParse(value).success) {
        ctx.addIssue({ code: "custom", path: [key], message: "etiqueta invalida" });
      }
    } else if (ID_KEY.test(key)) {
      if (!UUID.safeParse(value).success) {
        ctx.addIssue({ code: "custom", path: [key], message: "debe ser un UUID" });
      }
    } else if (IDS_KEY.test(key)) {
      const list = z.array(UUID).max(MAX_IDS_PER_KEY).safeParse(value);
      if (!list.success) {
        ctx.addIssue({ code: "custom", path: [key], message: "debe ser una lista de UUID" });
      }
    } else {
      ctx.addIssue({
        code: "custom",
        path: [key],
        message: "clave no permitida: use <algo>Id, <algo>Ids, template, event o kind",
      });
    }
  }
});

export type OutboxPayload = z.infer<typeof OutboxPayloadSchema>;

export const IdempotencyKeySchema = z
  .string()
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,159}$/,
    "la clave de idempotencia usa solo letras, numeros y : _ . - (sin datos personales)",
  );
