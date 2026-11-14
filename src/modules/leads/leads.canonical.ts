import { normalizePhoneE164 } from "./leads.phone.js";

/**
 * Claves CANONICAS de un contacto para el limite por contacto (M5-02, revision de seguridad): sin esto, `a+1@x.com`,
 * `a+2@x.com` o `a.b@gmail.com` / `ab@gmail.com` esquivan el contador y se puede mandar correo masivo a un tercero.
 * Solo sirve de clave de rate limit (se hashea): NO cambia el email que se guarda ni al que se escribe.
 */
const GMAIL_DOMAINS: ReadonlySet<string> = new Set(["gmail.com", "googlemail.com"]);

/** Minusculas, sin `+etiqueta`; en gmail/googlemail ademas sin puntos y con el dominio unificado a `gmail.com`. */
export function canonicalEmailKey(email: string): string {
  const lowered = email.trim().toLowerCase();
  const at = lowered.lastIndexOf("@");
  if (at < 1) return lowered;
  let local = lowered.slice(0, at);
  let domain = lowered.slice(at + 1);
  const plus = local.indexOf("+");
  if (plus > 0) local = local.slice(0, plus);
  if (GMAIL_DOMAINS.has(domain)) {
    local = local.replaceAll(".", "");
    domain = "gmail.com";
  }
  return `${local}@${domain}`;
}

/** Telefono E.164 (`libphonenumber`, region AR); si no se puede normalizar, el texto compactado tal cual. */
export function canonicalPhoneKey(compactPhone: string): string {
  return normalizePhoneE164(compactPhone) ?? compactPhone;
}
