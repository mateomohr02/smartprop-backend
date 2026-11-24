/**
 * Verificacion MANUAL contra la API real de Mercado Pago con credenciales de PRUEBA (D43.9). NO corre en CI ni en las pruebas:
 * las pruebas usan el cliente falso y nunca llaman a Mercado Pago.
 *
 *   pnpm --filter @smartprop/api run mp:sandbox-check
 *
 * Lee `apps/api/.env.sandbox.local` (ignorado por git; nunca se sube). Variables:
 *   MP_ACCESS_TOKEN          obligatoria: access token de la cuenta VENDEDORA de prueba.
 *   MP_TEST_BUYER_EMAIL      opcional: email de la cuenta COMPRADORA de prueba (necesaria para crear la preaprobacion).
 *   MP_TEST_BUYER_USERNAME   opcional: si no hay email, se deriva `<username>@testuser.com` (formato de las cuentas de prueba).
 *   MP_API_BASE_URL          opcional: solo para apuntar a otro servidor (por defecto https://api.mercadopago.com).
 *   MP_CHECK_MIN_AMOUNT      opcional: con `1`, tambien verifica que Mercado Pago acepte una preferencia por el minimo cobrable
 *                            de SmartProp (`MIN_CHARGE_AMOUNT`) y reporta [OK] o [FALLA].
 *
 * Antes de crear NADA consulta `GET /users/me` y ABORTA (codigo 2) si la cuenta del token no es de prueba: este script nunca debe
 * crear preferencias ni preaprobaciones en una cuenta real. La senal de cuenta de prueba es la etiqueta `test_user` de `tags` o un
 * `nickname` que empieza con `TEST` (formato de las cuentas de prueba de Mercado Pago; a confirmar la primera vez que se corra).
 * Si la respuesta no permite confirmarlo, tambien aborta.
 *
 * Que verifica (usa `HttpMercadoPagoClient`, el MISMO codigo de produccion):
 *   1. Preferencia de Checkout Pro: se crea (monto chico, retorno https de ejemplo), el `init_point` se normaliza y valida, la
 *      busqueda por su `external_reference` responde y se vence.
 *   2. Preaprobacion `pending` mensual: se crea, se consulta y normaliza, se le actualiza el monto y se cancela.
 * Imprime SOLO pasos [OK] / [FALLA] / [OMITIDO] y NOMBRES de campos faltantes. Nunca el token, ids de pagos o preferencias,
 * emails ni cuerpos de respuesta. Todo lo que crea se vence o cancela al terminar. Sale con codigo 1 si algun paso falla.
 */
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import {
  buildMercadoPagoChargeReference,
  buildMercadoPagoExternalReference,
  MIN_CHARGE_AMOUNT,
} from "@smartprop/shared";
import {
  HttpMercadoPagoClient,
  MERCADOPAGO_API_URL,
  MercadoPagoRejectedError,
  MercadoPagoUnavailableError,
} from "../src/integrations/mercadopago/index.js";

const ENV_FILE = join(dirname(fileURLToPath(import.meta.url)), "..", ".env.sandbox.local");
const AMOUNT = 10_000; // ARS 100,00 (unidad minima).
const NEW_AMOUNT = 11_000;
const BACK = "https://example.com/smartprop-sandbox";

/** Falla de una comprobacion propia: su mensaje es fijo y seguro de imprimir (sin ids, emails ni cuerpos). */
class CheckFailed extends Error {}

let failures = 0;
const ok = (step: string): void => console.warn(`[OK] ${step}`);
const skip = (step: string, why: string): void => console.warn(`[OMITIDO] ${step}: ${why}`);
const fail = (step: string, why: string): void => {
  failures += 1;
  console.warn(`[FALLA] ${step}: ${why}`);
};

/** Descripcion segura de un error: solo el tipo y el HTTP del rechazo, nunca el cuerpo ni la URL. */
function describe(error: unknown): string {
  if (error instanceof MercadoPagoRejectedError)
    return `Mercado Pago rechazo el pedido (HTTP ${String(error.status)})`;
  if (error instanceof CheckFailed) return error.message;
  if (error instanceof MercadoPagoUnavailableError)
    return "no disponible o respuesta inutilizable (revisar el formato de la respuesta)";
  return "error inesperado";
}

async function step<T>(name: string, run: () => Promise<T>): Promise<T | null> {
  try {
    const value = await run();
    ok(name);
    return value;
  } catch (error) {
    fail(name, describe(error));
    return null;
  }
}

/** Enmascara emails, tokens e ids largos de un texto de error de Mercado Pago antes de imprimirlo. */
function maskProviderText(value: unknown): string {
  return (typeof value === "string" ? value : "")
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g, "<email>")
    .replace(/\b(?:APP_USR|TEST)-[\w-]+/g, "<token>")
    .replace(/\b\d{6,}\b/g, "<id>")
    .slice(0, 300);
}

/**
 * Diagnostico de un rechazo: repite el POST crudo e imprime solo `message`, `error` y los `cause` (codigo y
 * descripcion) de Mercado Pago, enmascarados. Nunca el token, el cuerpo completo ni la URL. Si el reintento crea
 * el recurso, lo cancela.
 */
async function explainRejection(
  baseUrl: string,
  token: string,
  path: string,
  body: Record<string, unknown>,
): Promise<void> {
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
        "X-Idempotency-Key": randomUUID(),
      },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    const parsed = (await response.json().catch(() => ({}))) as {
      id?: unknown;
      message?: unknown;
      error?: unknown;
      cause?: unknown;
    };
    if (response.ok) {
      console.warn(`  diagnostico: el reintento fue aceptado (HTTP ${String(response.status)})`);
      if (typeof parsed.id === "string") {
        await fetch(`${baseUrl}${path}/${encodeURIComponent(parsed.id)}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ status: "cancelled" }),
          signal: AbortSignal.timeout(10_000),
        }).catch(() => undefined);
      }
      return;
    }
    console.warn(`  diagnostico: HTTP ${String(response.status)}`);
    console.warn(`  message: ${maskProviderText(parsed.message)}`);
    console.warn(`  error: ${maskProviderText(parsed.error)}`);
    const causes = Array.isArray(parsed.cause) ? (parsed.cause as unknown[]) : [];
    for (const cause of causes.slice(0, 5)) {
      const c = (cause ?? {}) as { code?: unknown; description?: unknown };
      console.warn(
        `  cause: ${maskProviderText(String(c.code ?? ""))} ${maskProviderText(c.description)}`,
      );
    }
  } catch {
    console.warn("  diagnostico: no se pudo repetir el pedido");
  }
}

/** Nombres de los campos que faltan en un GET crudo (solo claves, nunca valores). */
async function missingFields(
  baseUrl: string,
  token: string,
  path: string,
  required: readonly string[],
): Promise<string[]> {
  const response = await fetch(`${baseUrl}${path}`, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return [`(HTTP ${String(response.status)})`];
  const body = (await response.json()) as Record<string, unknown>;
  const has = (key: string): boolean => {
    let current: unknown = body;
    for (const part of key.split(".")) {
      if (typeof current !== "object" || current === null || !(part in current)) return false;
      current = (current as Record<string, unknown>)[part];
    }
    return current !== undefined && current !== null;
  };
  return required.filter((key) => !has(key));
}

/**
 * `true` solo si Mercado Pago confirma que el token es de una cuenta de PRUEBA (`GET /users/me`). Nunca imprime ni devuelve el
 * cuerpo: solo el veredicto. Una respuesta ilegible, un error de red o una cuenta sin la senal cuentan como "no es de prueba".
 */
async function isTestAccount(baseUrl: string, token: string): Promise<boolean> {
  try {
    const response = await fetch(`${baseUrl}/users/me`, {
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return false;
    const body = (await response.json()) as { tags?: unknown; nickname?: unknown };
    const tagged = Array.isArray(body.tags) && body.tags.includes("test_user");
    const nicknamed = typeof body.nickname === "string" && /^TEST/.test(body.nickname);
    return tagged || nicknamed;
  } catch {
    return false;
  }
}

async function main(): Promise<void> {
  if (!existsSync(ENV_FILE)) {
    console.error(
      "Falta apps/api/.env.sandbox.local: cree el archivo con MP_ACCESS_TOKEN=<access token de PRUEBA> (y opcionalmente MP_TEST_BUYER_EMAIL). No se sube al repositorio.",
    );
    process.exit(2);
  }
  const env = parseEnv(readFileSync(ENV_FILE, "utf8"));
  const token = env.MP_ACCESS_TOKEN?.trim();
  if (!token) {
    console.error("Falta MP_ACCESS_TOKEN en apps/api/.env.sandbox.local.");
    process.exit(2);
  }
  const baseUrl = (env.MP_API_BASE_URL?.trim() || MERCADOPAGO_API_URL).replace(/\/+$/, "");
  const buyerEmail =
    env.MP_TEST_BUYER_EMAIL?.trim() ||
    (env.MP_TEST_BUYER_USERNAME?.trim()
      ? `${env.MP_TEST_BUYER_USERNAME.trim().toLowerCase()}@testuser.com`
      : "");
  const client = new HttpMercadoPagoClient({
    accessToken: token,
    ...(baseUrl === MERCADOPAGO_API_URL ? {} : { baseUrl }),
  });
  const now = new Date();

  // 0. Seguridad: nada se crea si la cuenta del token no es de prueba.
  if (!(await isTestAccount(baseUrl, token))) {
    console.error(
      "ABORTADO: el token no corresponde a una cuenta de PRUEBA de Mercado Pago (o no se pudo confirmar). No se creo nada.",
    );
    process.exit(2);
  }
  ok("la cuenta del token es de prueba");

  // 1. Preferencia de Checkout Pro.
  const chargeReference = buildMercadoPagoChargeReference(randomUUID());
  const preference = await step(
    "crear la preferencia de Checkout Pro (init_point https de Mercado Pago)",
    () =>
      client.createPreference({
        externalReference: chargeReference,
        title: "SmartProp - verificacion del sandbox",
        amount: AMOUNT,
        currency: "ARS",
        backUrls: {
          success: `${BACK}?resultado=exito`,
          pending: `${BACK}?resultado=pendiente`,
          failure: `${BACK}?resultado=fallido`,
        },
        notificationUrl: null,
        validFrom: now,
        expiresAt: new Date(now.getTime() + 3_600_000),
        statementDescriptor: "SMARTPROP",
        idempotencyKey: chargeReference,
      }),
  );
  if (preference) {
    await step("buscar pagos por la referencia chg: (sin pagos todavia)", async () => {
      const found = await client.searchPayments({
        externalReference: chargeReference,
        since: new Date(now.getTime() - 3_600_000),
      });
      if (found.length !== 0) throw new CheckFailed("se esperaba una lista vacia");
    });
    await step("vencer la preferencia (PUT con expiration_date_to)", () =>
      client.expirePreference(preference.providerPreferenceId, new Date()),
    );
  }

  // 1b. Opcional: el minimo cobrable de SmartProp (`MIN_CHARGE_AMOUNT`) lo acepta Mercado Pago.
  if (env.MP_CHECK_MIN_AMOUNT?.trim() === "1") {
    const minReference = buildMercadoPagoChargeReference(randomUUID());
    const minPreference = await step(
      `crear una preferencia por el minimo cobrable (MIN_CHARGE_AMOUNT = ${String(MIN_CHARGE_AMOUNT)})`,
      () =>
        client.createPreference({
          externalReference: minReference,
          title: "SmartProp - verificacion del minimo cobrable",
          amount: MIN_CHARGE_AMOUNT,
          currency: "ARS",
          backUrls: {
            success: `${BACK}?resultado=exito`,
            pending: `${BACK}?resultado=pendiente`,
            failure: `${BACK}?resultado=fallido`,
          },
          notificationUrl: null,
          validFrom: now,
          expiresAt: new Date(now.getTime() + 3_600_000),
          statementDescriptor: "SMARTPROP",
          idempotencyKey: minReference,
        }),
    );
    if (minPreference) {
      await step("vencer la preferencia del minimo cobrable", () =>
        client.expirePreference(minPreference.providerPreferenceId, new Date()),
      );
    }
  } else {
    skip("minimo cobrable", "defina MP_CHECK_MIN_AMOUNT=1 para verificarlo");
  }

  // 2. Preaprobacion pending mensual.
  if (!buyerEmail) {
    skip(
      "preaprobacion pending mensual",
      "falta MP_TEST_BUYER_EMAIL (o MP_TEST_BUYER_USERNAME) de la cuenta compradora de prueba",
    );
  } else {
    const subscriptionReference = buildMercadoPagoExternalReference(randomUUID());
    const created = await step("crear la preaprobacion pending mensual (frecuencia 1 mes)", () =>
      client.createSubscription({
        externalReference: subscriptionReference,
        reason: "SmartProp - verificacion del sandbox",
        amount: AMOUNT,
        currency: "ARS",
        payerEmail: buyerEmail,
        backUrl: BACK,
        startsAt: null,
        frequencyMonths: 1,
        notificationUrl: null,
        idempotencyKey: subscriptionReference,
      }),
    );
    if (!created) {
      // Formas posibles del email de la cuenta compradora de prueba: la configurada y la que Mercado Pago asigna
      // a los usuarios de prueba (`test_user_<id>@testuser.com`). Se informa cual acepta, sin mostrar la direccion.
      const buyerId = env.MP_TEST_BUYER_USER_ID?.trim();
      const candidates: [string, string][] = [["email configurado", buyerEmail]];
      if (buyerId)
        candidates.push(["test_user_<id>@testuser.com", `test_user_${buyerId}@testuser.com`]);
      const backs: [string, string][] = [
        ["back_url de ejemplo", BACK],
        ["back_url de staging", "https://staging.smartbusiness.ar/smartprop/panel/billing"],
      ];
      for (const [label, email] of candidates)
        for (const [backLabel, back] of backs) {
          console.warn(`  probando payer_email: ${label}, ${backLabel}`);
          await explainRejection(baseUrl, token, "/preapproval", {
            reason: "SmartProp - verificacion del sandbox",
            external_reference: buildMercadoPagoExternalReference(randomUUID()),
            payer_email: email,
            back_url: back,
            status: "pending",
            auto_recurring: {
              frequency: 1,
              frequency_type: "months",
              transaction_amount: AMOUNT / 100,
              currency_id: "ARS",
            },
          });
        }
    }
    if (created) {
      const id = created.providerSubscriptionId;
      await step(
        "consultar y normalizar la preaprobacion (estado, monto, moneda, referencia)",
        async () => {
          const remote = await client.getSubscription(id);
          if (remote === null) {
            const missing = await missingFields(
              baseUrl,
              token,
              `/preapproval/${encodeURIComponent(id)}`,
              [
                "id",
                "status",
                "external_reference",
                "auto_recurring.transaction_amount",
                "auto_recurring.currency_id",
                "init_point",
              ],
            );
            throw new CheckFailed(
              `no normaliza; campos faltantes: ${missing.join(", ") || "(ninguno: revisar tipos)"}`,
            );
          }
          if (remote.status !== "pending") throw new CheckFailed("el estado no es pending");
          if (remote.amount !== AMOUNT || remote.currency !== "ARS")
            throw new CheckFailed("monto o moneda distintos");
          if (remote.externalReference !== subscriptionReference)
            throw new CheckFailed("la referencia no coincide");
        },
      );
      await step(
        "actualizar el monto (PUT /preapproval con auto_recurring.transaction_amount)",
        async () => {
          await client.updateSubscriptionAmount(id, NEW_AMOUNT, "ARS");
          const remote = await client.getSubscription(id);
          if (remote?.amount !== NEW_AMOUNT) throw new CheckFailed("el monto no cambio");
        },
      );
      await step("cancelar la preaprobacion de prueba", async () => {
        await client.cancelSubscription(id);
        const remote = await client.getSubscription(id);
        if (remote?.status !== "cancelled") throw new CheckFailed("no quedo cancelada");
      });
    }
  }

  console.warn(
    failures === 0
      ? "Verificacion terminada: todo OK."
      : `Verificacion terminada: ${String(failures)} paso(s) con FALLA.`,
  );
  process.exit(failures === 0 ? 0 : 1);
}

main().catch(() => {
  console.error(
    "La verificacion termino con un error inesperado (no se muestran detalles para no exponer datos).",
  );
  process.exit(1);
});
