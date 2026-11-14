/**
 * Verificacion de Cloudflare Turnstile (D6, L03) detras de una interfaz: la API nunca llama a Cloudflare desde
 * otro lugar. Hay una implementacion real (`CloudflareTurnstileVerifier`) y una falsa (`FakeTurnstileVerifier`).
 * Las pruebas NUNCA llaman a Cloudflare.
 *
 * Resultado (decision del humano, 2026-11-14):
 *  - `valid`: el token es de una persona.
 *  - `invalid`: Cloudflare rechazo el token (falso, vencido, repetido, ausente). La API responde un 200 SIMULADO
 *    (como ante un honeypot): el bot no aprende que fue detectado.
 *  - `unavailable`: no se pudo verificar (Cloudflare caido, timeout, respuesta rara, secreto mal configurado). La
 *    API responde 503 y el sitio muestra el fallback de WhatsApp/telefono (D15 punto 8): nunca se pierde la
 *    intencion de contacto ni se deja pasar a un bot por una caida.
 */
export type TurnstileOutcome = "valid" | "invalid" | "unavailable";

export interface TurnstileVerifier {
  /**
   * Verifica el token del visitante. No lanza: cualquier falla de red o de configuracion es `unavailable`.
   * Ni el token ni la IP del visitante salen de este metodo hacia logs o errores.
   */
  verify(token: string): Promise<TurnstileOutcome>;
}
