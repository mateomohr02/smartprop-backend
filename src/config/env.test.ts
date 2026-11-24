import { describe, expect, it } from "vitest";
import {
  EnvError,
  isLoopbackDatabaseUrl,
  loadBootstrapEnv,
  loadEnv,
  loadMigratorEnv,
  requireSecurityEnv,
} from "./env.js";

const dbUrl = "postgresql://usuario:clave@localhost:5434/smartprop_test";
const locationSecret = "loc".repeat(12);
const valid = { NODE_ENV: "development", PORT: "3001", DATABASE_URL: dbUrl };
/** Valores de prueba armados en runtime (no son secretos reales). */
const serverSecret = "ss".repeat(20);
const previewSecret = "pv".repeat(16);
const secretsOnly = {
  JWT_ACCESS_SECRET: "j".repeat(32),
  DATA_ENCRYPTION_KEY: "clave",
  SITE_PREVIEW_SECRET: previewSecret,
};
/** Cuenta de Cloudinary y clave de Turnstile de prueba (obligatorias para arrancar en produccion), armadas en runtime. */
const cloudProd = {
  TURNSTILE_SECRET_KEY: ["ts", "t".repeat(24)].join("-"),
  CLOUDINARY_CLOUD_NAME: "nube-de-prueba",
  CLOUDINARY_API_KEY: "1".repeat(15),
  CLOUDINARY_API_SECRET: ["cs", "k".repeat(24)].join("-"),
  // Mercado Pago (M8-03): token y secreto del webhook de prueba, armados en runtime.
  MP_ACCESS_TOKEN: ["TEST", "m".repeat(24)].join("-"),
  MP_WEBHOOK_SECRET: ["wh", "w".repeat(24)].join("-"),
  // D43.8: la URL del webhook es obligatoria en produccion.
  MP_NOTIFICATION_URL: "https://api.smartbusiness.ar/api/v1/webhooks/mercadopago",
};

describe("loadEnv", () => {
  it("pools de conexiones (M3-08): configurables y acotados", () => {
    expect(
      loadEnv({
        ...valid,
        DB_POOL_MAX: "30",
        DB_RATE_LIMIT_POOL_MAX: "8",
        DB_POOL_ACQUIRE_MS: "2000",
      }),
    ).toMatchObject({ DB_POOL_MAX: 30, DB_RATE_LIMIT_POOL_MAX: 8, DB_POOL_ACQUIRE_MS: 2000 });
    expect(() => loadEnv({ ...valid, DB_POOL_ACQUIRE_MS: "100" })).toThrow(EnvError);
    expect(() => loadEnv({ ...valid, DB_RATE_LIMIT_POOL_MAX: "0" })).toThrow(EnvError);
  });

  it("parsea un entorno valido y aplica defaults", () => {
    const env = loadEnv(valid);
    expect(env).toEqual({
      NODE_ENV: "development",
      PORT: 3001,
      DATABASE_URL: dbUrl,
      LOG_LEVEL: "info",
      CORS_ORIGINS: [],
      DB_POOL_MAX: 20,
      DB_RATE_LIMIT_POOL_MAX: 5,
      DB_POOL_ACQUIRE_MS: 5_000,
      LOGIN_RATE_LIMIT_MAX: 10,
      LOGIN_RATE_LIMIT_WINDOW_MS: 900_000,
      ERROR_ALERT_INTERVAL_MS: 3_600_000,
      LEADS_PUBLIC_IP_PER_MINUTE: 1_200,
      LEADS_PUBLIC_TENANT_PER_MINUTE: 120,
      LEADS_VISITOR_IP_PER_HOUR: 10,
      LEADS_CONTACT_PER_HOUR: 5,
      COMMERCIAL_GLOBAL_PER_HOUR: 200,
      COMMERCIAL_GLOBAL_PER_DAY: 1000,
      LEADS_WRITE_RATE_LIMIT_TENANT_PER_MINUTE: 600,
      LEADS_WRITE_RATE_LIMIT_USER_PER_MINUTE: 120,
      TRUST_PROXY_HOPS: 0,
      JWT_ACCESS_TTL_SECONDS: 900,
      JWT_ISSUER: "smartprop-api",
      SITE_SIGNATURE_TOLERANCE_SECONDS: 60,
      REFRESH_TTL_DAYS: 30,
      INVITATION_TTL_DAYS: 7,
      REFRESH_REUSE_GRACE_SECONDS: 10,
      TWO_FACTOR_CHALLENGE_TTL_SECONDS: 300,
      TWO_FACTOR_LOCK_FIRST_MS: 3_600_000,
      TWO_FACTOR_LOCK_REPEAT_MS: 86_400_000,
      PASSWORD_HASH_CONCURRENCY: 4,
      PASSWORD_HASH_MAX_QUEUE: 64,
      INVITE_RATE_LIMIT_TENANT_PER_HOUR: 30,
      INVITE_RATE_LIMIT_USER_PER_HOUR: 15,
      MAX_PENDING_INVITATIONS: 50,
      CATALOG_MAX_PENDING_PER_TENANT: 50,
      CATALOG_NEIGHBORHOOD_RATE_LIMIT_TENANT_PER_HOUR: 20,
      CATALOG_NEIGHBORHOOD_RATE_LIMIT_USER_PER_HOUR: 10,
      CATALOG_SEARCH_RATE_LIMIT_TENANT_PER_MINUTE: 600,
      CATALOG_SEARCH_RATE_LIMIT_USER_PER_MINUTE: 120,
      CATALOG_SEARCH_MIN_SIMILARITY: 0.3,
      CATALOG_SEARCH_MIN_WORD_SIMILARITY: 0.6,
      MEDIA_MAX_PER_PROPERTY: 60,
      MEDIA_RATE_LIMIT_TENANT_PER_HOUR: 600,
      MEDIA_RATE_LIMIT_USER_PER_HOUR: 200,
      INVENTORY_WRITE_RATE_LIMIT_TENANT_PER_MINUTE: 600,
      INVENTORY_WRITE_RATE_LIMIT_USER_PER_MINUTE: 120,
      PUBLIC_RATE_LIMIT_IP_PER_MINUTE: 12_000,
      PUBLIC_RATE_LIMIT_TENANT_PER_MINUTE: 1_200,
      PUBLIC_HEAVY_RATE_LIMIT_IP_PER_MINUTE: 3_000,
      PUBLIC_HEAVY_RATE_LIMIT_TENANT_PER_MINUTE: 300,
      METRICS_RATE_LIMIT_IP_PER_MINUTE: 30_000,
      METRICS_RATE_LIMIT_TENANT_PER_MINUTE: 3_000,
      METRICS_VISITOR_MAX_EVENTS_PER_MINUTE: 60,
      METRICS_DUPLICATE_WINDOW_MS: 10_000,
      MEDIA_GLOBAL_RATE_LIMIT_PER_HOUR: 1500,
      MEDIA_VERIFY_CONCURRENCY: 4,
      MEDIA_VERIFY_BUDGET_MS: 3000,
      GOOGLE_TICKET_TTL_SECONDS: 60,
    });
  });

  describe("Cloudinary y medios (M3-04)", () => {
    const cloud = cloudProd;
    const prod = {
      ...valid,
      NODE_ENV: "production",
      TRUST_PROXY_HOPS: "1",
      SMARTPROP_SERVER_SECRET: serverSecret,
      PUBLIC_LOCATION_SECRET: locationSecret,
      RATE_LIMIT_HASH_SALT: "s".repeat(16),
      ...secretsOnly,
    };

    it("es obligatoria en produccion (nombra las variables, no valores)", () => {
      expect(() => loadEnv(prod)).toThrow(/CLOUDINARY_API_SECRET.*obligatorias en produccion/);
      expect(() => loadEnv({ ...prod, ...cloud })).not.toThrow();
    });

    it("las tres van juntas: una sola o dos fallan en cualquier entorno", () => {
      expect(() => loadEnv({ ...valid, CLOUDINARY_API_KEY: cloud.CLOUDINARY_API_KEY })).toThrow(
        /deben definirse juntas/,
      );
      expect(() =>
        loadEnv({
          ...valid,
          CLOUDINARY_CLOUD_NAME: cloud.CLOUDINARY_CLOUD_NAME,
          CLOUDINARY_API_KEY: cloud.CLOUDINARY_API_KEY,
        }),
      ).toThrow(/deben definirse juntas/);
      expect(() => loadEnv({ ...valid, ...cloud })).not.toThrow();
    });

    it("su secreto debe ser distinto de los demas secretos, sin imprimir el valor", () => {
      const clash = {
        ...valid,
        ...cloud,
        JWT_ACCESS_SECRET: cloud.CLOUDINARY_API_SECRET.padEnd(32, "z"),
      };
      expect(() => loadEnv({ ...clash, DATA_ENCRYPTION_KEY: "clave" })).not.toThrow();
      const same = cloud.CLOUDINARY_API_SECRET.padEnd(32, "z");
      const attempt = (): unknown =>
        loadEnv({ ...valid, ...cloud, CLOUDINARY_API_SECRET: same, JWT_ACCESS_SECRET: same });
      expect(attempt).toThrow(
        new RegExp(["JWT_ACCESS_SECRET", "CLOUDINARY_API_SECRET"].join(" = ")),
      );
      try {
        attempt();
      } catch (error) {
        expect((error as Error).message).not.toContain(same);
      }
    });

    it("requireSecurityEnv: con credenciales las entrega (con preset y presupuesto de verificacion)", () => {
      const withCloud = requireSecurityEnv(
        loadEnv({
          ...valid,
          ...secretsOnly,
          ...cloud,
          CLOUDINARY_API_BASE_URL: "http://127.0.0.1:9/cloudinary",
          CLOUDINARY_UPLOAD_PRESET: "preset-firmado",
          MEDIA_VERIFY_BUDGET_MS: "2500",
        }),
      );
      expect(withCloud.cloudinary).toEqual({
        cloudName: cloud.CLOUDINARY_CLOUD_NAME,
        apiKey: cloud.CLOUDINARY_API_KEY,
        apiSecret: cloud.CLOUDINARY_API_SECRET,
        apiBaseUrl: "http://127.0.0.1:9/cloudinary",
        uploadPreset: "preset-firmado",
        verifyBudgetMs: 2500,
      });
    });

    describe("almacen falso (M3-04b): solo NODE_ENV=test o MEDIA_STORAGE=fake, con base de loopback", () => {
      const remoteDb = "postgresql://u:p@db.ejemplo.com:5432/x";
      // Cloudinary y Turnstile se prueban por separado: aca Turnstile siempre esta resuelto con el falso explicito.
      const sec = { ...valid, ...secretsOnly, TURNSTILE_VERIFIER: "fake", MERCADOPAGO: "fake" };

      it("NODE_ENV=test con base local arranca con el falso (cloudinary undefined)", () => {
        expect(
          requireSecurityEnv(loadEnv({ ...sec, NODE_ENV: "test" })).cloudinary,
        ).toBeUndefined();
      });

      it("desarrollo sin claves y sin MEDIA_STORAGE=fake NO arranca (antes caia al falso en silencio)", () => {
        expect(() => requireSecurityEnv(loadEnv(sec))).toThrow(
          /CLOUDINARY_API_SECRET.*obligatorias para arrancar/,
        );
      });

      it("MEDIA_STORAGE=fake explicito con base local arranca con el falso, aunque haya claves", () => {
        expect(
          requireSecurityEnv(loadEnv({ ...sec, MEDIA_STORAGE: "fake" })).cloudinary,
        ).toBeUndefined();
        expect(
          requireSecurityEnv(loadEnv({ ...sec, ...cloud, MEDIA_STORAGE: "fake" })).cloudinary,
        ).toBeUndefined();
      });

      it("con una base que no es de loopback no hay almacen falso ni con NODE_ENV=test ni con MEDIA_STORAGE=fake", () => {
        for (const extra of [{ NODE_ENV: "test" }, { MEDIA_STORAGE: "fake" }]) {
          expect(() =>
            requireSecurityEnv(loadEnv({ ...sec, DATABASE_URL: remoteDb, ...extra })),
          ).toThrow(/obligatorias para arrancar/);
        }
      });

      it("en produccion MEDIA_STORAGE se rechaza (loadEnv) aunque haya claves", () => {
        expect(() => loadEnv({ ...prod, ...cloud, MEDIA_STORAGE: "fake" })).toThrow(
          /MEDIA_STORAGE.*produccion/,
        );
      });
    });

    describe("Turnstile (M5-02): clave real, o verificador falso solo con NODE_ENV=test o TURNSTILE_VERIFIER=fake y base local", () => {
      const remoteDb = "postgresql://u:p@db.ejemplo.com:5432/x";
      const base = { ...valid, ...secretsOnly, MEDIA_STORAGE: "fake", MERCADOPAGO: "fake" };
      const key = ["ts", "q".repeat(24)].join("-");
      // La cuenta de Cloudinary sola (sin la clave de Turnstile que `cloud` agrega para los casos de produccion).
      const cloudOnly = {
        CLOUDINARY_CLOUD_NAME: cloud.CLOUDINARY_CLOUD_NAME,
        CLOUDINARY_API_KEY: cloud.CLOUDINARY_API_KEY,
        CLOUDINARY_API_SECRET: cloud.CLOUDINARY_API_SECRET,
      };

      it("con clave la entrega; con TURNSTILE_VERIFIER=fake explicito usa el falso aunque haya clave", () => {
        expect(
          requireSecurityEnv(loadEnv({ ...base, TURNSTILE_SECRET_KEY: key })).turnstileSecret,
        ).toBe(key);
        expect(
          requireSecurityEnv(
            loadEnv({ ...base, TURNSTILE_SECRET_KEY: key, TURNSTILE_VERIFIER: "fake" }),
          ).turnstileSecret,
        ).toBeUndefined();
      });

      it("NODE_ENV=test con base local arranca con el falso", () => {
        expect(
          requireSecurityEnv(loadEnv({ ...base, NODE_ENV: "test" })).turnstileSecret,
        ).toBeUndefined();
      });

      it("desarrollo sin clave y sin TURNSTILE_VERIFIER=fake NO arranca (nombra la variable, no valores)", () => {
        expect(() => requireSecurityEnv(loadEnv(base))).toThrow(
          /TURNSTILE_SECRET_KEY.*obligatoria/,
        );
      });

      it("con una base que no es de loopback no hay verificador falso ni con NODE_ENV=test ni con TURNSTILE_VERIFIER=fake", () => {
        for (const extra of [{ NODE_ENV: "test" }, { TURNSTILE_VERIFIER: "fake" }]) {
          expect(() =>
            requireSecurityEnv(
              loadEnv({ ...valid, ...secretsOnly, ...cloudOnly, DATABASE_URL: remoteDb, ...extra }),
            ),
          ).toThrow(/TURNSTILE_SECRET_KEY.*obligatoria/);
        }
      });

      it("en produccion el falso nunca se admite (arrancar sin la clave real, o con TURNSTILE_VERIFIER, falla)", () => {
        const real = {
          ...prod,
          ...cloudOnly,
          MP_ACCESS_TOKEN: cloud.MP_ACCESS_TOKEN,
          MP_WEBHOOK_SECRET: cloud.MP_WEBHOOK_SECRET,
          MP_NOTIFICATION_URL: cloud.MP_NOTIFICATION_URL,
        };
        expect(() => requireSecurityEnv(loadEnv(real))).toThrow(
          /TURNSTILE_SECRET_KEY.*obligatoria/,
        );
        expect(() => requireSecurityEnv(loadEnv({ ...real, TURNSTILE_VERIFIER: "fake" }))).toThrow(
          /TURNSTILE_SECRET_KEY.*obligatoria/,
        );
        expect(() =>
          requireSecurityEnv(
            loadEnv({ ...real, TURNSTILE_VERIFIER: "fake", TURNSTILE_SECRET_KEY: key }),
          ),
        ).toThrow(/TURNSTILE_SECRET_KEY.*obligatoria/);
        expect(
          requireSecurityEnv(loadEnv({ ...real, TURNSTILE_SECRET_KEY: key })).turnstileSecret,
        ).toBe(key);
      });

      it("la clave de Turnstile debe ser distinta de los demas secretos", () => {
        expect(() =>
          loadEnv({ ...base, TURNSTILE_SECRET_KEY: secretsOnly.JWT_ACCESS_SECRET }),
        ).toThrow(/distintos entre si/);
      });
    });

    it("en produccion las URLs de Cloudinary deben ser https y de un host *.cloudinary.com", () => {
      const ok = { ...prod, ...cloud };
      expect(() =>
        loadEnv({
          ...ok,
          CLOUDINARY_API_BASE_URL: "https://api.cloudinary.com",
          CLOUDINARY_DELIVERY_BASE_URL: "https://res.cloudinary.com",
        }),
      ).not.toThrow();
      for (const bad of [
        "http://api.cloudinary.com",
        "https://api.cloudinary.com.evil.example",
        "https://evilcloudinary.com",
        "https://cloudinary.com.example/x",
        "https://u:p@api.cloudinary.com",
        "https://api.cloudinary.com:8443",
        "https://127.0.0.1",
        "ftp://api.cloudinary.com",
      ]) {
        expect(() => loadEnv({ ...ok, CLOUDINARY_API_BASE_URL: bad }), bad).toThrow(
          /CLOUDINARY_API_BASE_URL.*https/,
        );
        expect(() => loadEnv({ ...ok, CLOUDINARY_DELIVERY_BASE_URL: bad }), bad).toThrow(
          /CLOUDINARY_DELIVERY_BASE_URL.*https/,
        );
      }
      // Fuera de produccion apuntar al servidor de fakes sigue siendo valido.
      expect(() =>
        loadEnv({
          ...valid,
          ...cloud,
          CLOUDINARY_API_BASE_URL: "http://127.0.0.1:4000/cloudinary",
        }),
      ).not.toThrow();
    });

    it("limites nuevos: concurrencia, presupuesto y cuota global se validan", () => {
      expect(
        loadEnv({
          ...valid,
          MEDIA_VERIFY_CONCURRENCY: "2",
          MEDIA_VERIFY_BUDGET_MS: "1500",
          MEDIA_GLOBAL_RATE_LIMIT_PER_HOUR: "100",
        }),
      ).toMatchObject({
        MEDIA_VERIFY_CONCURRENCY: 2,
        MEDIA_VERIFY_BUDGET_MS: 1500,
        MEDIA_GLOBAL_RATE_LIMIT_PER_HOUR: 100,
      });
      for (const bad of [
        { MEDIA_VERIFY_CONCURRENCY: "0" },
        { MEDIA_VERIFY_CONCURRENCY: "33" },
        { MEDIA_VERIFY_BUDGET_MS: "100" },
        { MEDIA_VERIFY_BUDGET_MS: "20000" },
        { MEDIA_GLOBAL_RATE_LIMIT_PER_HOUR: "0" },
      ]) {
        expect(() => loadEnv({ ...valid, ...bad })).toThrow(Object.keys(bad)[0]!);
      }
    });

    it("el tope de medios por inmueble se acota al maximo del contrato", () => {
      expect(loadEnv({ ...valid, MEDIA_MAX_PER_PROPERTY: "30" }).MEDIA_MAX_PER_PROPERTY).toBe(30);
      for (const bad of ["0", "61"]) {
        expect(() => loadEnv({ ...valid, MEDIA_MAX_PER_PROPERTY: bad })).toThrow(
          /MEDIA_MAX_PER_PROPERTY/,
        );
      }
    });
  });

  it("catalogo: los limites y umbrales son configurables y se validan", () => {
    const env = loadEnv({
      ...valid,
      CATALOG_MAX_PENDING_PER_TENANT: "5",
      CATALOG_SEARCH_MIN_SIMILARITY: "0.45",
    });
    expect(env).toMatchObject({
      CATALOG_MAX_PENDING_PER_TENANT: 5,
      CATALOG_SEARCH_MIN_SIMILARITY: 0.45,
    });
    for (const bad of [
      { CATALOG_MAX_PENDING_PER_TENANT: "0" },
      { CATALOG_NEIGHBORHOOD_RATE_LIMIT_USER_PER_HOUR: "0" },
      { CATALOG_SEARCH_MIN_SIMILARITY: "0.05" },
      { CATALOG_SEARCH_MIN_WORD_SIMILARITY: "1.5" },
    ]) {
      expect(() => loadEnv({ ...valid, ...bad })).toThrow(Object.keys(bad)[0]!);
    }
  });

  it("produccion: TRUST_PROXY_HOPS es obligatoria, explicita y >= 1 (hay un proxy delante)", () => {
    const prod = {
      ...valid,
      NODE_ENV: "production",
      RATE_LIMIT_HASH_SALT: "x".repeat(16),
      JWT_ACCESS_SECRET: "j".repeat(32),
      DATA_ENCRYPTION_KEY: "clave",
      SITE_PREVIEW_SECRET: previewSecret,
      SMARTPROP_SERVER_SECRET: serverSecret,
      PUBLIC_LOCATION_SECRET: locationSecret,
      ...cloudProd,
    };
    expect(() => loadEnv(prod)).toThrow(/TRUST_PROXY_HOPS.*obligatoria en produccion/);
    expect(() => loadEnv({ ...prod, TRUST_PROXY_HOPS: "" })).toThrow(/TRUST_PROXY_HOPS/);
    expect(() => loadEnv({ ...prod, TRUST_PROXY_HOPS: "  " })).toThrow(/TRUST_PROXY_HOPS/);
    expect(() => loadEnv({ ...prod, TRUST_PROXY_HOPS: "0" })).toThrow(/TRUST_PROXY_HOPS.*>= 1/);
    expect(loadEnv({ ...prod, TRUST_PROXY_HOPS: "1" }).TRUST_PROXY_HOPS).toBe(1);
    expect(loadEnv({ ...prod, TRUST_PROXY_HOPS: "2" }).TRUST_PROXY_HOPS).toBe(2);
    // Fuera de produccion sigue siendo opcional (default 0).
    expect(loadEnv(valid).TRUST_PROXY_HOPS).toBe(0);
    expect(loadEnv({ ...valid, NODE_ENV: "test", TRUST_PROXY_HOPS: "0" }).TRUST_PROXY_HOPS).toBe(0);
  });

  it("SMARTPROP_SERVER_SECRET: >= 32 caracteres, obligatoria en produccion y distinta de los otros secretos", () => {
    const prod = {
      ...valid,
      NODE_ENV: "production",
      TRUST_PROXY_HOPS: "1",
      RATE_LIMIT_HASH_SALT: "x".repeat(16),
      PUBLIC_LOCATION_SECRET: locationSecret,
      ...secretsOnly,
      ...cloudProd,
    };
    expect(() => loadEnv(prod)).toThrow(/SMARTPROP_SERVER_SECRET.*obligatoria en produccion/);
    expect(() => loadEnv({ ...prod, SMARTPROP_SERVER_SECRET: "corta" })).toThrow(
      /SMARTPROP_SERVER_SECRET/,
    );
    expect(() => loadEnv({ ...prod, SMARTPROP_SERVER_SECRET_PREVIOUS: "corta" })).toThrow(
      /SMARTPROP_SERVER_SECRET_PREVIOUS/,
    );
    // Igual al secreto del JWT (o a su anterior): se rechaza, tambien la clave anterior del servidor.
    for (const clash of [
      { SMARTPROP_SERVER_SECRET: "j".repeat(32) },
      { SMARTPROP_SERVER_SECRET: serverSecret, SMARTPROP_SERVER_SECRET_PREVIOUS: "j".repeat(32) },
      { SMARTPROP_SERVER_SECRET: serverSecret, JWT_ACCESS_SECRET_PREVIOUS: serverSecret },
    ]) {
      expect(() => loadEnv({ ...prod, ...clash })).toThrow(/distintos entre si/);
    }
    const ok = loadEnv({
      ...prod,
      SMARTPROP_SERVER_SECRET: serverSecret,
      PUBLIC_LOCATION_SECRET: locationSecret,
      SMARTPROP_SERVER_SECRET_PREVIOUS: "pp".repeat(20),
    });
    expect(requireSecurityEnv(ok).smartpropServerSecrets).toEqual([serverSecret, "pp".repeat(20)]);
    // Fuera de produccion es opcional: sin ella los headers firmados se ignoran.
    const dev = requireSecurityEnv(
      loadEnv({
        ...valid,
        ...secretsOnly,
        MEDIA_STORAGE: "fake",
        TURNSTILE_VERIFIER: "fake",
        MERCADOPAGO: "fake",
      }),
    );
    expect(dev.smartpropServerSecrets).toEqual([]);
  });

  it("secretos distintos dos a dos, en cualquier entorno, sin imprimir los valores", () => {
    const a = "a".repeat(32);
    const b = "b".repeat(32);
    const c = "c".repeat(32);
    const d = "d".repeat(32);
    const e = "e".repeat(32);
    const f = "f".repeat(32);
    const g = "g".repeat(32);
    const salt = "s".repeat(16);
    const distinct = {
      ...valid,
      JWT_ACCESS_SECRET: a,
      JWT_ACCESS_SECRET_PREVIOUS: b,
      DATA_ENCRYPTION_KEY: c,
      DATA_ENCRYPTION_KEY_PREVIOUS: d,
      RATE_LIMIT_HASH_SALT: salt,
      SMARTPROP_SERVER_SECRET: e,
      SMARTPROP_SERVER_SECRET_PREVIOUS: f,
      PUBLIC_LOCATION_SECRET: g,
    };
    expect(() => loadEnv(distinct)).not.toThrow();
    // [valores que se pisan, variable que aparece primero en el error, variable repetida]
    const clashes: Array<[Record<string, string>, string, string]> = [
      [{ DATA_ENCRYPTION_KEY: a }, "JWT_ACCESS_SECRET", "DATA_ENCRYPTION_KEY"],
      [{ JWT_ACCESS_SECRET_PREVIOUS: a }, "JWT_ACCESS_SECRET", "JWT_ACCESS_SECRET_PREVIOUS"],
      [{ DATA_ENCRYPTION_KEY_PREVIOUS: c }, "DATA_ENCRYPTION_KEY", "DATA_ENCRYPTION_KEY_PREVIOUS"],
      [
        { SMARTPROP_SERVER_SECRET_PREVIOUS: e },
        "SMARTPROP_SERVER_SECRET",
        "SMARTPROP_SERVER_SECRET_PREVIOUS",
      ],
      [{ SMARTPROP_SERVER_SECRET: d }, "DATA_ENCRYPTION_KEY_PREVIOUS", "SMARTPROP_SERVER_SECRET"],
      [{ PUBLIC_LOCATION_SECRET: c }, "DATA_ENCRYPTION_KEY", "PUBLIC_LOCATION_SECRET"],
    ];
    for (const [override, first, second] of clashes) {
      const pattern = new RegExp(`${first} = ${second}`);
      for (const nodeEnv of ["development", "test", "production"]) {
        const attempt = (): unknown =>
          loadEnv({ ...distinct, ...override, NODE_ENV: nodeEnv, TRUST_PROXY_HOPS: "1" });
        expect(attempt).toThrow(EnvError);
        expect(attempt).toThrow(pattern);
        try {
          attempt();
        } catch (error) {
          const message = (error as Error).message;
          for (const secret of [a, b, c, d, e, f, g, salt]) {
            expect(message).not.toContain(secret);
          }
        }
      }
    }
  });

  it("PUBLIC_LOCATION_SECRET: >= 32 bytes, obligatoria en produccion; fuera de produccion falta = efimera", () => {
    const prod = {
      ...valid,
      NODE_ENV: "production",
      TRUST_PROXY_HOPS: "1",
      RATE_LIMIT_HASH_SALT: "x".repeat(16),
      SMARTPROP_SERVER_SECRET: serverSecret,
      ...secretsOnly,
      ...cloudProd,
    };
    expect(() => loadEnv(prod)).toThrow(/PUBLIC_LOCATION_SECRET.*obligatoria en produccion/);
    expect(() => loadEnv({ ...prod, PUBLIC_LOCATION_SECRET: "corta" })).toThrow(
      /PUBLIC_LOCATION_SECRET.*32 bytes/,
    );
    const ok = loadEnv({
      ...prod,
      PUBLIC_LOCATION_SECRET: locationSecret,
    });
    expect(requireSecurityEnv(ok).publicLocationSecret).toBe(locationSecret);
    const dev = requireSecurityEnv(
      loadEnv({
        ...valid,
        ...secretsOnly,
        MEDIA_STORAGE: "fake",
        TURNSTILE_VERIFIER: "fake",
        MERCADOPAGO: "fake",
      }),
    );
    expect(Buffer.byteLength(dev.publicLocationSecret)).toBeGreaterThanOrEqual(32);
  });

  it("limites de la ingesta de metricas: sobreescribibles y validados", () => {
    expect(
      loadEnv({
        ...valid,
        METRICS_VISITOR_MAX_EVENTS_PER_MINUTE: "30",
        METRICS_DUPLICATE_WINDOW_MS: "5000",
      }),
    ).toMatchObject({
      METRICS_VISITOR_MAX_EVENTS_PER_MINUTE: 30,
      METRICS_DUPLICATE_WINDOW_MS: 5000,
    });
    expect(() => loadEnv({ ...valid, METRICS_VISITOR_MAX_EVENTS_PER_MINUTE: "0" })).toThrow();
    expect(() => loadEnv({ ...valid, METRICS_DUPLICATE_WINDOW_MS: "100" })).toThrow();
  });

  it("PASSWORD_HASH_MAX_QUEUE: por defecto 64, validado", () => {
    expect(loadEnv(valid).PASSWORD_HASH_MAX_QUEUE).toBe(64);
    expect(loadEnv({ ...valid, PASSWORD_HASH_MAX_QUEUE: "0" }).PASSWORD_HASH_MAX_QUEUE).toBe(0);
    expect(() => loadEnv({ ...valid, PASSWORD_HASH_MAX_QUEUE: "-1" })).toThrow(
      /PASSWORD_HASH_MAX_QUEUE/,
    );
  });

  it("limites nuevos (M1, M2, M4, M7): sobreescribibles y validados", () => {
    const env = loadEnv({
      ...valid,
      REFRESH_REUSE_GRACE_SECONDS: "20",
      TWO_FACTOR_CHALLENGE_TTL_SECONDS: "120",
      TWO_FACTOR_LOCK_FIRST_MS: "5000",
      TWO_FACTOR_LOCK_REPEAT_MS: "9000",
      PASSWORD_HASH_CONCURRENCY: "2",
      INVITE_RATE_LIMIT_TENANT_PER_HOUR: "5",
      INVITE_RATE_LIMIT_USER_PER_HOUR: "3",
      MAX_PENDING_INVITATIONS: "10",
    });
    expect(env).toMatchObject({
      REFRESH_REUSE_GRACE_SECONDS: 20,
      TWO_FACTOR_CHALLENGE_TTL_SECONDS: 120,
      TWO_FACTOR_LOCK_FIRST_MS: 5000,
      TWO_FACTOR_LOCK_REPEAT_MS: 9000,
      PASSWORD_HASH_CONCURRENCY: 2,
      INVITE_RATE_LIMIT_TENANT_PER_HOUR: 5,
      INVITE_RATE_LIMIT_USER_PER_HOUR: 3,
      MAX_PENDING_INVITATIONS: 10,
    });
    for (const bad of [
      { REFRESH_REUSE_GRACE_SECONDS: "61" },
      { TWO_FACTOR_CHALLENGE_TTL_SECONDS: "30" },
      { TWO_FACTOR_CHALLENGE_TTL_SECONDS: "601" },
      { TWO_FACTOR_LOCK_FIRST_MS: "999" },
      { TWO_FACTOR_LOCK_REPEAT_MS: "0" },
      { PASSWORD_HASH_CONCURRENCY: "0" },
      { MAX_PENDING_INVITATIONS: "0" },
    ]) {
      expect(() => loadEnv({ ...valid, ...bad })).toThrow(Object.keys(bad)[0]!);
    }
  });

  it("TRUST_PROXY_HOPS es un numero exacto de saltos: rechaza true, negativos y valores enormes", () => {
    expect(loadEnv({ ...valid, TRUST_PROXY_HOPS: "2" }).TRUST_PROXY_HOPS).toBe(2);
    for (const bad of ["true", "-1", "11", "1.5", "abc"]) {
      expect(() => loadEnv({ ...valid, TRUST_PROXY_HOPS: bad })).toThrow(/TRUST_PROXY_HOPS/);
    }
  });

  it("secretos de JWT y cifrado: validados; obligatorios en produccion", () => {
    const base = {
      ...valid,
      RATE_LIMIT_HASH_SALT: "sal-de-prueba-0123456789",
      TRUST_PROXY_HOPS: "1",
      SMARTPROP_SERVER_SECRET: serverSecret,
      PUBLIC_LOCATION_SECRET: locationSecret,
    };
    expect(() => loadEnv({ ...valid, JWT_ACCESS_SECRET: "corto" })).toThrow(/JWT_ACCESS_SECRET/);
    expect(() => loadEnv({ ...valid, JWT_ACCESS_TTL_SECONDS: "901" })).toThrow(
      /JWT_ACCESS_TTL_SECONDS/,
    );
    expect(() => loadEnv({ ...base, NODE_ENV: "production" })).toThrow(/JWT_ACCESS_SECRET/);
    expect(() =>
      loadEnv({ ...base, NODE_ENV: "production", JWT_ACCESS_SECRET: "x".repeat(32) }),
    ).toThrow(/DATA_ENCRYPTION_KEY/);
  });

  describe("secretos efimeros (solo pruebas)", () => {
    const ephemeral = { ...valid, NODE_ENV: "test", ALLOW_EPHEMERAL_SECRETS: "1" };

    it("con NODE_ENV=test + ALLOW_EPHEMERAL_SECRETS=1 + base de loopback genera secretos validos", () => {
      const first = requireSecurityEnv(loadEnv(ephemeral));
      const second = requireSecurityEnv(loadEnv(ephemeral));
      expect(first.jwtAccessSecrets[0]!.length).toBeGreaterThanOrEqual(32);
      expect(Buffer.from(first.encryptionKeys[0]!, "base64")).toHaveLength(32);
      expect(first.jwtAccessSecrets).not.toEqual(second.jwtAccessSecrets);
    });

    it("NODE_ENV=test solo NO alcanza: hace falta la variable explicita", () => {
      expect(() => requireSecurityEnv(loadEnv({ ...valid, NODE_ENV: "test" }))).toThrow(
        /JWT_ACCESS_SECRET/,
      );
      expect(() =>
        requireSecurityEnv(loadEnv({ ...ephemeral, ALLOW_EPHEMERAL_SECRETS: "0" })),
      ).toThrow(/JWT_ACCESS_SECRET/);
      expect(() => loadEnv({ ...ephemeral, ALLOW_EPHEMERAL_SECRETS: "si" })).toThrow(
        /ALLOW_EPHEMERAL_SECRETS/,
      );
    });

    it("la variable sola tampoco alcanza fuera de NODE_ENV=test", () => {
      for (const nodeEnv of ["development", "production"]) {
        const env = loadEnv({
          ...ephemeral,
          SITE_PREVIEW_SECRET: previewSecret,
          NODE_ENV: nodeEnv,
          TRUST_PROXY_HOPS: "1",
          SMARTPROP_SERVER_SECRET: serverSecret,
          PUBLIC_LOCATION_SECRET: locationSecret,
          RATE_LIMIT_HASH_SALT: "x".repeat(16),
          JWT_ACCESS_SECRET: nodeEnv === "production" ? "j".repeat(32) : undefined,
          DATA_ENCRYPTION_KEY: nodeEnv === "production" ? "clave" : undefined,
          ...(nodeEnv === "production" ? cloudProd : {}),
        });
        if (nodeEnv === "development") {
          expect(() => requireSecurityEnv(env)).toThrow(/JWT_ACCESS_SECRET/);
        } else {
          // Con secretos reales explicitos se usan esos, nunca efimeros.
          expect(requireSecurityEnv(env).jwtAccessSecrets).toEqual(["j".repeat(32)]);
        }
      }
    });

    it("se niega si la base no es de loopback", () => {
      for (const host of ["db.railway.internal", "10.0.0.5", "203.0.113.7", "example.com"]) {
        const url = `postgresql://u:p@${host}:5432/x`;
        expect(
          () => requireSecurityEnv(loadEnv({ ...ephemeral, DATABASE_URL: url })),
          host,
        ).toThrow(/JWT_ACCESS_SECRET/);
      }
      for (const host of ["localhost", "127.0.0.1", "127.1.2.3", "[::1]"]) {
        const url = `postgresql://u:p@${host}:5432/x`;
        expect(
          () => requireSecurityEnv(loadEnv({ ...ephemeral, DATABASE_URL: url })),
          host,
        ).not.toThrow();
      }
    });

    it("isLoopbackDatabaseUrl: trampas de host", () => {
      expect(isLoopbackDatabaseUrl("postgresql://u:p@localhost.evil.com:5432/x")).toBe(false);
      expect(isLoopbackDatabaseUrl("postgresql://localhost@evil.com:5432/x")).toBe(false);
      expect(isLoopbackDatabaseUrl("postgresql://u:p@127.0.0.1.evil.com/x")).toBe(false);
      expect(isLoopbackDatabaseUrl("no es una url")).toBe(false);
    });

    it("isLoopbackDatabaseUrl: `host` / `hostaddr` en la URL reemplazan al host real (pg) y la invalidan", () => {
      expect(isLoopbackDatabaseUrl("postgresql://u:p@localhost:5432/x")).toBe(true);
      expect(isLoopbackDatabaseUrl("postgresql://u:p@localhost:5432/x?sslmode=disable")).toBe(true);
      for (const query of [
        "host=db.ejemplo.com",
        "hostaddr=203.0.113.7",
        "HOST=db.ejemplo.com",
        "sslmode=disable&hostaddr=203.0.113.7",
        "host=/var/run/postgresql",
      ]) {
        expect(isLoopbackDatabaseUrl(`postgresql://u:p@localhost:5432/x?${query}`), query).toBe(
          false,
        );
      }
      // Y por eso los secretos efimeros no se habilitan con una URL asi.
      const url = "postgresql://u:p@127.0.0.1:5432/x?host=db.ejemplo.com";
      const env = loadEnv({
        ...valid,
        NODE_ENV: "test",
        ALLOW_EPHEMERAL_SECRETS: "1",
        DATABASE_URL: url,
      });
      expect(() => requireSecurityEnv(env)).toThrow(/JWT_ACCESS_SECRET/);
    });
  });

  it("requireSecurityEnv exige ambos secretos y ordena actual primero, anterior despues", () => {
    expect(() => requireSecurityEnv(loadEnv(valid))).toThrow(
      /JWT_ACCESS_SECRET, DATA_ENCRYPTION_KEY/,
    );
    const env = loadEnv({
      ...valid,
      JWT_ACCESS_SECRET: "a".repeat(32),
      JWT_ACCESS_SECRET_PREVIOUS: "b".repeat(32),
      DATA_ENCRYPTION_KEY: "clave-actual",
      SITE_PREVIEW_SECRET: previewSecret,
      MEDIA_STORAGE: "fake",
      TURNSTILE_VERIFIER: "fake",
      MERCADOPAGO: "fake",
    });
    expect(requireSecurityEnv(env)).toMatchObject({
      jwtAccessSecrets: ["a".repeat(32), "b".repeat(32)],
      encryptionKeys: ["clave-actual"],
      smartpropServerSecrets: [],
    });
  });

  it("separa CORS_ORIGINS por coma", () => {
    const env = loadEnv({ ...valid, CORS_ORIGINS: "http://a.test, https://b.test" });
    expect(env.CORS_ORIGINS).toEqual(["http://a.test", "https://b.test"]);
  });

  it("falla con mensaje claro si NODE_ENV es invalido", () => {
    expect(() => loadEnv({ ...valid, NODE_ENV: "staging" })).toThrow(EnvError);
    expect(() => loadEnv({ ...valid, NODE_ENV: "staging" })).toThrow(/NODE_ENV/);
  });

  it("falla si falta PORT o no es un puerto", () => {
    expect(() => loadEnv({ NODE_ENV: "test", DATABASE_URL: dbUrl })).toThrow(/PORT/);
    expect(() => loadEnv({ ...valid, PORT: "99999" })).toThrow(/PORT/);
  });

  it("falla si LOG_LEVEL o un origen CORS son invalidos", () => {
    expect(() => loadEnv({ ...valid, LOG_LEVEL: "loud" })).toThrow(/LOG_LEVEL/);
    expect(() => loadEnv({ ...valid, CORS_ORIGINS: "no-es-url" })).toThrow(/CORS_ORIGINS/);
  });

  it("exige DATABASE_URL y que sea una URL de Postgres", () => {
    expect(() => loadEnv({ NODE_ENV: "test", PORT: "3001" })).toThrow(/DATABASE_URL/);
    expect(() => loadEnv({ ...valid, DATABASE_URL: "mysql://x/y" })).toThrow(/DATABASE_URL/);
  });

  it("limites de rate limit: sobreescribibles y validados; la sal es obligatoria solo en produccion", () => {
    const env = loadEnv({
      ...valid,
      LOGIN_RATE_LIMIT_MAX: "5",
      LOGIN_RATE_LIMIT_WINDOW_MS: "60000",
    });
    expect(env.LOGIN_RATE_LIMIT_MAX).toBe(5);
    expect(env.LOGIN_RATE_LIMIT_WINDOW_MS).toBe(60_000);
    expect(() => loadEnv({ ...valid, LOGIN_RATE_LIMIT_MAX: "0" })).toThrow(/LOGIN_RATE_LIMIT_MAX/);
    expect(() => loadEnv({ ...valid, RATE_LIMIT_HASH_SALT: "corta" })).toThrow(
      /RATE_LIMIT_HASH_SALT/,
    );
    expect(() =>
      loadEnv({
        ...valid,
        NODE_ENV: "production",
        TRUST_PROXY_HOPS: "1",
        SMARTPROP_SERVER_SECRET: serverSecret,
        PUBLIC_LOCATION_SECRET: locationSecret,
      }),
    ).toThrow(/RATE_LIMIT_HASH_SALT/);
    const prod = loadEnv({
      ...valid,
      NODE_ENV: "production",
      TRUST_PROXY_HOPS: "2",
      SMARTPROP_SERVER_SECRET: serverSecret,
      SITE_PREVIEW_SECRET: previewSecret,
      PUBLIC_LOCATION_SECRET: locationSecret,
      RATE_LIMIT_HASH_SALT: "x".repeat(16),
      JWT_ACCESS_SECRET: "j".repeat(32),
      DATA_ENCRYPTION_KEY: "clave",
      ...cloudProd,
    });
    expect(prod.RATE_LIMIT_HASH_SALT).toHaveLength(16);
  });

  it("MIGRATOR_DATABASE_URL es opcional pero se valida si viene", () => {
    expect(loadEnv({ ...valid, MIGRATOR_DATABASE_URL: dbUrl }).MIGRATOR_DATABASE_URL).toBe(dbUrl);
    expect(() => loadEnv({ ...valid, MIGRATOR_DATABASE_URL: "nope" })).toThrow(
      /MIGRATOR_DATABASE_URL/,
    );
  });
});

describe("loadMigratorEnv", () => {
  it("solo exige MIGRATOR_DATABASE_URL", () => {
    expect(loadMigratorEnv({ MIGRATOR_DATABASE_URL: dbUrl })).toEqual({
      MIGRATOR_DATABASE_URL: dbUrl,
    });
    expect(() => loadMigratorEnv({})).toThrow(/MIGRATOR_DATABASE_URL/);
  });
});

describe("loadBootstrapEnv", () => {
  const complete: Record<string, string> = {
    BOOTSTRAP_DATABASE_URL: dbUrl,
    MIGRATOR_DB_PASSWORD: "m".repeat(16),
    APP_DB_PASSWORD: "a".repeat(16),
    READONLY_DB_PASSWORD: "r".repeat(16),
  };

  it("parsea un entorno completo y aplica los timeouts por defecto", () => {
    expect(loadBootstrapEnv(complete)).toEqual({
      ...complete,
      APP_IDLE_IN_TX_TIMEOUT_MS: 30_000,
      APP_STATEMENT_TIMEOUT_MS: 15_000,
    });
  });

  it("los timeouts del rol app son configurables y se validan", () => {
    const env = loadBootstrapEnv({
      ...complete,
      APP_IDLE_IN_TX_TIMEOUT_MS: "45000",
      APP_STATEMENT_TIMEOUT_MS: "20000",
    });
    expect(env.APP_IDLE_IN_TX_TIMEOUT_MS).toBe(45_000);
    expect(env.APP_STATEMENT_TIMEOUT_MS).toBe(20_000);
    expect(() => loadBootstrapEnv({ ...complete, APP_STATEMENT_TIMEOUT_MS: "0" })).toThrow(
      /APP_STATEMENT_TIMEOUT_MS/,
    );
  });

  it("exige la URL del superusuario y las tres claves", () => {
    for (const key of Object.keys(complete)) {
      const rest = Object.fromEntries(Object.entries(complete).filter(([name]) => name !== key));
      expect(() => loadBootstrapEnv(rest), key).toThrow(new RegExp(key));
    }
  });

  it("rechaza claves de menos de 16 caracteres", () => {
    expect(() => loadBootstrapEnv({ ...complete, APP_DB_PASSWORD: "corta" })).toThrow(
      /APP_DB_PASSWORD/,
    );
  });

  it("inventario: los limites de escritura son configurables y se validan", () => {
    const env = loadEnv({
      ...valid,
      INVENTORY_WRITE_RATE_LIMIT_TENANT_PER_MINUTE: "50",
      INVENTORY_WRITE_RATE_LIMIT_USER_PER_MINUTE: "10",
    });
    expect(env).toMatchObject({
      INVENTORY_WRITE_RATE_LIMIT_TENANT_PER_MINUTE: 50,
      INVENTORY_WRITE_RATE_LIMIT_USER_PER_MINUTE: 10,
    });
    for (const bad of [
      { INVENTORY_WRITE_RATE_LIMIT_TENANT_PER_MINUTE: "0" },
      { INVENTORY_WRITE_RATE_LIMIT_USER_PER_MINUTE: "1.5" },
    ]) {
      expect(() => loadEnv({ ...valid, ...bad })).toThrow(Object.keys(bad)[0]!);
    }
  });

  it("sitio publico: los limites de las rutas /public son configurables y se validan", () => {
    const env = loadEnv({
      ...valid,
      PUBLIC_RATE_LIMIT_IP_PER_MINUTE: "500",
      PUBLIC_RATE_LIMIT_TENANT_PER_MINUTE: "100",
      PUBLIC_HEAVY_RATE_LIMIT_IP_PER_MINUTE: "50",
      PUBLIC_HEAVY_RATE_LIMIT_TENANT_PER_MINUTE: "10",
    });
    expect(env).toMatchObject({
      PUBLIC_RATE_LIMIT_IP_PER_MINUTE: 500,
      PUBLIC_RATE_LIMIT_TENANT_PER_MINUTE: 100,
      PUBLIC_HEAVY_RATE_LIMIT_IP_PER_MINUTE: 50,
      PUBLIC_HEAVY_RATE_LIMIT_TENANT_PER_MINUTE: 10,
    });
    for (const bad of [
      { PUBLIC_RATE_LIMIT_IP_PER_MINUTE: "0" },
      { PUBLIC_RATE_LIMIT_TENANT_PER_MINUTE: "1.5" },
      { PUBLIC_HEAVY_RATE_LIMIT_TENANT_PER_MINUTE: "0" },
    ]) {
      expect(() => loadEnv({ ...valid, ...bad })).toThrow(Object.keys(bad)[0]!);
    }
  });

  it("SITE_PREVIEW_SECRET (M9-02): propia, >= 32 caracteres, obligatoria en produccion y fuera de tests, distinta de las demas", () => {
    const prod = {
      ...valid,
      NODE_ENV: "production",
      TRUST_PROXY_HOPS: "1",
      SMARTPROP_SERVER_SECRET: serverSecret,
      PUBLIC_LOCATION_SECRET: locationSecret,
      RATE_LIMIT_HASH_SALT: "s".repeat(16),
      ...secretsOnly,
      SITE_PREVIEW_SECRET: undefined,
      ...cloudProd,
    } as Record<string, string | undefined>;
    expect(() => loadEnv(prod)).toThrow(/SITE_PREVIEW_SECRET.*obligatoria en produccion/);
    expect(() => loadEnv({ ...prod, SITE_PREVIEW_SECRET: "corta" })).toThrow(/SITE_PREVIEW_SECRET/);
    expect(() => loadEnv({ ...prod, SITE_PREVIEW_SECRET: previewSecret })).not.toThrow();
    // No puede repetir otro secreto.
    expect(() => loadEnv({ ...prod, SITE_PREVIEW_SECRET: serverSecret })).toThrow(
      /SMARTPROP_SERVER_SECRET.{1,5}SITE_PREVIEW_SECRET/,
    );
    // Sin fallback: fuera de NODE_ENV=test no se arranca sin ella; en test se admite una efimera.
    const base = { ...valid, JWT_ACCESS_SECRET: "j".repeat(32), DATA_ENCRYPTION_KEY: "clave" };
    expect(() =>
      requireSecurityEnv(
        loadEnv({
          ...base,
          NODE_ENV: "development",
          MEDIA_STORAGE: "fake",
          TURNSTILE_VERIFIER: "fake",
          MERCADOPAGO: "fake",
        }),
      ),
    ).toThrow(/SITE_PREVIEW_SECRET.*obligatoria para arrancar/);
    expect(
      requireSecurityEnv(loadEnv({ ...base, NODE_ENV: "test" })).sitePreviewSecret.length,
    ).toBeGreaterThanOrEqual(32);
    expect(
      requireSecurityEnv(
        loadEnv({
          ...base,
          NODE_ENV: "development",
          MEDIA_STORAGE: "fake",
          TURNSTILE_VERIFIER: "fake",
          MERCADOPAGO: "fake",
          SITE_PREVIEW_SECRET: previewSecret,
        }),
      ).sitePreviewSecret,
    ).toBe(previewSecret);
  });
});

describe("loadEnv · Mercado Pago (M8-03): credenciales reales o cliente falso solo con NODE_ENV=test o MERCADOPAGO=fake y base local", () => {
  const remoteDb = "postgresql://u:p@db.ejemplo.com:5432/x";
  const base = { ...valid, ...secretsOnly, MEDIA_STORAGE: "fake", TURNSTILE_VERIFIER: "fake" };
  const token = cloudProd.MP_ACCESS_TOKEN;
  const secret = cloudProd.MP_WEBHOOK_SECRET;
  // Cloudinary y Turnstile reales (con base remota no hay falsos), sin Mercado Pago.
  const {
    MP_ACCESS_TOKEN: _t,
    MP_WEBHOOK_SECRET: _w,
    MP_NOTIFICATION_URL: _n,
    ...cloudWithoutMp
  } = cloudProd;
  const prod = {
    ...valid,
    ...secretsOnly,
    ...cloudProd,
    NODE_ENV: "production",
    TRUST_PROXY_HOPS: "1",
    SMARTPROP_SERVER_SECRET: serverSecret,
    PUBLIC_LOCATION_SECRET: locationSecret,
    RATE_LIMIT_HASH_SALT: "s".repeat(16),
  };

  it("con credenciales las entrega: token, secretos del webhook (vigente primero) y URL de retorno", () => {
    const mp = requireSecurityEnv(
      loadEnv({
        ...base,
        MP_ACCESS_TOKEN: token,
        MP_WEBHOOK_SECRET: secret,
        MP_WEBHOOK_SECRET_PREVIOUS: ["wh", "p".repeat(24)].join("-"),
        MP_API_BASE_URL: "http://127.0.0.1:9/mp",
        BILLING_BACK_URL: "https://smartbusiness.ar/smartprop/panel/billing",
        MP_NOTIFICATION_URL: "https://api.smartbusiness.ar/api/v1/webhooks/mercadopago",
      }),
    ).mercadoPago;
    expect(mp).toEqual({
      credentials: { accessToken: token, apiBaseUrl: "http://127.0.0.1:9/mp" },
      webhookSecrets: [secret, ["wh", "p".repeat(24)].join("-")],
      backUrl: "https://smartbusiness.ar/smartprop/panel/billing",
      notificationUrl: "https://api.smartbusiness.ar/api/v1/webhooks/mercadopago",
    });
  });

  it("MP_COLLECTOR_ID (opcional) viaja en las credenciales; debe ser numerico", () => {
    const mp = requireSecurityEnv(
      loadEnv({
        ...base,
        MP_ACCESS_TOKEN: token,
        MP_WEBHOOK_SECRET: secret,
        MP_COLLECTOR_ID: "5550001",
      }),
    ).mercadoPago;
    expect(mp.credentials).toEqual({ accessToken: token, collectorId: "5550001" });
    expect(() =>
      loadEnv({
        ...base,
        MP_ACCESS_TOKEN: token,
        MP_WEBHOOK_SECRET: secret,
        MP_COLLECTOR_ID: "abc",
      }),
    ).toThrow(/MP_COLLECTOR_ID/);
  });

  it("MERCADOPAGO=fake explicito usa el cliente falso aunque haya token, y conserva el secreto del webhook", () => {
    const mp = requireSecurityEnv(
      loadEnv({ ...base, MP_ACCESS_TOKEN: token, MP_WEBHOOK_SECRET: secret, MERCADOPAGO: "fake" }),
    ).mercadoPago;
    expect(mp.credentials).toBeUndefined();
    expect(mp.webhookSecrets).toEqual([secret]);
  });

  it("NODE_ENV=test con base local arranca con el falso; sin secreto del webhook no hay ninguno (el webhook rechaza todo)", () => {
    const mp = requireSecurityEnv(loadEnv({ ...base, NODE_ENV: "test" })).mercadoPago;
    expect(mp).toEqual({ credentials: undefined, webhookSecrets: [], backUrl: undefined });
  });

  it("desarrollo sin credenciales y sin MERCADOPAGO=fake NO arranca (nombra la variable, no valores)", () => {
    expect(() => requireSecurityEnv(loadEnv(base))).toThrow(/MP_ACCESS_TOKEN.*obligatoria/);
  });

  it("con una base que no es de loopback no hay cliente falso ni con NODE_ENV=test ni con MERCADOPAGO=fake", () => {
    for (const extra of [{ NODE_ENV: "test" }, { MERCADOPAGO: "fake" }]) {
      expect(() =>
        requireSecurityEnv(
          loadEnv({
            ...valid,
            ...secretsOnly,
            ...cloudWithoutMp,
            DATABASE_URL: remoteDb,
            ...extra,
          }),
        ),
      ).toThrow(/MP_ACCESS_TOKEN.*obligatoria/);
    }
  });

  it("en produccion exige el token y el secreto del webhook, y el falso nunca se admite", () => {
    expect(requireSecurityEnv(loadEnv(prod)).mercadoPago.webhookSecrets).toEqual([secret]);
    const { MP_ACCESS_TOKEN: _token, ...withoutToken } = prod;
    expect(() => requireSecurityEnv(loadEnv(withoutToken))).toThrow(/MP_ACCESS_TOKEN.*obligatoria/);
    const { MP_WEBHOOK_SECRET: _secret, ...withoutSecret } = prod;
    expect(() => requireSecurityEnv(loadEnv(withoutSecret))).toThrow(
      /MP_WEBHOOK_SECRET.*obligatoria/,
    );
    expect(() => loadEnv({ ...prod, MERCADOPAGO: "fake" })).toThrow(/MERCADOPAGO.*produccion/);
  });

  it("D43.8 · MP_NOTIFICATION_URL: obligatoria y https en produccion; opcional fuera de ella", () => {
    const { MP_NOTIFICATION_URL: _url, ...withoutUrl } = prod;
    expect(() => requireSecurityEnv(loadEnv(withoutUrl))).toThrow(
      /MP_NOTIFICATION_URL.*obligatoria/,
    );
    expect(() =>
      loadEnv({ ...prod, MP_NOTIFICATION_URL: "http://api.smartbusiness.ar/webhook" }),
    ).toThrow(/MP_NOTIFICATION_URL.*https/);
    expect(() => loadEnv({ ...prod, MP_NOTIFICATION_URL: "no es una url" })).toThrow(
      /MP_NOTIFICATION_URL/,
    );
    // Fuera de produccion no se exige y, sin ella, no se entrega.
    expect(
      requireSecurityEnv(loadEnv({ ...base, MERCADOPAGO: "fake" })).mercadoPago.notificationUrl,
    ).toBe(undefined);
    expect(
      requireSecurityEnv(
        loadEnv({
          ...base,
          MERCADOPAGO: "fake",
          MP_NOTIFICATION_URL: "https://api.smartbusiness.ar/api/v1/webhooks/mercadopago",
        }),
      ).mercadoPago.notificationUrl,
    ).toBe("https://api.smartbusiness.ar/api/v1/webhooks/mercadopago");
  });

  it("en produccion el token solo apunta a https://api.mercadopago.com y la URL de retorno es https", () => {
    for (const url of [
      "http://api.mercadopago.com",
      "https://evil.example.com",
      "https://api.mercadopago.com:8443",
      "https://api.mercadopago.com.evil.example.com",
    ]) {
      expect(() => loadEnv({ ...prod, MP_API_BASE_URL: url }), url).toThrow(/MP_API_BASE_URL/);
    }
    expect(() =>
      loadEnv({ ...prod, MP_API_BASE_URL: "https://api.mercadopago.com" }),
    ).not.toThrow();
    expect(() => loadEnv({ ...prod, BILLING_BACK_URL: "http://smartbusiness.ar/x" })).toThrow(
      /BILLING_BACK_URL.*https/,
    );
  });

  it("el token y los secretos deben ser distintos de los demas secretos (sin imprimir los valores) y el secreto no es corto", () => {
    const attempt = () => loadEnv({ ...base, MP_ACCESS_TOKEN: secretsOnly.JWT_ACCESS_SECRET });
    expect(attempt).toThrow(/distintos entre si/);
    try {
      attempt();
    } catch (error) {
      expect((error as Error).message).not.toContain(secretsOnly.JWT_ACCESS_SECRET);
    }
    expect(() => loadEnv({ ...base, MP_WEBHOOK_SECRET: "corto" })).toThrow(/MP_WEBHOOK_SECRET/);
    expect(() => loadEnv({ ...base, MP_WEBHOOK_SECRET: secret, MP_ACCESS_TOKEN: secret })).toThrow(
      /distintos entre si/,
    );
  });
});

describe("Inicio de sesion con Google (D28)", () => {
  /** Valores de prueba armados en runtime (no son credenciales reales). */
  const google = {
    GOOGLE_CLIENT_ID: "cliente-de-prueba.apps.googleusercontent.fake",
    GOOGLE_CLIENT_SECRET: ["gs", "g".repeat(20)].join("-"),
    GOOGLE_REDIRECT_URI: "https://api.example.test/api/v1/auth/google/callback",
    APP_BASE_URL: "https://smartbusiness.example",
  };
  const prod = {
    ...valid,
    NODE_ENV: "production",
    TRUST_PROXY_HOPS: "1",
    SMARTPROP_SERVER_SECRET: serverSecret,
    PUBLIC_LOCATION_SECRET: locationSecret,
    RATE_LIMIT_HASH_SALT: "s".repeat(16),
    ...secretsOnly,
    ...cloudProd,
  };
  const security = (env: Record<string, string>) =>
    requireSecurityEnv(loadEnv({ ...valid, NODE_ENV: "test", ...secretsOnly, ...env }));

  it("sin variables: apagado (ni error ni valores)", () => {
    expect(security({}).google).toBeUndefined();
  });

  it("con las tres variables y APP_BASE_URL: habilitado, con el ticket de 60 s por defecto", () => {
    expect(security(google).google).toEqual({
      clientId: google.GOOGLE_CLIENT_ID,
      clientSecret: google.GOOGLE_CLIENT_SECRET,
      redirectUri: google.GOOGLE_REDIRECT_URI,
      appBaseUrl: google.APP_BASE_URL,
      ticketTtlSeconds: 60,
    });
  });

  it("las tres juntas o ninguna; el error nombra variables y nunca valores", () => {
    for (const missing of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "GOOGLE_REDIRECT_URI"]) {
      const partial: Record<string, string> = { ...google };
      delete partial[missing];
      let message = "";
      try {
        loadEnv({ ...valid, ...partial });
      } catch (error) {
        message = (error as Error).message;
      }
      expect(message).toMatch(/deben definirse juntas/);
      expect(message).not.toContain(google.GOOGLE_CLIENT_SECRET);
    }
  });

  it("exige APP_BASE_URL (destino de la redireccion) y que sea un origen sin ruta", () => {
    const { APP_BASE_URL: _omit, ...withoutBase } = google;
    expect(() => loadEnv({ ...valid, ...withoutBase })).toThrow(/APP_BASE_URL.*obligatoria/);
    expect(() => loadEnv({ ...valid, ...google, APP_BASE_URL: "https://x.example/ruta" })).toThrow(
      /APP_BASE_URL/,
    );
  });

  it("el secreto de Google debe ser distinto de los demas", () => {
    expect(() =>
      loadEnv({
        ...valid,
        ...secretsOnly,
        ...google,
        GOOGLE_CLIENT_SECRET: secretsOnly.JWT_ACCESS_SECRET,
      }),
    ).toThrow(/distintos entre si/);
  });

  it("GOOGLE_OIDC_BASE_URL (proveedor falso) solo con Google configurado y nunca en produccion", () => {
    const fake = { GOOGLE_OIDC_BASE_URL: "http://127.0.0.1:7104/google" };
    expect(security({ ...google, ...fake }).google?.oidcBaseUrl).toBe(fake.GOOGLE_OIDC_BASE_URL);
    expect(() => loadEnv({ ...valid, ...fake })).toThrow(/GOOGLE_OIDC_BASE_URL/);
    expect(() => loadEnv({ ...prod, ...google, ...fake })).toThrow(
      /GOOGLE_OIDC_BASE_URL.*no se admite en produccion/,
    );
    expect(() => loadEnv({ ...prod, ...google })).not.toThrow();
  });

  it("en produccion el redirect URI y el origen del panel son https", () => {
    expect(() =>
      loadEnv({ ...prod, ...google, GOOGLE_REDIRECT_URI: "http://api.example.test/cb" }),
    ).toThrow(/GOOGLE_REDIRECT_URI.*https/);
    expect(() =>
      loadEnv({ ...prod, ...google, APP_BASE_URL: "http://smartbusiness.example" }),
    ).toThrow(/APP_BASE_URL.*https/);
  });

  it("la vida del ticket es configurable y acotada", () => {
    expect(security({ ...google, GOOGLE_TICKET_TTL_SECONDS: "120" }).google?.ticketTtlSeconds).toBe(
      120,
    );
    expect(() => loadEnv({ ...valid, ...google, GOOGLE_TICKET_TTL_SECONDS: "9999" })).toThrow(
      /GOOGLE_TICKET_TTL_SECONDS/,
    );
  });
});
