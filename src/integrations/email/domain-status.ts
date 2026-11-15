/**
 * Estado del dominio de email de un tenant (D17, RT-09): `verified` solo cuando el proveedor confirmo el DKIM y el
 * SPF del dominio de la inmobiliaria. Mientras sea `unverified`, los emails de leads salen del dominio de respaldo de
 * SmartProp con el nombre de la inmobiliaria (L03).
 * El enum vive en `packages/shared` (D23).
 */
export { EMAIL_DOMAIN_STATUSES, type EmailDomainStatus } from "@smartprop/shared";

/** Direccion de email razonable (sin espacios, comillas ni angulos: nada que permita inyectar cabeceras). */
export const EMAIL_ADDRESS_PG_REGEX = String.raw`^[^@[:space:]<>",;()\\]+@[^@[:space:]<>",;()\\]+\.[^@[:space:]<>",;()\\]+$`;
