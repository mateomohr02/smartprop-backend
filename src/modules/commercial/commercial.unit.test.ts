import type { Request } from "express";
import { describe, expect, it } from "vitest";
import { inquiryStateCondition } from "../../db/repositories/commercial-inquiry.repository.js";
import { FakeClock } from "../../shared/clock/index.js";
import {
  CLIENT_IP_HEADERS,
  createClientIpResolver,
  createVerifiedClientIpResolver,
  signClientIp,
} from "../../shared/http/client-ip.js";
import { RouteDefinitionError, createRouteRegistry } from "../../shared/http/route-registry.js";
import {
  AdminAlertPayloadError,
  describeAdminAlert,
} from "../../worker/handlers/admin-alert.handler.js";
import { buildCommercialInquiryEmail } from "../../worker/handlers/email-content.js";
import { DEFAULT_COMMERCIAL_CONFIG, resolveCommercialConfig } from "./commercial.config.js";

// Clave de prueba armada en el momento (no es un secreto real; el escaner de secretos no la confunde con uno).
const SECRET = "k".repeat(16) + "-unit-" + "z".repeat(16);
const ID = "4a3c9d2f-6e5b-4c7f-8b8d-2e3f4a5b6c7d";
const clock = new FakeClock("2026-11-14T12:00:00Z");
const nowSeconds = () => Math.floor(clock.now().getTime() / 1000);

const request = (headers: Record<string, string>, ip = "10.0.0.1"): Request =>
  ({ ip, get: (name: string) => headers[name.toLowerCase()] }) as unknown as Request;
const signed = (ip: string, secret = SECRET, ts = nowSeconds()) => ({
  [CLIENT_IP_HEADERS.ip]: ip,
  [CLIENT_IP_HEADERS.ts]: String(ts),
  [CLIENT_IP_HEADERS.sig]: signClientIp(secret, ip, ts),
});

describe("IP verificada del servidor de SmartProp (createVerifiedClientIpResolver)", () => {
  const verified = createVerifiedClientIpResolver({ secrets: [SECRET], clock });

  it("devuelve la IP solo con firma valida y vigente; en cualquier otro caso `undefined` (nunca req.ip)", () => {
    expect(verified(request(signed("203.0.113.9")))).toBe("203.0.113.9");
    expect(verified(request(signed("2001:db8::1")))).toBe("2001:db8::1");
    for (const headers of [
      {},
      signed("203.0.113.9", "o".repeat(40)),
      signed("203.0.113.9", SECRET, nowSeconds() - 3600),
      { ...signed("203.0.113.9"), [CLIENT_IP_HEADERS.ip]: "203.0.113.10" },
      signed("no-es-ip"),
      { ...signed("203.0.113.9"), [CLIENT_IP_HEADERS.sig]: "zz" },
      { ...signed("203.0.113.9"), [CLIENT_IP_HEADERS.ts]: "abc" },
    ]) {
      expect(verified(request(headers)), JSON.stringify(headers)).toBeUndefined();
    }
  });

  it("acepta la clave anterior (rotacion) y sin secretos nunca acepta nada", () => {
    const rotating = createVerifiedClientIpResolver({
      secrets: [SECRET, `${SECRET}-vieja`],
      clock,
    });
    expect(rotating(request(signed("203.0.113.9", `${SECRET}-vieja`)))).toBe("203.0.113.9");
    expect(
      createVerifiedClientIpResolver({ secrets: [], clock })(request(signed("203.0.113.9"))),
    ).toBeUndefined();
    expect(() => createVerifiedClientIpResolver({ secrets: ["corta"], clock })).toThrow();
  });

  it("el resolver de siempre (`createClientIpResolver`) sigue cayendo a req.ip", () => {
    const resolver = createClientIpResolver({ secrets: [SECRET], clock });
    expect(resolver(request(signed("203.0.113.9")))).toBe("203.0.113.9");
    expect(resolver(request({}, "10.0.0.1"))).toBe("10.0.0.1");
  });
});

describe("superficie `commercial` del registro de rutas", () => {
  const base = { method: "post", surface: "commercial", handler: () => undefined } as const;
  const limit = { scope: "x", limit: 5, windowMs: 3_600_000 };

  it("exige rate limit y una ruta bajo /api/v1/public/commercial-*", () => {
    const registry = createRouteRegistry();
    expect(() =>
      registry.defineRoute({ ...base, path: "/api/v1/public/commercial-inquiries" }),
    ).toThrow(RouteDefinitionError);
    expect(() =>
      registry.defineRoute({ ...base, path: "/api/v1/public/otra-cosa", rateLimit: limit }),
    ).toThrow(RouteDefinitionError);
    expect(() =>
      registry.defineRoute({ ...base, path: "/api/v1/panel-cosa", rateLimit: limit }),
    ).toThrow(RouteDefinitionError);
    registry.defineRoute({
      ...base,
      path: "/api/v1/public/commercial-inquiries",
      rateLimit: limit,
    });
    const [meta] = registry.list();
    expect(meta).toMatchObject({
      surface: "commercial",
      roles: [],
      rateLimited: true,
      tenantRateLimited: false,
      subscription: "none",
    });
  });

  it("no admite recurso, feature ni limite por tenant (no hay tenant)", () => {
    const registry = createRouteRegistry();
    expect(() =>
      registry.defineRoute({
        ...base,
        path: "/api/v1/public/commercial-inquiries",
        rateLimit: limit,
        tenantRateLimit: { limit: 1, windowMs: 1000 },
      }),
    ).toThrow(RouteDefinitionError);
    expect(() =>
      registry.defineRoute({
        ...base,
        path: "/api/v1/public/commercial-inquiries",
        rateLimit: limit,
        feature: "blog",
      }),
    ).toThrow(RouteDefinitionError);
  });

  it("montarla sin el verificador del servidor falla al arrancar (no queda una ruta abierta)", () => {
    const registry = createRouteRegistry();
    registry.defineRoute({
      ...base,
      path: "/api/v1/public/commercial-inquiries",
      rateLimit: limit,
    });
    expect(() =>
      registry.buildRouter({ featureGate: { isEnabled: () => Promise.resolve(false) } }),
    ).toThrow(/verifySmartpropServer|rate limiter/);
  });
});

describe("aviso al equipo (admin_alert de consulta comercial)", () => {
  it("clasifica `{ template, inquiryId }` de un job GLOBAL y expone solo el id", () => {
    expect(describeAdminAlert({ template: "commercial_inquiry_new", inquiryId: ID }, null)).toEqual(
      {
        alert: "commercial_inquiry.new",
        ids: { inquiryId: ID },
      },
    );
  });

  it("rechaza un job de tenant, claves de mas, datos personales, un id invalido y otra plantilla", () => {
    for (const [payload, tenant] of [
      [{ template: "commercial_inquiry_new", inquiryId: ID }, ID],
      [{ template: "commercial_inquiry_new", inquiryId: ID, tenantId: ID }, null],
      [{ template: "commercial_inquiry_new", inquiryId: ID, email: "a@example.com" }, null],
      [{ template: "commercial_inquiry_new", inquiryId: ID, message: "hola" }, null],
      [{ template: "commercial_inquiry_new", inquiryId: "no-uuid" }, null],
      [{ template: "otra", inquiryId: ID }, null],
    ] as const) {
      expect(() => describeAdminAlert({ ...payload }, tenant), JSON.stringify(payload)).toThrow(
        AdminAlertPayloadError,
      );
    }
  });
});

describe("buildCommercialInquiryEmail (texto plano, neutralizado)", () => {
  const input = {
    inquiryId: ID,
    name: "Ana <b>Gómez</b>",
    email: "ana@example.com",
    phone: "+54 9 343 400 0001",
    message:
      "<script>alert(1)</script>\nVisitá https://phishing.example/x o escribí a mailto:x@y.com",
  };

  it("el asunto es fijo, los angulos y los enlaces del texto de la persona se neutralizan y no hay HTML", () => {
    const mail = buildCommercialInquiryEmail(input);
    expect(mail.subject).toBe("[SmartProp] Nueva consulta comercial");
    expect(mail.text).toContain("Ana ‹b›Gómez‹/b›");
    expect(mail.text).not.toMatch(/<[a-z/]/i);
    expect(mail.text).not.toContain("phishing.example");
    expect(mail.text).toContain("[enlace omitido]");
    expect(mail.text).toContain(`Consulta: ${ID}`);
    expect(mail.text).toContain("ana@example.com");
  });

  it("un email o telefono con forma rara no se muestra tal cual; sin datos (anonimizada) lo dice", () => {
    const odd = buildCommercialInquiryEmail({
      ...input,
      email: "a@b.c\nBcc: x@y.z",
      phone: "<img src=x>",
    });
    expect(odd.text).not.toContain("Bcc");
    expect(odd.text).not.toContain("<img");
    expect(odd.text.match(/no informado/g)).toHaveLength(2);
    const gone = buildCommercialInquiryEmail({
      inquiryId: ID,
      name: null,
      email: null,
      phone: null,
      message: null,
    });
    expect(gone.text).toContain("anonimizada");
    expect(gone.text).not.toContain("Nombre:");
  });
});

describe("listado y configuracion", () => {
  it("cada filtro de estado arma una condicion fija (nada del request se interpola)", () => {
    expect(inquiryStateCondition("open")).toBe(`"archivedAt" IS NULL`);
    expect(inquiryStateCondition("unread")).toContain(`"readAt" IS NULL`);
    expect(inquiryStateCondition("read")).toContain(`"readAt" IS NOT NULL`);
    expect(inquiryStateCondition("archived")).toBe(`"archivedAt" IS NOT NULL`);
    expect(inquiryStateCondition("all")).toBe("true");
  });

  it("5 envios por hora por IP como el contrato; tope por email propio", () => {
    expect(DEFAULT_COMMERCIAL_CONFIG.ipPerHour).toBe(5);
    expect(resolveCommercialConfig({ emailPerHour: 1 })).toEqual({
      ...DEFAULT_COMMERCIAL_CONFIG,
      emailPerHour: 1,
    });
    // Tope global del endpoint (M10-02): por hora y por dia, mayores que el de una IP.
    expect(DEFAULT_COMMERCIAL_CONFIG.globalPerHour).toBeGreaterThan(
      DEFAULT_COMMERCIAL_CONFIG.ipPerHour,
    );
    expect(DEFAULT_COMMERCIAL_CONFIG.globalPerDay).toBeGreaterThan(
      DEFAULT_COMMERCIAL_CONFIG.globalPerHour,
    );
  });
});
