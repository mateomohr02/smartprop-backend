import { describe, expect, it } from "vitest";
import { EnvError, loadWorkerEnv } from "./env.js";

const base = {
  NODE_ENV: "test",
  DATABASE_URL: "postgresql://u:p@localhost:5434/db",
  DATA_ENCRYPTION_KEY: "a".repeat(43) + "=",
};

describe("loadWorkerEnv", () => {
  it("no exige PORT y aplica defaults seguros", () => {
    expect(loadWorkerEnv(base)).toEqual({
      NODE_ENV: "test",
      DATABASE_URL: base.DATABASE_URL,
      LOG_LEVEL: "info",
      WORKER_POLL_INTERVAL_MS: 5_000,
      WORKER_BATCH_SIZE: 20,
      WORKER_MAX_ATTEMPTS: 5,
      WORKER_LEASE_MS: 60_000,
      WORKER_BACKOFF_BASE_MS: 30_000,
      WORKER_BACKOFF_MAX_MS: 3_600_000,
      DATA_ENCRYPTION_KEY: base.DATA_ENCRYPTION_KEY,
      REVALIDATE_TIMEOUT_MS: 10_000,
      WORKER_CATALOG_REASSIGN_INTERVAL_MS: 300_000,
      WORKER_MEDIA_SWEEP_INTERVAL_MS: 86_400_000,
      WORKER_COMMERCIAL_RETENTION_INTERVAL_MS: 3_600_000,
      WORKER_PREVIEW_SESSIONS_INTERVAL_MS: 86_400_000,
      MEDIA_ORPHAN_GRACE_HOURS: 24,
      WORKER_METRICS_HORIZON_CHECK_INTERVAL_MS: 86_400_000,
      WORKER_METRICS_SUMMARY_INTERVAL_MS: 900_000,
      EMAIL_TIMEOUT_MS: 10_000,
      ADMIN_ALERT_EMAIL: [],
      LEAD_CONFIRMATION_PER_TENANT_PER_HOUR: 60,
      LEAD_CONFIRMATION_PER_RECIPIENT_PER_DAY: 3,
      WORKER_BILLING_RECONCILE_INTERVAL_MS: 86_400_000,
      BILLING_RECONCILE_LOOKBACK_DAYS: 40,
      WORKER_BILLING_LIFECYCLE_INTERVAL_MS: 900_000,
      WORKER_BILLING_PENDING_POLL_INTERVAL_MS: 600_000,
    });
  });

  it("toma los valores del entorno", () => {
    const env = loadWorkerEnv({ ...base, WORKER_MAX_ATTEMPTS: "8", WORKER_BATCH_SIZE: "3" });
    expect(env.WORKER_MAX_ATTEMPTS).toBe(8);
    expect(env.WORKER_BATCH_SIZE).toBe(3);
  });

  it("rechaza valores invalidos", () => {
    expect(() => loadWorkerEnv({ ...base, WORKER_MAX_ATTEMPTS: "0" })).toThrow(EnvError);
    expect(() => loadWorkerEnv({ ...base, WORKER_LEASE_MS: "abc" })).toThrow(/WORKER_LEASE_MS/);
    expect(() => loadWorkerEnv({ NODE_ENV: "test" })).toThrow(/DATABASE_URL/);
    expect(() => loadWorkerEnv({ NODE_ENV: "test", DATABASE_URL: base.DATABASE_URL })).toThrow(
      /DATA_ENCRYPTION_KEY/,
    );
    expect(() => loadWorkerEnv({ ...base, REVALIDATE_TIMEOUT_MS: "60000" })).toThrow(
      /REVALIDATE_TIMEOUT_MS/,
    );
    expect(() => loadWorkerEnv({ ...base, CLOUDINARY_CLOUD_NAME: "x" })).toThrow(/CLOUDINARY/);
    expect(() =>
      loadWorkerEnv({ ...base, WORKER_BACKOFF_BASE_MS: "100", WORKER_BACKOFF_MAX_MS: "10" }),
    ).toThrow(/WORKER_BACKOFF_MAX_MS/);
  });
});

describe("loadWorkerEnv · emails (M5-03)", () => {
  const prod = {
    ...base,
    NODE_ENV: "production",
    RESEND_API_KEY: "re_test",
    EMAIL_FALLBACK_FROM_ADDRESS: "avisos@smartprop.example.com",
    ADMIN_ALERT_EMAIL: "alertas@smartprop.example.com, otro@smartprop.example.com",
    APP_BASE_URL: "https://app.smartprop.example.com",
    MP_ACCESS_TOKEN: ["TEST", "token", "de", "prueba", "falso"].join("-"),
    CLOUDINARY_CLOUD_NAME: "nube-de-prueba",
    CLOUDINARY_API_KEY: "1".repeat(15),
    CLOUDINARY_API_SECRET: ["cs", "k".repeat(24)].join("-"),
  };

  it("separa ADMIN_ALERT_EMAIL en direcciones y valida cada una", () => {
    expect(loadWorkerEnv(prod).ADMIN_ALERT_EMAIL).toEqual([
      "alertas@smartprop.example.com",
      "otro@smartprop.example.com",
    ]);
    expect(() => loadWorkerEnv({ ...base, ADMIN_ALERT_EMAIL: "no-es-un-email" })).toThrow(
      /ADMIN_ALERT_EMAIL/,
    );
  });

  it("fuera de produccion no exige nada de email (usa el envio falso)", () => {
    const env = loadWorkerEnv(base);
    expect(env.RESEND_API_KEY).toBeUndefined();
    expect(env.ADMIN_ALERT_EMAIL).toEqual([]);
  });

  it("en produccion exige la clave de Resend, el remitente de respaldo y ADMIN_ALERT_EMAIL", () => {
    expect(() => loadWorkerEnv(prod)).not.toThrow();
    for (const name of ["RESEND_API_KEY", "EMAIL_FALLBACK_FROM_ADDRESS", "ADMIN_ALERT_EMAIL"]) {
      const { [name]: _removed, ...rest } = prod as Record<string, string>;
      expect(() => loadWorkerEnv(rest)).toThrow(new RegExp(name));
    }
  });

  it("en produccion no admite el envio falso ni una URL que no sea https://api.resend.com", () => {
    expect(() => loadWorkerEnv({ ...prod, EMAIL_SENDER: "fake" })).toThrow(/EMAIL_SENDER/);
    for (const url of [
      "http://api.resend.com",
      "https://evil.example.com",
      "https://api.resend.com:8443",
      "https://api.resend.com.evil.example.com",
    ]) {
      expect(() => loadWorkerEnv({ ...prod, RESEND_API_BASE_URL: url })).toThrow(
        /RESEND_API_BASE_URL/,
      );
    }
    expect(() =>
      loadWorkerEnv({ ...prod, RESEND_API_BASE_URL: "https://api.resend.com" }),
    ).not.toThrow();
    // Fuera de produccion si puede apuntar al servidor de fakes.
    expect(() =>
      loadWorkerEnv({
        ...base,
        RESEND_API_KEY: "k",
        RESEND_API_BASE_URL: "http://localhost:4010/resend",
      }),
    ).not.toThrow();
  });

  describe("EMAIL_ALLOWED_RECIPIENTS (D30)", () => {
    it("sin definir queda undefined; definida se separa, se pasa a minusculas y no repite", () => {
      expect(loadWorkerEnv(base).EMAIL_ALLOWED_RECIPIENTS).toBeUndefined();
      expect(
        loadWorkerEnv({
          ...base,
          EMAIL_ALLOWED_RECIPIENTS: " Uno@Example.com, dos@example.com ,,uno@example.com",
        }).EMAIL_ALLOWED_RECIPIENTS,
      ).toEqual(["uno@example.com", "dos@example.com"]);
    });

    it("definida pero vacia es una lista vacia (nada sale a internet), distinta de no definirla", () => {
      expect(
        loadWorkerEnv({ ...base, EMAIL_ALLOWED_RECIPIENTS: "" }).EMAIL_ALLOWED_RECIPIENTS,
      ).toEqual([]);
    });

    it("una entrada que no es un email se rechaza nombrando la variable, sin repetir el valor", () => {
      const bad = "no-es-un-email-reservado";
      let message = "";
      try {
        loadWorkerEnv({ ...base, EMAIL_ALLOWED_RECIPIENTS: `ok@example.com,${bad}` });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/EMAIL_ALLOWED_RECIPIENTS/);
      expect(message).not.toContain(bad);
    });

    it("en produccion se rechaza (con valor o vacia) junto con la entrega local", () => {
      expect(() => loadWorkerEnv({ ...prod, EMAIL_ALLOWED_RECIPIENTS: "uno@example.com" })).toThrow(
        /EMAIL_ALLOWED_RECIPIENTS/,
      );
      expect(() => loadWorkerEnv({ ...prod, EMAIL_ALLOWED_RECIPIENTS: "" })).toThrow(
        /EMAIL_ALLOWED_RECIPIENTS/,
      );
      expect(() =>
        loadWorkerEnv({ ...prod, EMAIL_LOCAL_BASE_URL: "http://127.0.0.1:7104/resend" }),
      ).toThrow(/EMAIL_LOCAL_BASE_URL/);
      expect(() => loadWorkerEnv(prod)).not.toThrow();
    });

    it("en produccion EMAIL_LOCAL_BASE_URL se rechaza aun con la lista y un host valido", () => {
      expect(() =>
        loadWorkerEnv({
          ...prod,
          EMAIL_ALLOWED_RECIPIENTS: "uno@example.com",
          EMAIL_LOCAL_BASE_URL: "http://127.0.0.1:7104/resend",
        }),
      ).toThrow(/EMAIL_LOCAL_BASE_URL.*produccion/);
    });

    it("con una base de datos que no es local, la lista y la entrega local fallan al arrancar (aunque NODE_ENV no sea production)", () => {
      const remote = { ...base, DATABASE_URL: "postgresql://u:p@db.ejemplo.com:5432/db" };
      expect(() =>
        loadWorkerEnv({ ...remote, EMAIL_ALLOWED_RECIPIENTS: "uno@example.com" }),
      ).toThrow(/EMAIL_ALLOWED_RECIPIENTS.*base de datos local/);
      expect(() =>
        loadWorkerEnv({
          ...remote,
          EMAIL_ALLOWED_RECIPIENTS: "uno@example.com",
          EMAIL_LOCAL_BASE_URL: "http://127.0.0.1:7104/resend",
        }),
      ).toThrow(/base de datos local/);
      // `?host=` esquiva el chequeo de la autoridad: tampoco cuenta como local.
      expect(() =>
        loadWorkerEnv({
          ...base,
          DATABASE_URL: "postgresql://u:p@localhost/db?host=db.ejemplo.com",
          EMAIL_ALLOWED_RECIPIENTS: "uno@example.com",
        }),
      ).toThrow(/base de datos local/);
      expect(() => loadWorkerEnv(remote)).not.toThrow();
    });

    it("EMAIL_LOCAL_BASE_URL solo admite http(s) con host local", () => {
      const withLocal = (url: string) => () =>
        loadWorkerEnv({
          ...base,
          EMAIL_ALLOWED_RECIPIENTS: "uno@example.com",
          EMAIL_LOCAL_BASE_URL: url,
        });
      for (const ok of [
        "http://127.0.0.1:7104/resend",
        "http://localhost:4010/resend",
        "https://localhost/resend",
        "http://[::1]:4010/resend",
      ]) {
        expect(withLocal(ok), ok).not.toThrow();
      }
      for (const bad of [
        "http://evil.example.com/resend",
        "https://api.resend.com",
        "http://127.0.0.1.evil.example.com/resend",
        "ftp://127.0.0.1/resend",
        "http://u:p@127.0.0.1/resend",
      ]) {
        expect(withLocal(bad), bad).toThrow(/EMAIL_LOCAL_BASE_URL/);
      }
    });

    it("EMAIL_LOCAL_BASE_URL sin EMAIL_ALLOWED_RECIPIENTS falla con un mensaje claro", () => {
      expect(() =>
        loadWorkerEnv({ ...base, EMAIL_LOCAL_BASE_URL: "http://127.0.0.1:7104/resend" }),
      ).toThrow(/EMAIL_LOCAL_BASE_URL.*requiere EMAIL_ALLOWED_RECIPIENTS/);
    });

    it("fuera de produccion acepta la entrega local junto con la lista", () => {
      const env = loadWorkerEnv({
        ...base,
        RESEND_API_KEY: "k",
        EMAIL_ALLOWED_RECIPIENTS: "uno@example.com",
        EMAIL_LOCAL_BASE_URL: "http://127.0.0.1:7104/resend",
      });
      expect(env.EMAIL_LOCAL_BASE_URL).toBe("http://127.0.0.1:7104/resend");
    });
  });

  describe("EMAIL_DELIVERY_MODE (staging)", () => {
    const staging = {
      ...prod,
      DATABASE_URL: "postgresql://u:p@db.ejemplo.com:5432/db",
      EMAIL_DELIVERY_MODE: "allowlist",
      EMAIL_ALLOWLIST: " Uno@Example.com, dos@example.com ,,uno@example.com",
    };

    it("sin modo no cambia nada: produccion y desarrollo siguen como antes", () => {
      expect(loadWorkerEnv(prod).EMAIL_DELIVERY_MODE).toBeUndefined();
      expect(
        loadWorkerEnv({ ...prod, EMAIL_DELIVERY_MODE: "live" }).EMAIL_ALLOWLIST,
      ).toBeUndefined();
      expect(loadWorkerEnv(base).EMAIL_DELIVERY_MODE).toBeUndefined();
    });

    it("allowlist funciona con NODE_ENV=production y base no local; la lista queda en minusculas y sin repetidas", () => {
      const env = loadWorkerEnv(staging);
      expect(env.EMAIL_DELIVERY_MODE).toBe("allowlist");
      expect(env.EMAIL_ALLOWLIST).toEqual(["uno@example.com", "dos@example.com"]);
    });

    it("allowlist con la lista vacia o ausente falla al arrancar", () => {
      expect(() => loadWorkerEnv({ ...staging, EMAIL_ALLOWLIST: "" })).toThrow(/EMAIL_ALLOWLIST/);
      expect(() => loadWorkerEnv({ ...staging, EMAIL_ALLOWLIST: " , " })).toThrow(
        /EMAIL_ALLOWLIST/,
      );
      const { EMAIL_ALLOWLIST: _omit, ...withoutList } = staging;
      expect(() => loadWorkerEnv(withoutList)).toThrow(/EMAIL_ALLOWLIST/);
    });

    it("rechaza una direccion invalida sin repetirla en el mensaje", () => {
      const bad = "no-es-un-email";
      let message = "";
      try {
        loadWorkerEnv({ ...staging, EMAIL_ALLOWLIST: `ok@example.com,${bad}` });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/EMAIL_ALLOWLIST/);
      expect(message).not.toContain(bad);
    });

    it("la lista sin el modo allowlist falla (no se ignora en silencio)", () => {
      expect(() => loadWorkerEnv({ ...prod, EMAIL_ALLOWLIST: "uno@example.com" })).toThrow(
        /EMAIL_ALLOWLIST.*allowlist/,
      );
      expect(() =>
        loadWorkerEnv({ ...prod, EMAIL_DELIVERY_MODE: "live", EMAIL_ALLOWLIST: "uno@example.com" }),
      ).toThrow(/EMAIL_ALLOWLIST/);
    });

    it("allowlist exige el proveedor real y no se mezcla con D30", () => {
      const { RESEND_API_KEY: _key, ...withoutKey } = staging;
      expect(() => loadWorkerEnv({ ...withoutKey, NODE_ENV: "test" })).toThrow(/RESEND_API_KEY/);
      expect(() => loadWorkerEnv({ ...staging, NODE_ENV: "test", EMAIL_SENDER: "fake" })).toThrow(
        /EMAIL_DELIVERY_MODE/,
      );
      expect(() =>
        loadWorkerEnv({
          ...staging,
          NODE_ENV: "test",
          EMAIL_ALLOWED_RECIPIENTS: "uno@example.com",
        }),
      ).toThrow(/EMAIL_DELIVERY_MODE/);
    });

    it("un modo desconocido falla", () => {
      expect(() => loadWorkerEnv({ ...staging, EMAIL_DELIVERY_MODE: "todo" })).toThrow(
        /EMAIL_DELIVERY_MODE/,
      );
    });
  });

  it("el tope de confirmaciones y el timeout se configuran y deben ser validos", () => {
    expect(
      loadWorkerEnv({ ...base, LEAD_CONFIRMATION_PER_TENANT_PER_HOUR: "5" })
        .LEAD_CONFIRMATION_PER_TENANT_PER_HOUR,
    ).toBe(5);
    expect(() => loadWorkerEnv({ ...base, LEAD_CONFIRMATION_PER_TENANT_PER_HOUR: "0" })).toThrow(
      EnvError,
    );
    expect(() => loadWorkerEnv({ ...base, EMAIL_TIMEOUT_MS: "60000" })).toThrow(/EMAIL_TIMEOUT_MS/);
  });
});

describe("loadWorkerEnv · APP_BASE_URL (D29)", () => {
  const prod = {
    ...base,
    NODE_ENV: "production",
    RESEND_API_KEY: "re_test",
    EMAIL_FALLBACK_FROM_ADDRESS: "avisos@smartprop.example.com",
    ADMIN_ALERT_EMAIL: "alertas@smartprop.example.com",
    MP_ACCESS_TOKEN: ["TEST", "token", "de", "prueba", "falso"].join("-"),
    CLOUDINARY_CLOUD_NAME: "nube-de-prueba",
    CLOUDINARY_API_KEY: "1".repeat(15),
    CLOUDINARY_API_SECRET: ["cs", "k".repeat(24)].join("-"),
  };

  it("es opcional fuera de produccion y acepta un origen", () => {
    expect(loadWorkerEnv(base).APP_BASE_URL).toBeUndefined();
    expect(() => loadWorkerEnv({ ...base, APP_BASE_URL: "http://localhost:3001" })).not.toThrow();
  });

  it("rechaza una ruta, consulta, fragmento, credenciales u otro esquema", () => {
    for (const value of [
      "https://smartbusiness.ar/smartprop",
      "https://smartbusiness.ar/?a=1",
      "https://smartbusiness.ar/#x",
      "https://user:pass@smartbusiness.ar",
      "ftp://smartbusiness.ar",
    ]) {
      expect(() => loadWorkerEnv({ ...base, APP_BASE_URL: value }), value).toThrow(/APP_BASE_URL/);
    }
  });

  it("en produccion es obligatoria y https", () => {
    expect(() => loadWorkerEnv(prod)).toThrow(/APP_BASE_URL/);
    expect(() => loadWorkerEnv({ ...prod, APP_BASE_URL: "http://smartbusiness.ar" })).toThrow(
      /APP_BASE_URL/,
    );
    expect(() =>
      loadWorkerEnv({ ...prod, APP_BASE_URL: "https://smartbusiness.ar" }),
    ).not.toThrow();
  });
});

describe("loadWorkerEnv · Mercado Pago (M8-03)", () => {
  const prod = {
    ...base,
    NODE_ENV: "production",
    RESEND_API_KEY: "re_test",
    EMAIL_FALLBACK_FROM_ADDRESS: "avisos@smartprop.example.com",
    ADMIN_ALERT_EMAIL: "alertas@smartprop.example.com",
    APP_BASE_URL: "https://app.smartprop.example.com",
    MP_ACCESS_TOKEN: ["TEST", "token", "de", "prueba", "falso"].join("-"),
    CLOUDINARY_CLOUD_NAME: "nube-de-prueba",
    CLOUDINARY_API_KEY: "1".repeat(15),
    CLOUDINARY_API_SECRET: ["cs", "k".repeat(24)].join("-"),
  };

  it("fuera de produccion no exige nada (la conciliacion usa el cliente falso) y se configura el intervalo", () => {
    const env = loadWorkerEnv(base);
    expect(env.MP_ACCESS_TOKEN).toBeUndefined();
    expect(env.WORKER_BILLING_RECONCILE_INTERVAL_MS).toBe(86_400_000);
    expect(
      loadWorkerEnv({ ...base, WORKER_BILLING_RECONCILE_INTERVAL_MS: "60000" })
        .WORKER_BILLING_RECONCILE_INTERVAL_MS,
    ).toBe(60_000);
    expect(() => loadWorkerEnv({ ...base, BILLING_RECONCILE_LOOKBACK_DAYS: "0" })).toThrow(
      EnvError,
    );
  });

  it("en produccion exige el token, no admite el cliente falso y solo apunta a https://api.mercadopago.com", () => {
    expect(() => loadWorkerEnv(prod)).not.toThrow();
    const { MP_ACCESS_TOKEN: _removed, ...withoutToken } = prod;
    expect(() => loadWorkerEnv(withoutToken)).toThrow(/MP_ACCESS_TOKEN/);
    expect(() => loadWorkerEnv({ ...prod, MERCADOPAGO: "fake" })).toThrow(/MERCADOPAGO/);
    for (const url of [
      "http://api.mercadopago.com",
      "https://evil.example.com",
      "https://api.mercadopago.com:8443",
      "https://api.mercadopago.com.evil.example.com",
    ]) {
      expect(() => loadWorkerEnv({ ...prod, MP_API_BASE_URL: url }), url).toThrow(
        /MP_API_BASE_URL/,
      );
    }
    expect(() =>
      loadWorkerEnv({ ...prod, MP_API_BASE_URL: "https://api.mercadopago.com" }),
    ).not.toThrow();
    // Fuera de produccion si puede apuntar al servidor de fakes.
    expect(() =>
      loadWorkerEnv({ ...base, MP_ACCESS_TOKEN: "t", MP_API_BASE_URL: "http://localhost:4010/mp" }),
    ).not.toThrow();
  });

  it("en produccion exige la cuenta de Cloudinary (almacen de las exportaciones, M8-04)", () => {
    const {
      CLOUDINARY_CLOUD_NAME: _a,
      CLOUDINARY_API_KEY: _b,
      CLOUDINARY_API_SECRET: _c,
      ...none
    } = prod;
    expect(() => loadWorkerEnv(none)).toThrow(/CLOUDINARY_API_SECRET/);
    expect(() => loadWorkerEnv(prod)).not.toThrow();
    expect(loadWorkerEnv(prod).WORKER_BILLING_LIFECYCLE_INTERVAL_MS).toBe(900_000);
  });
});
