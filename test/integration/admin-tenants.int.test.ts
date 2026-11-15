import {
  AdminTenantDetailResponseSchema,
  AdminTenantFeaturesResponseSchema,
  AdminTenantListResponseSchema,
  ApiErrorResponseSchema,
  CreateAdminTenantResponseSchema,
  DeploymentListResponseSchema,
  ONBOARDING_CHECKLIST_ITEMS,
  ONBOARDING_STEPS,
  OnboardingChecklistResponseSchema,
  OnboardingRunNullableResponseSchema,
  OnboardingRunResponseSchema,
  SMOKE_PROFILES,
  TenantHealthDtoSchema,
  apiSuccessSchema,
  buildSmokeResult,
  initialOnboardingSteps,
} from "@smartprop/shared";
import { randomUUID } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAdminWorld, type AdminWorld } from "../../test-utils/admin-world.js";
import { loginBody, parseSetCookies } from "../../test-utils/auth-harness.js";

const TENANTS = "/api/v1/admin/tenants";
const HealthEnvelope = apiSuccessSchema(TenantHealthDtoSchema);

/**
 * Backoffice de inmobiliarias (B1; M9-02, D1, D15, D20, L09). Postgres real con RLS (rol `app`), dos tenants + el
 * superadmin con 2FA real. Cada prueba verifica tambien que los datos del otro tenant no cambiaron y que el
 * `AuditLog` no lleva datos personales.
 */
interface ErrorBody {
  code?: string;
  message: string;
  errors?: Array<{ field?: string; message: string; code?: string }>;
}

describe("modulo admin · backoffice de inmobiliarias (B1)", () => {
  let w: AdminWorld;
  let a: string;
  let b: string;

  beforeAll(async () => {
    w = await startAdminWorld();
  }, 240_000);
  beforeEach(async () => {
    await w.signInRoot();
    a = w.h.seed.a.id;
    b = w.h.seed.b.id;
  });
  afterEach(async () => {
    await w.reset();
  });
  afterAll(async () => {
    await w?.close();
  });

  const get = (path: string, token = w.root) => request(w.app).get(path).set(w.as(token));
  const send = (method: "post" | "put" | "patch", path: string, body: unknown, token = w.root) => {
    const agent = request(w.app);
    return agent[method](path)
      .set(w.as(token))
      .send(body as object);
  };
  const errorOf = (res: request.Response): ErrorBody => {
    ApiErrorResponseSchema.parse(res.body);
    return res.body as ErrorBody;
  };
  const tenantRow = async (id: string) =>
    (await w.q(`SELECT * FROM "Tenant" WHERE "id" = $1`, [id]))[0]!;
  const auditOf = (action: string) =>
    w.q(`SELECT * FROM "AuditLog" WHERE "action" = $1 ORDER BY "createdAt"`, [action]);

  const newTenant = {
    slug: "nueva-inmo",
    timezone: "America/Argentina/Cordoba",
    domain: "nuevainmo.com.ar",
    legalName: "Inmobiliaria Nueva SRL",
  };
  async function createTenant(body: object = newTenant): Promise<string> {
    const res = await send("post", TENANTS, body);
    expect(res.status, JSON.stringify(res.body)).toBe(201);
    return CreateAdminTenantResponseSchema.parse(res.body).data.id;
  }

  /** Siembra lo que el script `onboard` y el superadmin dejan para poder activar (como el script: con `migrator`). */
  async function completeOnboarding(tenantId: string): Promise<void> {
    const done = new Date("2026-11-11T11:00:00Z").toISOString();
    const steps = Object.fromEntries(
      ONBOARDING_STEPS.map((step) => [
        step,
        {
          status: "succeeded",
          attempts: 1,
          startedAt: done,
          finishedAt: done,
          resourceId: null,
          errorCode: null,
          errorMessage: null,
        },
      ]),
    );
    const smoke = buildSmokeResult(
      "onboarding",
      SMOKE_PROFILES.onboarding.map((check) => ({ check, passed: true })),
      new Date(done),
    );
    await w.q(
      `INSERT INTO "OnboardingRun" ("tenantId","steps","smoke") VALUES ($1,$2::jsonb,$3::jsonb)`,
      [tenantId, JSON.stringify(steps), JSON.stringify(smoke)],
    );
    for (const item of ONBOARDING_CHECKLIST_ITEMS) {
      await w.q(
        `INSERT INTO "OnboardingChecklistItem" ("tenantId","item","status","completedAt") VALUES ($1,$2,'done', now())`,
        [tenantId, item],
      );
    }
    await w.q(
      `UPDATE "Tenant" SET "emailFromAddress" = 'contacto@nuevainmo.com.ar', "emailDomainStatus" = 'verified' WHERE "id" = $1`,
      [tenantId],
    );
  }

  describe("acceso", () => {
    it("sin token 401; con el token de un tenant 403; el superadmin 200", async () => {
      expect((await request(w.app).get(TENANTS)).status).toBe(401);
      const owner = await request(w.app)
        .post("/api/v1/auth/login")
        .send(loginBody(w.h.passwords.ownerA));
      const token = parseSetCookies(owner).sp_access!.value;
      expect((await get(TENANTS, token)).status).toBe(403);
      expect((await get(TENANTS)).status).toBe(200);
    });
  });

  describe("lista y detalle", () => {
    it("lista los tenants con el contrato; filtra por estado, tanda y busqueda; pagina", async () => {
      const res = await get(TENANTS);
      expect(res.status).toBe(200);
      const list = AdminTenantListResponseSchema.parse(res.body).data;
      expect(list.total).toBe(2);
      expect(list.items.map((t) => t.slug).sort()).toEqual(["inmo-a", "inmo-b"]);
      const itemA = list.items.find((t) => t.slug === "inmo-a")!;
      expect(itemA).toMatchObject({
        status: "active",
        wave: 1,
        siteVersion: 1,
        deployedVersion: "abc1234",
        planSlug: null,
        name: "Inmobiliaria A de prueba",
      });

      await w.q(`UPDATE "Tenant" SET "status" = 'past_due' WHERE "id" = $1`, [b]);
      const past = AdminTenantListResponseSchema.parse(
        (await get(`${TENANTS}?status=past_due`)).body,
      ).data;
      expect(past.items.map((t) => t.id)).toEqual([b]);
      const byText = AdminTenantListResponseSchema.parse(
        (await get(`${TENANTS}?search=INMO-A`)).body,
      ).data;
      expect(byText.items.map((t) => t.id)).toEqual([a]);
      const byWave = AdminTenantListResponseSchema.parse(
        (await get(`${TENANTS}?wave=0`)).body,
      ).data;
      expect(byWave.total).toBe(0);
      const page = AdminTenantListResponseSchema.parse(
        (await get(`${TENANTS}?pageSize=1&page=2&sort=slug&order=asc`)).body,
      ).data;
      expect(page.items.map((t) => t.slug)).toEqual(["inmo-b"]);
      expect(page.totalPages).toBe(2);
      expect((await get(`${TENANTS}?sort=passwordHash`)).status).toBe(422);
    });

    it("filtra por plan usando el puerto de planes y muestra el plan en la lista", async () => {
      w.billing.setPlan(a, "premium", ["blog", "i18n"]);
      const res = AdminTenantListResponseSchema.parse(
        (await get(`${TENANTS}?planSlug=premium`)).body,
      ).data;
      expect(res.items.map((t) => [t.id, t.planSlug])).toEqual([[a, "premium"]]);
    });

    it("detalle: contrato, sin secretos ni datos de usuarios; 404 para id inexistente o invalido", async () => {
      const res = await get(`${TENANTS}/${a}`);
      expect(res.status).toBe(200);
      const detail = AdminTenantDetailResponseSchema.parse(res.body).data;
      expect(detail).toMatchObject({
        id: a,
        slug: "inmo-a",
        status: "active",
        statusReason: null,
        domain: "inmo-a.example.com",
        wave: 1,
        branch: "release",
        subscription: null,
        features: { fromPlan: [], overrides: [], effective: [] },
        site: { publishedVersion: 1, hasUnpublishedChanges: false },
        lastDeployment: { version: "abc1234", status: "succeeded", branch: "release" },
      });
      const text = JSON.stringify(res.body);
      for (const secret of [
        "siteApiKeyEnc",
        "revalidateSecretEnc",
        "passwordHash",
        w.h.seed.a.ownerEmail,
      ]) {
        expect(text).not.toContain(secret);
      }
      expect((await get(`${TENANTS}/00000000-0000-4000-8000-000000000000`)).status).toBe(404);
      expect((await get(`${TENANTS}/no-es-un-uuid`)).status).toBe(404);
    });

    it("detalle con suscripcion y features del puerto de planes", async () => {
      w.billing.setPlan(a, "premium", ["blog"]);
      await send("put", `${TENANTS}/${a}/features`, {
        features: [{ featureKey: "i18n", enabled: true, source: "addon", config: {} }],
      });
      const detail = AdminTenantDetailResponseSchema.parse(
        (await get(`${TENANTS}/${a}`)).body,
      ).data;
      expect(detail.subscription?.planSlug).toBe("premium");
      expect(detail.features.fromPlan).toEqual(["blog"]);
      expect(detail.features.effective.sort()).toEqual(["blog", "i18n"]);
    });

    it("salud: errores abiertos y jobs fallidos dan advertencia; un despliegue fallido, critico", async () => {
      const base = HealthEnvelope.parse((await get(`${TENANTS}/${a}/health`)).body).data;
      expect(base.signals).toContain("email_unverified"); // email sin verificar en un tenant activo
      expect(base.level).toBe("warning");
      await w.q(
        `INSERT INTO "ErrorLog" ("fingerprint","source","errorType","message","tenantId") VALUES ('fp-iso-a','api','Error','boom',$1)`,
        [a],
      );
      await w.q(
        `INSERT INTO "OutboxJob" ("tenantId","type","idempotencyKey","status") VALUES ($1,'email','k-failed-a','failed')`,
        [a],
      );
      const warn = HealthEnvelope.parse((await get(`${TENANTS}/${a}/health`)).body).data;
      expect(warn).toMatchObject({
        level: "warning",
        openErrors: base.openErrors + 1,
        failedJobs: base.failedJobs + 1,
      });
      expect(warn.signals).toEqual(expect.arrayContaining(["open_errors", "failed_jobs"]));
      await w.q(
        `INSERT INTO "Deployment" ("tenantId","version","wave","status","finishedAt","startedAt")
         VALUES ($1,'def5678',1,'failed', now(), now() + interval '1 hour')`,
        [a],
      );
      const critical = HealthEnvelope.parse((await get(`${TENANTS}/${a}/health`)).body).data;
      expect(critical.level).toBe("critical");
      // El otro tenant no cambio de salud.
      expect(HealthEnvelope.parse((await get(`${TENANTS}/${b}/health`)).body).data.openErrors).toBe(
        base.openErrors,
      );
    });
  });

  describe("alta (L09 paso H)", () => {
    it("crea el tenant en provisioning, devuelve el comando onboard, no guarda al dueno y audita sin datos personales", async () => {
      const usersBefore = (await w.q(`SELECT count(*)::int AS n FROM "User"`))[0]!.n;
      const res = await send("post", TENANTS, newTenant);
      expect(res.status).toBe(201);
      const created = CreateAdminTenantResponseSchema.parse(res.body).data;
      expect(created).toMatchObject({
        slug: "nueva-inmo",
        status: "provisioning",
        onboardCommand: "pnpm onboard nueva-inmo",
      });
      const row = await tenantRow(created.id);
      expect(row).toMatchObject({
        slug: "nueva-inmo",
        status: "provisioning",
        domain: "nuevainmo.com.ar",
        wave: "1",
        siteApiKeyEnc: null,
        statusReason: null,
      });
      // SEC-15: ningun usuario nuevo ni email del dueno en ninguna parte.
      expect((await w.q(`SELECT count(*)::int AS n FROM "User"`))[0]!.n).toBe(usersBefore);
      const audit = await auditOf("admin.tenant.create");
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ tenantId: null, entity: "Tenant", entityId: created.id });
      expect(JSON.stringify(audit[0])).not.toContain("Nueva SRL");
    });

    it("rechaza duplicados (slug y dominio, tambien con www y mayusculas) con 409 y datos invalidos con 422", async () => {
      await createTenant();
      expect((await send("post", TENANTS, { ...newTenant, domain: "otra.com.ar" })).status).toBe(
        409,
      );
      const dup = await send("post", TENANTS, {
        ...newTenant,
        slug: "otra-inmo",
        domain: "WWW.NuevaInmo.com.ar",
      });
      expect(dup.status).toBe(409);
      expect(errorOf(dup).errors?.[0]).toMatchObject({ field: "domain", code: "DOMAIN_TAKEN" });
      for (const body of [
        { ...newTenant, slug: "x", domain: "ok.com.ar" },
        { ...newTenant, slug: "otra-2", domain: "algo.vercel.app" },
        { ...newTenant, slug: "otra-3", domain: "smartbusiness.ar" },
        { ...newTenant, slug: "otra-4", domain: "intranet.local" },
        { ...newTenant, slug: "otra-5", domain: "ok5.com.ar", ownerEmail: "dueno@example.com" },
        { ...newTenant, slug: "otra-6", domain: "ok6.com.ar", wave: 2 },
        { slug: "otra-7", timezone: "America/Argentina/Cordoba" },
      ]) {
        expect((await send("post", TENANTS, body)).status, JSON.stringify(body)).toBe(422);
      }
    });
  });

  describe("edicion", () => {
    it("cambia tanda, zona horaria y datos legales; audita solo los nombres de los campos", async () => {
      const res = await send("put", `${TENANTS}/${a}`, {
        wave: 0,
        timezone: "America/Sao_Paulo",
        legalName: "Razon Social Secreta SA",
      });
      expect(res.status).toBe(200);
      const detail = AdminTenantDetailResponseSchema.parse(res.body).data;
      expect(detail).toMatchObject({
        wave: 0,
        branch: "main",
        timezone: "America/Sao_Paulo",
        legalName: "Razon Social Secreta SA",
      });
      const audit = await auditOf("admin.tenant.update");
      expect(audit).toHaveLength(1);
      expect(audit[0]!.after).toEqual({
        changed: expect.arrayContaining(["timezone", "legalName", "wave"]),
      });
      expect(JSON.stringify(audit[0])).not.toContain("Secreta");
      expect((await tenantRow(b)).timezone).toBe("America/Argentina/Cordoba");
    });

    it("el dominio es unico y el remitente debe seguir siendo del dominio", async () => {
      const taken = await send("put", `${TENANTS}/${a}`, { domain: "inmo-b.example.com" });
      expect(taken.status).toBe(409);
      expect(errorOf(taken).errors?.[0]).toMatchObject({ code: "DOMAIN_TAKEN" });
      await send("put", `${TENANTS}/${a}/email-sender`, {
        fromAddress: "contacto@inmo-a.example.com",
        fromName: "Inmobiliaria A",
      });
      const mismatch = await send("put", `${TENANTS}/${a}`, { domain: "nuevo-dominio.com.ar" });
      expect(mismatch.status).toBe(422);
      const both = await send("put", `${TENANTS}/${a}`, {
        domain: "nuevo-dominio.com.ar",
        emailSender: { fromAddress: "hola@nuevo-dominio.com.ar", fromName: "Inmobiliaria A" },
      });
      expect(both.status, JSON.stringify(both.body)).toBe(200);
      expect((await tenantRow(a)).emailDomainStatus).toBe("unverified");
      expect((await send("put", `${TENANTS}/${a}`, {})).status).toBe(422);
      expect((await send("put", `${TENANTS}/${a}`, { slug: "otro" })).status).toBe(422);
    });
  });

  describe("estado manual (L11, D15)", () => {
    it("active -> blocked deja admin_action y el motivo audita sin emails; blocked -> active limpia el motivo", async () => {
      const res = await send("post", `${TENANTS}/${a}/status`, {
        to: "blocked",
        note: "Pedido del cliente: contacto@example.com pidio pausar",
      });
      expect(res.status).toBe(200);
      expect(AdminTenantDetailResponseSchema.parse(res.body).data).toMatchObject({
        status: "blocked",
        statusReason: "admin_action",
        access: { panel: "payment_only" },
      });
      const audit = await auditOf("admin.tenant.status_change");
      expect(audit[0]).toMatchObject({
        tenantId: null,
        entityId: a,
        before: { status: "active", statusReason: null },
      });
      expect(JSON.stringify(audit[0])).not.toContain("contacto@example.com");
      const back = await send("post", `${TENANTS}/${a}/status`, {
        to: "active",
        note: "Se regularizo la situacion",
      });
      expect(AdminTenantDetailResponseSchema.parse(back.body).data).toMatchObject({
        status: "active",
        statusReason: null,
      });
      expect((await tenantRow(b)).status).toBe("active");
    });

    it("rechaza los cambios fuera de la matriz (INVALID_TRANSITION) y las notas invalidas", async () => {
      const same = await send("post", `${TENANTS}/${a}/status`, {
        to: "active",
        note: "Ya esta activo, no cambia",
      });
      expect(same.status).toBe(409);
      expect(errorOf(same).code).toBe("INVALID_TRANSITION");
      await w.q(`UPDATE "Tenant" SET "status" = 'canceled' WHERE "id" = $1`, [a]);
      const reopen = await send("post", `${TENANTS}/${a}/status`, {
        to: "active",
        note: "Intento reabrir un cancelado",
      });
      expect(errorOf(reopen).code).toBe("INVALID_TRANSITION");
      for (const body of [
        { to: "purged", note: "No se puede purgar a mano" },
        { to: "blocked", note: "corta" },
        { to: "blocked", note: "Motivo valido", reason: "payment_overdue" },
        { note: "Falta el estado destino" },
      ]) {
        expect((await send("post", `${TENANTS}/${b}/status`, body)).status).toBe(422);
      }
      expect((await tenantRow(b)).status).toBe("active");
    });

    it("activar un tenant en provisioning exige dominio, onboarding, checklist, email y smoke (409 ACTIVATION_BLOCKED)", async () => {
      const id = await createTenant();
      const blocked = await send("post", `${TENANTS}/${id}/status`, {
        to: "active",
        note: "Intento activar sin nada listo",
      });
      expect(blocked.status).toBe(409);
      const err = errorOf(blocked);
      expect(err.code).toBe("ACTIVATION_BLOCKED");
      expect((err.errors ?? []).map((e) => (e as { code?: string }).code).sort()).toEqual(
        [
          "checklist_incomplete",
          "email_domain_unverified",
          "onboarding_incomplete",
          "smoke_not_passed",
        ].sort(),
      );
      expect((await tenantRow(id)).status).toBe("provisioning");

      await completeOnboarding(id);
      const ok = await send("post", `${TENANTS}/${id}/status`, {
        to: "active",
        note: "Onboarding completo y aprobado",
      });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(AdminTenantDetailResponseSchema.parse(ok.body).data.status).toBe("active");
    });

    it("el dominio de email puede quedar 'no aplica' con nota y aun asi se activa", async () => {
      const id = await createTenant();
      await completeOnboarding(id);
      await w.q(`UPDATE "Tenant" SET "emailDomainStatus" = 'unverified' WHERE "id" = $1`, [id]);
      const blocked = await send("post", `${TENANTS}/${id}/status`, {
        to: "active",
        note: "Intento con el dominio sin verificar",
      });
      expect(errorOf(blocked).code).toBe("ACTIVATION_BLOCKED");
      await send("put", `${TENANTS}/${id}/checklist/email_domain_verified`, {
        status: "not_applicable",
        note: "El cliente usa un servicio propio",
      });
      const ok = await send("post", `${TENANTS}/${id}/status`, {
        to: "active",
        note: "Dominio de email no aplica",
      });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
    });
  });

  describe("features, remitente y dominio de email", () => {
    it("reemplaza add-ons y features a medida, encola la invalidacion del sitio y audita solo las claves", async () => {
      w.billing.setPlan(a, "base", ["blog"]);
      const res = await send("put", `${TENANTS}/${a}/features`, {
        features: [
          { featureKey: "i18n", enabled: true, source: "addon", config: { note: "valor-libre" } },
        ],
      });
      expect(res.status).toBe(200);
      expect(AdminTenantFeaturesResponseSchema.parse(res.body).data).toMatchObject({
        fromPlan: ["blog"],
        effective: expect.arrayContaining(["blog", "i18n"]),
      });
      const jobs = await w.q(
        `SELECT "tenantId","type","status","payload" FROM "OutboxJob"
         WHERE "type" = 'revalidate' AND "payload"->>'event' LIKE 'site.%'`,
      );
      expect(jobs).toEqual([
        {
          tenantId: a,
          type: "revalidate",
          status: "pending",
          payload: { event: "site.features_changed" },
        },
      ]);
      expect(JSON.stringify(await auditOf("admin.tenant.features_update"))).not.toContain(
        "valor-libre",
      );
      const get1 = await get(`${TENANTS}/${a}/features`);
      expect(AdminTenantFeaturesResponseSchema.parse(get1.body).data.overrides).toHaveLength(1);
      // Una lista vacia quita los add-ons.
      await send("put", `${TENANTS}/${a}/features`, { features: [] });
      expect(
        AdminTenantFeaturesResponseSchema.parse((await get(`${TENANTS}/${a}/features`)).body).data
          .overrides,
      ).toEqual([]);
    });

    it("valida el cuerpo (estricto, sin tenantId, sin repetidos, origen add-on o a medida)", async () => {
      for (const body of [
        { features: [], tenantId: b },
        { features: [{ featureKey: "blog", enabled: true, source: "plan", config: {} }] },
        {
          features: [
            { featureKey: "blog", enabled: true, source: "addon", config: {} },
            { featureKey: "blog", enabled: false, source: "custom", config: {} },
          ],
        },
        { features: [{ featureKey: "inexistente", enabled: true, source: "addon", config: {} }] },
      ]) {
        expect((await send("put", `${TENANTS}/${a}/features`, body)).status).toBe(422);
      }
    });

    it("no pisa lo que el plan ya otorga: las claves del plan se rechazan con 409 y las filas source=plan se conservan", async () => {
      w.billing.setPlan(a, "premium", ["blog"]);
      w.billing.overrides.set(a, [
        { featureKey: "i18n", enabled: true, source: "plan", config: {} },
      ]);
      for (const featureKey of ["blog", "i18n"]) {
        const res = await send("put", `${TENANTS}/${a}/features`, {
          features: [{ featureKey, enabled: false, source: "addon", config: {} }],
        });
        expect(res.status, featureKey).toBe(409);
        expect(errorOf(res).errors?.[0]).toMatchObject({ field: "features.0.featureKey" });
      }
      // Una clave que el plan NO otorga se carga; la fila `plan` sigue intacta.
      const ok = await send("put", `${TENANTS}/${a}/features`, {
        features: [{ featureKey: "metrics.segmented", enabled: true, source: "addon", config: {} }],
      });
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(w.billing.overrides.get(a)).toEqual(
        expect.arrayContaining([
          { featureKey: "i18n", enabled: true, source: "plan", config: {} },
          expect.objectContaining({ featureKey: "metrics.segmented", source: "addon" }),
        ]),
      );
    });

    it("el remitente debe ser del dominio del tenant; un dominio de email verificado exige remitente", async () => {
      const verifiedNoSender = await send("put", `${TENANTS}/${a}/email-domain-status`, {
        status: "verified",
      });
      expect(verifiedNoSender.status).toBe(409);
      const outside = await send("put", `${TENANTS}/${a}/email-sender`, {
        fromAddress: "alguien@gmail.com",
        fromName: "Inmobiliaria A",
      });
      expect(outside.status).toBe(422);
      expect(errorOf(outside).errors?.[0]).toMatchObject({ code: "EMAIL_OUTSIDE_DOMAIN" });
      const ok = await send("put", `${TENANTS}/${a}/email-sender`, {
        fromAddress: "contacto@inmo-a.example.com",
        fromName: "Inmobiliaria A",
        replyTo: "ventas@inmo-a.example.com",
      });
      expect(ok.status).toBe(200);
      expect(ok.body.data).toMatchObject({
        fromAddress: "contacto@inmo-a.example.com",
        domainStatus: "unverified",
      });
      const verified = await send("put", `${TENANTS}/${a}/email-domain-status`, {
        status: "verified",
      });
      expect(verified.body.data.domainStatus).toBe("verified");
      // Otro remitente del MISMO dominio conserva la verificacion; de otro dominio la pierde (no se puede: va fuera).
      const same = await send("put", `${TENANTS}/${a}/email-sender`, {
        fromAddress: "info@inmo-a.example.com",
        fromName: "Inmobiliaria A",
      });
      expect(same.body.data.domainStatus).toBe("verified");
      expect((await tenantRow(b)).emailFromAddress).toBeNull();
      expect(await auditOf("admin.tenant.email_sender_update")).toHaveLength(2);
      expect(JSON.stringify(await auditOf("admin.tenant.email_sender_update"))).not.toContain(
        "inmo-a.example.com",
      );
    });
  });

  describe("onboarding y checklist (L09)", () => {
    it("la checklist arranca pendiente; se marca hecho, no aplica (con nota) y vuelve a pendiente", async () => {
      const initial = OnboardingChecklistResponseSchema.parse(
        (await get(`${TENANTS}/${b}/checklist`)).body,
      ).data;
      expect(initial.total).toBe(ONBOARDING_CHECKLIST_ITEMS.length);
      // La semilla dejo `dns_access` hecho en B.
      expect(initial.items.find((i) => i.item === "dns_access")?.status).toBe("done");

      const done = await send("put", `${TENANTS}/${b}/checklist/email_dkim`, { status: "done" });
      expect(done.status).toBe(200);
      const dto = OnboardingChecklistResponseSchema.parse(done.body).data;
      const item = dto.items.find((i) => i.item === "email_dkim")!;
      expect(item.status).toBe("done");
      expect(item.completedBy).toBe(w.h.seed.superadminId);
      expect(item.completedAt).toBe(w.h.clock.now().toISOString());

      expect(
        (await send("put", `${TENANTS}/${b}/checklist/email_spf`, { status: "not_applicable" }))
          .status,
      ).toBe(422);
      const na = await send("put", `${TENANTS}/${b}/checklist/email_spf`, {
        status: "not_applicable",
        note: "Ya tenia un SPF valido",
      });
      expect(
        OnboardingChecklistResponseSchema.parse(na.body).data.items.find(
          (i) => i.item === "email_spf",
        ),
      ).toMatchObject({
        status: "not_applicable",
        note: "Ya tenia un SPF valido",
      });
      const back = await send("put", `${TENANTS}/${b}/checklist/email_dkim`, { status: "pending" });
      expect(
        OnboardingChecklistResponseSchema.parse(back.body).data.items.find(
          (i) => i.item === "email_dkim",
        ),
      ).toMatchObject({
        status: "pending",
        completedAt: null,
        completedBy: null,
      });
      // Item inexistente o tenant inexistente: 404; pendiente con nota o cuerpo con campos extra: 422.
      expect(
        (await send("put", `${TENANTS}/${b}/checklist/inventado`, { status: "done" })).status,
      ).toBe(404);
      expect(
        (
          await send(
            "put",
            `${TENANTS}/00000000-0000-4000-8000-000000000000/checklist/email_dkim`,
            { status: "done" },
          )
        ).status,
      ).toBe(404);
      expect(
        (
          await send("put", `${TENANTS}/${b}/checklist/email_dkim`, {
            status: "pending",
            note: "x",
          })
        ).status,
      ).toBe(422);
      expect(
        (
          await send("put", `${TENANTS}/${b}/checklist/email_dkim`, {
            status: "done",
            completedBy: a,
          })
        ).status,
      ).toBe(422);
      // El tenant A no cambio.
      expect(
        OnboardingChecklistResponseSchema.parse((await get(`${TENANTS}/${a}/checklist`)).body).data
          .done,
      ).toBe(1);
      expect(await auditOf("admin.onboarding.checklist_update")).toHaveLength(3);
    });

    it("email_domain_verified se deriva del estado del dominio de email: no se tilda a mano y sigue al tenant", async () => {
      const emailItem = async (id: string) =>
        OnboardingChecklistResponseSchema.parse(
          (await get(`${TENANTS}/${id}/checklist`)).body,
        ).data.items.find((i) => i.item === "email_domain_verified")!;
      await w.q(
        `UPDATE "Tenant" SET "emailFromAddress" = 'contacto@inmo-b.example.com', "emailDomainStatus" = 'unverified' WHERE "id" = $1`,
        [b],
      );
      expect(await emailItem(b)).toMatchObject({ status: "pending", completedAt: null });
      // Tildarlo a mano no vale (409); "no aplica" con nota si, mientras el dominio no este verificado.
      expect(
        (await send("put", `${TENANTS}/${b}/checklist/email_domain_verified`, { status: "done" }))
          .status,
      ).toBe(409);
      expect(await emailItem(b)).toMatchObject({ status: "pending" });
      const na = await send("put", `${TENANTS}/${b}/checklist/email_domain_verified`, {
        status: "not_applicable",
        note: "El cliente usa el correo de Smart Business",
      });
      expect(na.status).toBe(200);
      expect(await emailItem(b)).toMatchObject({ status: "not_applicable" });
      await send("put", `${TENANTS}/${b}/checklist/email_domain_verified`, { status: "pending" });
      // Al verificar el dominio el item pasa a hecho solo, en la checklist y en el detalle.
      expect(
        (await send("put", `${TENANTS}/${b}/email-domain-status`, { status: "verified" })).status,
      ).toBe(200);
      expect(await emailItem(b)).toMatchObject({ status: "done", completedBy: null });
      const detail = AdminTenantDetailResponseSchema.parse(
        (await get(`${TENANTS}/${b}`)).body,
      ).data;
      const listChecklist = OnboardingChecklistResponseSchema.parse(
        (await get(`${TENANTS}/${b}/checklist`)).body,
      ).data;
      expect(detail.onboarding?.checklistDone).toBe(listChecklist.done);
      // Si deja de estar verificado, vuelve a pendiente aunque en la base hubiera quedado "done".
      await w.q(
        `INSERT INTO "OnboardingChecklistItem" ("tenantId","item","status","completedAt","completedBy") VALUES ($1,'email_domain_verified','done', now(), $2)
         ON CONFLICT ("tenantId","item") DO UPDATE SET "status" = 'done', "completedAt" = now()`,
        [b, w.h.seed.superadminId],
      );
      await send("put", `${TENANTS}/${b}/email-domain-status`, { status: "unverified" });
      expect(await emailItem(b)).toMatchObject({ status: "pending", completedAt: null });
    });

    it("muestra la corrida y deja los pasos fallidos listos para reintentar (FUN-12, parte API)", async () => {
      const failedAt = "2026-11-11T11:00:00.000Z";
      const steps = initialOnboardingSteps();
      for (const step of ["create_tenant", "create_site", "generate_secrets"] as const) {
        steps[step] = {
          ...steps[step],
          status: "succeeded",
          attempts: 1,
          startedAt: failedAt,
          finishedAt: failedAt,
        };
      }
      steps.upload_assets = {
        ...steps.upload_assets,
        status: "failed",
        attempts: 2,
        startedAt: failedAt,
        finishedAt: failedAt,
        errorCode: "CLOUDINARY_ERROR",
        errorMessage: "No se pudo subir el logo",
      };
      await w.q(`UPDATE "OnboardingRun" SET "steps" = $2::jsonb WHERE "tenantId" = $1`, [
        a,
        JSON.stringify(steps),
      ]);
      const run = OnboardingRunResponseSchema.parse(
        (await get(`${TENANTS}/${a}/onboarding`)).body,
      ).data;
      expect(run.status).toBe("failed");
      const detail = AdminTenantDetailResponseSchema.parse(
        (await get(`${TENANTS}/${a}`)).body,
      ).data;
      expect(detail.onboarding?.steps).toMatchObject({
        status: "failed",
        failedStep: "upload_assets",
        succeeded: 3,
      });
      expect(detail.health.signals).toContain("onboarding_failed");

      const retry = await send("post", `${TENANTS}/${a}/onboarding/retry`, {});
      expect(retry.status).toBe(200);
      const after = OnboardingRunResponseSchema.parse(retry.body).data;
      expect(after.steps.upload_assets).toMatchObject({
        status: "pending",
        attempts: 2,
        errorCode: null,
      });
      expect(after.steps.create_tenant?.status).toBe("succeeded");
      expect(after.status).toBe("running");
      // Sin cuerpo tambien se acepta; con campos extra no; los pasos ya hechos no se tocan; B no cambio.
      expect(
        (await request(w.app).post(`${TENANTS}/${a}/onboarding/retry`).set(w.as(w.root))).status,
      ).toBe(200);
      expect(
        (await send("post", `${TENANTS}/${a}/onboarding/retry`, { step: "upload_assets" })).status,
      ).toBe(422);
      expect(
        OnboardingRunResponseSchema.parse((await get(`${TENANTS}/${b}/onboarding`)).body).data
          .steps,
      ).toEqual({});
      expect(await auditOf("admin.onboarding.retry")).toHaveLength(2);
    });

    it("una corrida terminada no se reintenta (409); un tenant sin corrida responde 200 con data null y uno inexistente 404", async () => {
      await w.q(`DELETE FROM "OnboardingRun" WHERE "tenantId" = $1`, [b]);
      const none = await get(`${TENANTS}/${b}/onboarding`);
      expect(none.status).toBe(200);
      expect(OnboardingRunNullableResponseSchema.parse(none.body).data).toBeNull();
      expect((await get(`${TENANTS}/${randomUUID()}/onboarding`)).status).toBe(404);
      expect((await send("post", `${TENANTS}/${b}/onboarding/retry`, {})).status).toBe(404);
      const id = await createTenant();
      await completeOnboarding(id);
      expect((await send("post", `${TENANTS}/${id}/onboarding/retry`, {})).status).toBe(409);
    });
  });

  describe("despliegues (L10): solo lectura", () => {
    it("lista con filtros y contrato; ultimo despliegue por tenant (o null)", async () => {
      await w.q(
        `INSERT INTO "Deployment" ("tenantId","version","wave","status","finishedAt","startedAt","rolledBackTo")
         VALUES ($1,'bbbbbbb',1,'rolled_back', now(), now() + interval '1 hour','abc1234')`,
        [a],
      );
      const all = DeploymentListResponseSchema.parse(
        (await get("/api/v1/admin/deployments")).body,
      ).data;
      expect(all.total).toBe(3);
      expect(all.items[0]).toMatchObject({
        tenantSlug: "inmo-a",
        version: "bbbbbbb",
        status: "rolled_back",
        rolledBackTo: "abc1234",
      });
      const filtered = DeploymentListResponseSchema.parse(
        (
          await get(
            `/api/v1/admin/deployments?tenantId=${b}&status=succeeded&branch=release&version=abc1234`,
          )
        ).body,
      ).data;
      expect(filtered.items.map((d) => d.tenantId)).toEqual([b]);
      expect((await get("/api/v1/admin/deployments?status=inventado")).status).toBe(422);

      const last = await get(`${TENANTS}/${a}/deployment`);
      expect(last.body.data).toMatchObject({ version: "bbbbbbb", status: "rolled_back" });
      await w.q(`DELETE FROM "Deployment" WHERE "tenantId" = $1`, [b]);
      expect((await get(`${TENANTS}/${b}/deployment`)).body.data).toBeNull();
      expect((await get(`${TENANTS}/00000000-0000-4000-8000-000000000000/deployment`)).status).toBe(
        404,
      );
    });

    it("no hay endpoints de escritura de despliegues (la escritura es del script de platform)", async () => {
      for (const method of ["post", "put", "patch", "delete"] as const) {
        const agent = request(w.app);
        const res = await agent[method]("/api/v1/admin/deployments")
          .set(w.as(w.root))
          .send({ version: "abc1234" });
        expect(res.status, method).toBe(404);
      }
    });
  });
});
