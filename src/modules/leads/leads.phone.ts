import { PHONE_E164_REGEX } from "@smartprop/shared";
import { parsePhoneNumberFromString } from "libphonenumber-js";

/** Region por defecto (D6: inmobiliarias de Argentina): un numero sin codigo de pais se interpreta como argentino. */
export const DEFAULT_PHONE_REGION = "AR";

/**
 * Telefono E.164 (`+5493434123456`) de lo que escribio una persona (`RawPhoneSchema` ya lo compacto: solo `+` y
 * digitos), o `null` si no puede ser un telefono. Usa `libphonenumber-js` con region por defecto Argentina:
 * quita el 0 de larga distancia y el 15 de los celulares argentinos y deja el movil en su forma canonica `+549...`
 * (cuando el numero se escribio como celular). Es lo que dedupica a la misma persona entre "0343 15 412 3456" y
 * "+54 9 343 412 3456".
 *
 * Usa `isPossible()` (largo y forma) y no `isValid()` (prefijos asignados): un numero real con un prefijo nuevo no
 * debe bloquear una consulta.
 */
export function normalizePhoneE164(raw: string): string | null {
  const parsed = parsePhoneNumberFromString(raw, DEFAULT_PHONE_REGION);
  if (!parsed?.isPossible()) return null;
  return PHONE_E164_REGEX.test(parsed.number) ? parsed.number : null;
}
