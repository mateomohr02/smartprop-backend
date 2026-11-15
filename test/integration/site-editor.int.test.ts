import {
  ApiErrorResponseSchema,
  PREVIEW_CACHE_CONTROL,
  PREVIEW_ROBOTS_TAG,
  PREVIEW_TOKEN_TTL_SECONDS,
  ExchangeSitePreviewResponseSchema,
  PREVIEW_SESSION_TTL_SECONDS,
  PREVIEW_SESSIONS_MAX_PER_TENANT,
  PreviewSessionResponseSchema,
  PublicSitePreviewResponseSchema,
  SiteDraftResponseSchema,
  SitePreviewResponseSchema,
  SitePublishResponseSchema,
  SiteVersionListResponseSchema,
  TenantSiteVersionDetailDtoSchema,
  apiSuccessSchema,
  buildSiteRevalidationTags,
  type TenantSite,
} from "@smartprop/shared";
import { createHash } from "node:crypto";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { startAdminWorld, type AdminWorld } from "../../test-utils/admin-world.js";

const DetailEnvelope = apiSuccessSchema(TenantSiteVersionDetailDtoSchema);
const NO_TENANT = "00000000-0000-4000-8000-000000000000";

/**
 * Editor del `TenantSite` (B2; M9-02, D1.7, L07). Guardar borrador, publicar (version N+1), rollback, historial y vista
 * previa protegida. Postgres real con RLS (rol `app`), dos tenants (A y B) y el superadmin con 2FA real. Toda prueba
 * comprueba tambien que B no cambio y que el `AuditLog` no copia la configuracion.
 */
interface ErrorBody {
  code?: string;
  message: string;
  errors?: Array<{ field?: string; message: string; code?: string }>;
}

describe("modulo site-editor · borrador, publicacion, rollback y vista previa (L07)", () => {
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
    // A publica en espanol y portugues: su plan incluye el segundo idioma (B solo espanol).
    w.billing.setPlan(a, "premium", ["i18n"]);
  });
  afterEach(async () => {
    await w.reset();
  });
  afterAll(async () => {
    await w?.close();
  });

  const site = (id: string, tail = "") => `/api/v1/admin/tenants/${id}/site${tail}`;
  const get = (path: string) => request(w.app).get(path).set(w.as(w.root));
  const send = (method: "post" | "patch", path: string, body?: unknown) => {
    const req = request(w.app)[method](path).set(w.as(w.root));
    return body === undefined ? req : req.send(body as object);
  };
  const errorOf = (res: request.Response): ErrorBody => {
    ApiErrorResponseSchema.parse(res.body);
    return res.body as ErrorBody;
  };
  const row = async (table: string, tenantId: string) =>
    (await w.q(`SELECT * FROM "${table}" WHERE "tenantId" = $1`, [tenantId]))[0]!;

  async function draftOf(id: string) {
    const res = await get(site(id, "/draft"));
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return SiteDraftResponseSchema.parse(res.body).data;
  }

  /** Guarda un borrador con otro nombre de marca y devuelve lo guardado. */
  async function saveDraft(id: string, brandName: string, extra: Partial<TenantSite> = {}) {
    const current = await draftOf(id);
    const config = { ...structuredClone(current.config), ...extra };
    config.brand = { ...config.brand, name: brandName };
    const res = await send("patch", site(id, "/draft"), {
      config,
      ...(current.hasUnpublishedChanges || current.publishedVersion !== null
        ? { expectedUpdatedAt: current.updatedAt }
        : {}),
    });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return SiteDraftResponseSchema.parse(res.body).data;
  }

  /** Trabajos de invalidacion del sitio (los del backoffice llevan una etiqueta `site.*`). */
  const siteJobs = (tenantId?: string) =>
    w.q(
      `SELECT "tenantId","payload","idempotencyKey" FROM "OutboxJob"
       WHERE "type" = 'revalidate' AND "payload"->>'event' LIKE 'site.%' AND ($1::uuid IS NULL OR "tenantId" = $1)
       ORDER BY "createdAt"`,
      [tenantId ?? null],
    );

  /** B no cambio: configuracion, versiones y trabajos. */
  async function expectBUntouched(): Promise<void> {
    expect((await row("TenantSite", b)).publishedVersion).toBe(1);
    expect(await w.q(`SELECT 1 FROM "TenantSiteVersion" WHERE "tenantId" = $1`, [b])).toHaveLength(
      1,
    );
    expect(await siteJobs(b)).toHaveLength(0);
  }

  describe("borrador", () => {
    it("sin cambios devuelve lo publicado; guardar no toca lo publicado ni el otro tenant", async () => {
      const initial = await draftOf(a);
      expect(initial).toMatchObject({
        publishedVersion: 1,
        basedOnVersion: 1,
        hasUnpublishedChanges: false,
        featureIssues: [],
      });
      const published = (await row("TenantSite", a)).publishedConfig as TenantSite;

      const saved = await saveDraft(a, "Nombre en borrador");
      expect(saved).toMatchObject({
        hasUnpublishedChanges: true,
        basedOnVersion: 1,
        updatedBy: w.h.seed.superadminId,
        updatedAt: w.h.clock.now().toISOString(),
      });
      expect(saved.config.brand.name).toBe("Nombre en borrador");
      expect((await row("TenantSite", a)).publishedConfig).toEqual(published);
      await expectBUntouched();
      expect((await row("TenantSite", b)).draftConfig).toEqual(
        (await row("TenantSite", b)).publishedConfig,
      );

      const audit = await w.q(`SELECT * FROM "AuditLog" WHERE "action" = 'admin.site.draft_save'`);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({ tenantId: null, entity: "TenantSite", entityId: a });
      expect(JSON.stringify(audit[0])).not.toContain("Nombre en borrador");
    });

    it("valida el contenido con TenantSiteSchema (422 por campo) y rechaza campos de mas", async () => {
      const current = await draftOf(a);
      const broken = await send("patch", site(a, "/draft"), {
        config: { ...current.config, brand: { name: "" } },
      });
      expect(broken.status).toBe(422);
      expect(errorOf(broken).errors?.some((e) => e.field?.startsWith("config.brand"))).toBe(true);
      for (const body of [
        { config: current.config, tenantId: b },
        { config: current.config, expectedUpdatedAt: "ayer" },
        {},
      ]) {
        expect(
          (await send("patch", site(a, "/draft"), body)).status,
          JSON.stringify(body).slice(0, 80),
        ).toBe(422);
      }
      expect((await row("TenantSite", a)).draftUpdatedBy).toBeNull();
    });

    it("las secciones que el plan no habilita dan 422 FEATURE_NOT_AVAILABLE; con la feature se guarda", async () => {
      const current = await draftOf(a);
      const blog = {
        type: "blog_latest" as const,
        enabled: true,
        props: { title: { es: "Del blog" }, maxItems: 3 },
      };
      const config = { ...current.config, sections: [...current.config.sections, blog] };
      const denied = await send("patch", site(a, "/draft"), {
        config,
        expectedUpdatedAt: current.updatedAt,
      });
      expect(denied.status).toBe(422);
      expect(errorOf(denied).errors?.[0]).toMatchObject({
        field: "sections.2.enabled",
        code: "FEATURE_NOT_AVAILABLE",
      });

      w.billing.setPlan(a, "premium", ["i18n", "blog"]);
      const allowed = await send("patch", site(a, "/draft"), {
        config,
        expectedUpdatedAt: current.updatedAt,
      });
      expect(allowed.status, JSON.stringify(allowed.body)).toBe(200);
      expect(SiteDraftResponseSchema.parse(allowed.body).data.featureIssues).toEqual([]);

      // Un downgrade posterior no borra nada: el borrador se lee y avisa que esa seccion ya no esta habilitada.
      w.billing.setPlan(a, "base", ["i18n"]);
      const afterDowngrade = await draftOf(a);
      expect(afterDowngrade.config.sections).toHaveLength(3);
      expect(afterDowngrade.featureIssues).toEqual([
        expect.objectContaining({ field: "sections.2.enabled", code: "FEATURE_NOT_AVAILABLE" }),
      ]);
      // ...y publicar ese borrador se rechaza hasta que se corrija.
      expect((await send("post", site(a, "/publish"), {})).status).toBe(422);
    });

    it("con un borrador ya guardado, expectedUpdatedAt es obligatorio (422); sin borrador previo no hace falta", async () => {
      const current = await draftOf(a);
      const missing = await send("patch", site(a, "/draft"), { config: current.config });
      expect(missing.status).toBe(422);
      expect(errorOf(missing).errors?.[0]).toMatchObject({ field: "expectedUpdatedAt" });
      expect((await row("TenantSite", a)).draftUpdatedBy).toBeNull();
      // Sin fila ni borrador (tenant en provisioning) el primer guardado no lo exige.
      await w.q(`DELETE FROM "TenantSiteVersion" WHERE "tenantId" = $1`, [b]);
      await w.q(`DELETE FROM "TenantSite" WHERE "tenantId" = $1`, [b]);
      w.billing.setPlan(b, "premium", ["i18n"]);
      expect((await send("patch", site(b, "/draft"), { config: current.config })).status).toBe(200);
    });

    it("dos primeros guardados simultaneos de un tenant sin fila: uno crea y el otro recibe 409 o 422, nunca 500", async () => {
      const current = await draftOf(a);
      await w.q(`DELETE FROM "TenantSiteVersion" WHERE "tenantId" = $1`, [b]);
      await w.q(`DELETE FROM "TenantSite" WHERE "tenantId" = $1`, [b]);
      w.billing.setPlan(b, "premium", ["i18n"]);
      const statuses = (
        await Promise.all([
          send("patch", site(b, "/draft"), { config: current.config }),
          send("patch", site(b, "/draft"), { config: current.config }),
        ])
      ).map((r) => r.status);
      expect(
        statuses.every((code) => [200, 409, 422].includes(code)), // 409: choco al insertar; 422: ya vio el borrador del otro
        JSON.stringify(statuses),
      ).toBe(true);
      expect(statuses).toContain(200);
      expect(await w.q(`SELECT 1 FROM "TenantSite" WHERE "tenantId" = $1`, [b])).toHaveLength(1);
    });

    it("expectedUpdatedAt evita pisar el guardado de otro superadmin (409)", async () => {
      const first = await saveDraft(a, "Primera edicion");
      w.h.clock.advance(60_000);
      const second = await saveDraft(a, "Segunda edicion");
      expect(second.updatedAt).not.toBe(first.updatedAt);
      const stale = await send("patch", site(a, "/draft"), {
        config: second.config,
        expectedUpdatedAt: first.updatedAt,
      });
      expect(stale.status).toBe(409);
      expect((await draftOf(a)).config.brand.name).toBe("Segunda edicion");
      const fresh = await send("patch", site(a, "/draft"), {
        config: second.config,
        expectedUpdatedAt: second.updatedAt,
      });
      expect(fresh.status).toBe(200);
    });

    it("tenant inexistente o id invalido: 404; sin config de ningun tipo: 404", async () => {
      expect((await get(site(NO_TENANT, "/draft"))).status).toBe(404);
      expect((await get("/api/v1/admin/tenants/no-uuid/site/draft")).status).toBe(404);
      await w.q(`DELETE FROM "TenantSiteVersion" WHERE "tenantId" = $1`, [b]);
      await w.q(`DELETE FROM "TenantSite" WHERE "tenantId" = $1`, [b]);
      expect((await get(site(b, "/draft"))).status).toBe(404);
      // Guardar el primer borrador crea la fila (tenant en provisioning, antes de que el script cargue el sitio).
      w.billing.setPlan(b, "premium", ["i18n"]);
      const current = await draftOf(a);
      const created = await send("patch", site(b, "/draft"), { config: current.config });
      expect(created.status).toBe(200);
      expect(SiteDraftResponseSchema.parse(created.body).data).toMatchObject({
        publishedVersion: null,
        basedOnVersion: null,
        hasUnpublishedChanges: true,
      });
    });
  });

  describe("publicar (L07)", () => {
    it("publica la version N+1: copia el borrador, guarda la version, encola la revalidacion y audita (una transaccion)", async () => {
      const saved = await saveDraft(a, "Nombre publicado");
      const res = await send("post", site(a, "/publish"), { note: "Nuevo nombre" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const result = SitePublishResponseSchema.parse(res.body).data;
      expect(result).toMatchObject({
        version: 2,
        status: "published",
        previousVersion: 1,
        restoredFromVersion: null,
        publishedAt: w.h.clock.now().toISOString(),
      });
      expect(result.revalidation.tags).toEqual(buildSiteRevalidationTags(a));
      expect(result.revalidation.idempotencyKey).toBe(`site:${a}:v2:revalidate`);

      const tenantSite = await row("TenantSite", a);
      expect(tenantSite.publishedVersion).toBe(2);
      expect((tenantSite.publishedConfig as TenantSite).brand.name).toBe("Nombre publicado");
      expect(tenantSite.publishedConfig).toEqual(tenantSite.draftConfig);
      const versions = await w.q(
        `SELECT * FROM "TenantSiteVersion" WHERE "tenantId" = $1 ORDER BY "version"`,
        [a],
      );
      expect(versions.map((v) => [v.version, v.status, v.restoredFromVersion, v.note])).toEqual([
        [1, "published", null, null],
        [2, "published", null, "Nuevo nombre"],
      ]);
      expect(versions[1]!.authorId).toBe(w.h.seed.superadminId);
      expect(versions[1]!.config).toEqual(tenantSite.publishedConfig);

      expect(await siteJobs()).toEqual([
        {
          tenantId: a,
          payload: { event: "site.published" },
          idempotencyKey: `${a}:site:${a}:v2:revalidate`,
        },
      ]);
      expect(
        (
          await w.q(`SELECT "status" FROM "OutboxJob" WHERE "idempotencyKey" = $1`, [
            `${a}:site:${a}:v2:revalidate`,
          ])
        )[0],
      ).toEqual({ status: "pending" });
      const audit = await w.q(`SELECT * FROM "AuditLog" WHERE "action" = 'admin.site.publish'`);
      expect(audit).toHaveLength(1);
      expect(audit[0]).toMatchObject({
        tenantId: null,
        entityId: a,
        after: { version: 2, previousVersion: 1 },
      });
      expect(JSON.stringify(audit[0])).not.toContain("Nombre publicado");
      expect(await draftOf(a)).toMatchObject({
        publishedVersion: 2,
        basedOnVersion: 2,
        hasUnpublishedChanges: false,
      });
      expect(saved.config.brand.name).toBe("Nombre publicado");
      await expectBUntouched();
    });

    it("sin borrador o sin cambios no hay nada que publicar (409); un rollback de la transaccion no deja version ni job", async () => {
      const none = await send("post", site(a, "/publish"), {});
      expect(none.status).toBe(409);
      await w.q(`UPDATE "TenantSite" SET "draftConfig" = NULL WHERE "tenantId" = $1`, [a]);
      expect((await send("post", site(a, "/publish"))).status).toBe(409);
      expect(
        await w.q(`SELECT 1 FROM "TenantSiteVersion" WHERE "tenantId" = $1`, [a]),
      ).toHaveLength(1);
      expect(await siteJobs()).toHaveLength(0);
      expect((await send("post", site(NO_TENANT, "/publish"), {})).status).toBe(404);
      expect((await send("post", site(a, "/publish"), { note: "" })).status).toBe(422);
      expect((await send("post", site(a, "/publish"), { version: 9 })).status).toBe(422);
    });

    it("expectedUpdatedAt viejo: 409 y nada se publica", async () => {
      const first = await saveDraft(a, "Edicion uno");
      w.h.clock.advance(1_000);
      await saveDraft(a, "Edicion dos");
      const stale = await send("post", site(a, "/publish"), { expectedUpdatedAt: first.updatedAt });
      expect(stale.status).toBe(409);
      expect((await row("TenantSite", a)).publishedVersion).toBe(1);
    });

    it("dos publicaciones simultaneas del mismo borrador: una gana (version 2) y la otra recibe 409", async () => {
      await saveDraft(a, "Carrera de publicaciones");
      const results = await Promise.all([
        send("post", site(a, "/publish"), {}),
        send("post", site(a, "/publish"), {}),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await row("TenantSite", a)).publishedVersion).toBe(2);
      expect(
        await w.q(`SELECT 1 FROM "TenantSiteVersion" WHERE "tenantId" = $1`, [a]),
      ).toHaveLength(2);
      expect(await siteJobs()).toHaveLength(1);
    });
  });

  describe("rollback (L07)", () => {
    async function publishTwice(): Promise<void> {
      await saveDraft(a, "Version dos");
      expect((await send("post", site(a, "/publish"), {})).status).toBe(200);
    }

    it("publica el contenido de una version anterior como la N+1 (rolled_back) sin reescribir el historial", async () => {
      const original = (await row("TenantSiteVersion", a)).config;
      await publishTwice();
      const res = await send("post", site(a, "/rollback/1"), { note: "Volver al original" });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const result = SitePublishResponseSchema.parse(res.body).data;
      expect(result).toMatchObject({
        version: 3,
        status: "rolled_back",
        previousVersion: 2,
        restoredFromVersion: 1,
      });
      expect(result.revalidation.idempotencyKey).toBe(`site:${a}:v3:revalidate`);

      const tenantSite = await row("TenantSite", a);
      expect(tenantSite.publishedVersion).toBe(3);
      expect(tenantSite.publishedConfig).toEqual(original);
      expect(tenantSite.draftConfig).toEqual(original);
      const versions = await w.q(
        `SELECT "version","status","restoredFromVersion","config" FROM "TenantSiteVersion" WHERE "tenantId" = $1 ORDER BY "version"`,
        [a],
      );
      expect(versions.map((v) => [v.version, v.status, v.restoredFromVersion])).toEqual([
        [1, "published", null],
        [2, "published", null],
        [3, "rolled_back", 1],
      ]);
      expect(versions[0]!.config).toEqual(original);
      expect((await siteJobs()).map((j) => j.payload)).toEqual([
        { event: "site.published" },
        { event: "site.rolled_back" },
      ]);
      const audit = await w.q(
        `SELECT "after" FROM "AuditLog" WHERE "action" = 'admin.site.rollback'`,
      );
      expect(audit[0]!.after).toMatchObject({
        version: 3,
        restoredFromVersion: 1,
        discardedDraft: false,
      });
      await expectBUntouched();
    });

    it("con cambios sin publicar exige discardDraft (409 sin el); con el, los descarta", async () => {
      await publishTwice();
      await saveDraft(a, "Cambios sin publicar");
      const blocked = await send("post", site(a, "/rollback/1"), {});
      expect(blocked.status).toBe(409);
      expect(errorOf(blocked).code).toBe("CONFLICT");
      expect((await row("TenantSite", a)).publishedVersion).toBe(2);
      expect(((await row("TenantSite", a)).draftConfig as TenantSite).brand.name).toBe(
        "Cambios sin publicar",
      );

      const ok = await send("post", site(a, "/rollback/1"), { discardDraft: true });
      expect(ok.status).toBe(200);
      expect(((await row("TenantSite", a)).draftConfig as TenantSite).brand.name).toBe(
        "Inmobiliaria A de prueba",
      );
      const audit = await w.q(
        `SELECT "after" FROM "AuditLog" WHERE "action" = 'admin.site.rollback'`,
      );
      expect(audit[0]!.after).toMatchObject({ discardedDraft: true });
    });

    it("solo se vuelve a una version ANTERIOR a la vigente (INVALID_TRANSITION); version inexistente o invalida: 404", async () => {
      await publishTwice();
      for (const version of [2, 3, 99]) {
        const res = await send("post", site(a, `/rollback/${String(version)}`), {});
        expect(res.status, String(version)).toBe(409);
        expect(errorOf(res).code).toBe("INVALID_TRANSITION");
      }
      for (const bad of ["0", "abc", "-1", "1.5", "100001"]) {
        expect((await send("post", site(a, `/rollback/${bad}`), {})).status, bad).toBe(404);
      }
      await w.q(
        `UPDATE "TenantSite" SET "publishedConfig" = NULL, "publishedVersion" = 0, "publishedAt" = NULL WHERE "tenantId" = $1`,
        [b],
      );
      const nothing = await send("post", site(b, `/rollback/1`), {});
      expect(nothing.status).toBe(409);
      expect(errorOf(nothing).code).toBe("INVALID_TRANSITION");
      expect((await send("post", site(NO_TENANT, "/rollback/1"), {})).status).toBe(404);
      expect((await send("post", site(a, "/rollback/1"), { discardDraft: "si" })).status).toBe(422);
    });
  });

  describe("versiones", () => {
    it("lista paginada con la vigente marcada, filtro por estado y detalle con la configuracion", async () => {
      await saveDraft(a, "Version dos");
      await send("post", site(a, "/publish"), { note: "Dos" });
      await send("post", site(a, "/rollback/1"), {});
      const list = SiteVersionListResponseSchema.parse((await get(site(a, "/versions"))).body).data;
      expect(list.total).toBe(3);
      expect(
        list.items.map((v) => [v.version, v.status, v.isCurrent, v.restoredFromVersion]),
      ).toEqual([
        [3, "rolled_back", true, 1],
        [2, "published", false, null],
        [1, "published", false, null],
      ]);
      const asc = SiteVersionListResponseSchema.parse(
        (await get(site(a, "/versions?order=asc&pageSize=2&page=2"))).body,
      ).data;
      expect(asc.items.map((v) => v.version)).toEqual([3]);
      const rolled = SiteVersionListResponseSchema.parse(
        (await get(site(a, "/versions?status=rolled_back"))).body,
      ).data;
      expect(rolled.items.map((v) => v.version)).toEqual([3]);
      expect(JSON.stringify(list)).not.toContain('"config"');

      const detail = DetailEnvelope.parse((await get(site(a, "/versions/2"))).body).data;
      expect(detail).toMatchObject({
        version: 2,
        status: "published",
        isCurrent: false,
        note: "Dos",
      });
      expect(detail.config.brand.name).toBe("Version dos");
      expect((await get(site(a, "/versions/9"))).status).toBe(404);
      expect((await get(site(a, "/versions/uno"))).status).toBe(404);
      expect((await get(site(NO_TENANT, "/versions"))).status).toBe(404);
      expect((await get(site(a, "/versions?status=inventado"))).status).toBe(422);
      // Las versiones de B no aparecen en las de A.
      expect(
        SiteVersionListResponseSchema.parse((await get(site(b, "/versions"))).body).data.total,
      ).toBe(1);
    });

    it("la historia es inmutable: el rol app no puede modificar ni borrar versiones", async () => {
      const client = await w.h.pg.connect("app");
      try {
        await client.query("BEGIN");
        await client.query(`SELECT set_config('app.role','superadmin',true)`);
        await expect(
          client.query(`UPDATE "TenantSiteVersion" SET "note" = 'x'`),
        ).rejects.toMatchObject({ code: "42501" });
        await client.query("ROLLBACK");
        await client.query("BEGIN");
        await expect(client.query(`DELETE FROM "TenantSiteVersion"`)).rejects.toMatchObject({
          code: "42501",
        });
        await client.query("ROLLBACK");
      } finally {
        await client.end();
      }
    });
  });

  describe("vista previa protegida (L07)", () => {
    const preview = (id: string) => send("post", site(id, "/preview"), {});
    const tokenOf = (url: string) => new URL(url).searchParams.get("token")!;
    const exchange = (token: string, options?: Parameters<AdminWorld["sitePost"]>[2]) =>
      w.sitePost("/api/v1/public/site/preview", { token }, options);

    beforeEach(async () => {
      await w.q(
        `UPDATE "Tenant" SET "siteUrl" = 'https://inmo-a-site.example.com' WHERE "id" = $1`,
        [a],
      );
    });

    it("emite un token de 300 s hacia el sitio; el sitio lo canjea por el borrador, una sola vez", async () => {
      await saveDraft(a, "Borrador en vista previa");
      const res = await preview(a);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const dto = SitePreviewResponseSchema.parse(res.body).data;
      expect(dto.ttlSeconds).toBe(PREVIEW_TOKEN_TTL_SECONDS);
      expect(dto.expiresAt).toBe(new Date(w.h.clock.now().getTime() + 300_000).toISOString());
      const url = new URL(dto.url);
      expect(url.origin).toBe("https://inmo-a-site.example.com");
      const token = tokenOf(dto.url);
      // El token es una credencial: no se guarda ni se audita.
      const audit = await w.q(
        `SELECT * FROM "AuditLog" WHERE "action" = 'admin.site.preview_create'`,
      );
      expect(audit).toHaveLength(1);
      expect(JSON.stringify(audit[0])).not.toContain(token);

      const ok = await exchange(token);
      expect(ok.status, JSON.stringify(ok.body)).toBe(200);
      expect(ok.headers["cache-control"]).toBe(PREVIEW_CACHE_CONTROL);
      expect(ok.headers["x-robots-tag"]).toBe(PREVIEW_ROBOTS_TAG);
      const body = PublicSitePreviewResponseSchema.parse(ok.body).data;
      expect(body.preview).toBe(true);
      expect(body.brand.name).toBe("Borrador en vista previa");
      expect(body.version).toBe(2); // la que tendria al publicarse
      expect(body.canonicalHost).toBe("inmo-a.example.com");
      expect(JSON.stringify(body)).not.toContain("draftConfig");
      // Lo publicado sigue igual: el canje no escribe nada de la configuracion.
      expect(((await row("TenantSite", a)).publishedConfig as TenantSite).brand.name).toBe(
        "Inmobiliaria A de prueba",
      );

      // Segundo canje del mismo token: 401 (un solo uso).
      const again = await exchange(token);
      expect(again.status).toBe(401);
      expect(errorOf(again).message).toBe("No autenticado");
      expect(
        await w.q(`SELECT "jti" FROM "SitePreviewUse" WHERE "tenantId" = $1`, [a]),
      ).toHaveLength(2); // la semilla + el canje
    });

    const SESSION = "/api/v1/public/site/preview";
    const sha = (value: string) => createHash("sha256").update(value).digest("hex");
    /** Un canje nuevo (token nuevo) que devuelve la respuesta ya validada con el contrato. */
    async function newSession(options?: Parameters<AdminWorld["sitePost"]>[2]) {
      const token = tokenOf(SitePreviewResponseSchema.parse((await preview(a)).body).data.url);
      const res = await exchange(token, options);
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      return ExchangeSitePreviewResponseSchema.parse(res.body).data;
    }

    it("el canje crea una sesion guardada por la API: devuelve su id y su vencimiento (900 s) y solo guarda el hash", async () => {
      await saveDraft(a, "Borrador de la sesion");
      const session = await newSession();
      expect(session.sessionId).toHaveLength(43);
      expect(session.sessionExpiresAt).toBe(
        new Date(w.h.clock.now().getTime() + PREVIEW_SESSION_TTL_SECONDS * 1000).toISOString(),
      );
      expect(session.brand.name).toBe("Borrador de la sesion");
      const rows = await w.q(`SELECT * FROM "SitePreviewSession" WHERE "tenantId" = $1`, [a]);
      const mine = rows.find((r) => r.sessionHash === sha(session.sessionId));
      expect(mine).toBeDefined();
      // El id (credencial) no esta en ninguna columna ni en el borrador guardado.
      expect(JSON.stringify(rows)).not.toContain(session.sessionId);
      expect(JSON.stringify(await w.q(`SELECT * FROM "AuditLog"`))).not.toContain(
        session.sessionId,
      );
    });

    it("GET /public/site/preview/:sessionId devuelve el borrador mientras viva, sin consumir el jti ni extender la vida", async () => {
      await saveDraft(a, "Borrador consultable");
      const session = await newSession();
      const before = await w.q(`SELECT * FROM "SitePreviewUse" WHERE "tenantId" = $1`, [a]);
      const expiresBefore = (
        await w.q(`SELECT "expiresAt" FROM "SitePreviewSession" WHERE "sessionHash" = $1`, [
          sha(session.sessionId),
        ])
      )[0]!.expiresAt;
      for (const advance of [0, 300_000, 590_000]) {
        w.h.clock.advance(advance);
        const res = await w.siteGet(`${SESSION}/${session.sessionId}`);
        expect(res.status, JSON.stringify(res.body)).toBe(200);
        expect(res.headers["cache-control"]).toBe(PREVIEW_CACHE_CONTROL);
        expect(res.headers["x-robots-tag"]).toBe(PREVIEW_ROBOTS_TAG);
        const dto = PreviewSessionResponseSchema.parse(res.body).data;
        expect(dto.brand.name).toBe("Borrador consultable");
        expect(JSON.stringify(res.body)).not.toContain("sessionId");
      }
      expect(await w.q(`SELECT * FROM "SitePreviewUse" WHERE "tenantId" = $1`, [a])).toEqual(
        before,
      );
      expect(
        (
          await w.q(`SELECT "expiresAt" FROM "SitePreviewSession" WHERE "sessionHash" = $1`, [
            sha(session.sessionId),
          ])
        )[0]!.expiresAt,
      ).toEqual(expiresBefore);
    });

    it("DELETE /public/site/preview/:sessionId revoca la sesion (204): despues el GET da 404, y repetirlo da el mismo 404", async () => {
      await saveDraft(a, "Sesion a revocar");
      const session = await newSession();
      const other = await newSession();
      const first = await w.siteDelete(`${SESSION}/${session.sessionId}`);
      expect(first.status, JSON.stringify(first.body)).toBe(204);
      expect(first.headers["cache-control"]).toBe(PREVIEW_CACHE_CONTROL);
      expect((await w.siteGet(`${SESSION}/${session.sessionId}`)).status).toBe(404);
      // Idempotente: el estado final es el mismo y la respuesta es la del recurso inexistente.
      const again = await w.siteDelete(`${SESSION}/${session.sessionId}`);
      const missing = await w.siteDelete(`${SESSION}/${"x".repeat(43)}`);
      expect(again.status).toBe(404);
      expect(again.body).toEqual(missing.body);
      // Solo se borro esa sesion: la otra del mismo tenant sigue viva, y no queda su hash.
      expect((await w.siteGet(`${SESSION}/${other.sessionId}`)).status).toBe(200);
      expect(
        await w.q(`SELECT 1 FROM "SitePreviewSession" WHERE "sessionHash" = $1`, [
          sha(session.sessionId),
        ]),
      ).toHaveLength(0);
    });

    it("DELETE con la sesion de otro tenant, formato invalido o sin firma: mismo 404 / 401, y la sesion ajena sigue viva", async () => {
      const session = await newSession();
      const missing = await w.siteDelete(`${SESSION}/${"x".repeat(43)}`);
      const otherTenant = await w.siteDelete(`${SESSION}/${session.sessionId}`, { tenant: "b" });
      const badFormat = await w.siteDelete(`${SESSION}/corto`);
      for (const res of [otherTenant, badFormat]) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual(missing.body);
      }
      expect(
        (await w.siteDelete(`${SESSION}/${session.sessionId}`, { signWith: "none" })).status,
      ).toBe(401);
      expect((await w.siteDelete(`${SESSION}/${session.sessionId}`, { declare: b })).status).toBe(
        401,
      );
      expect((await w.siteGet(`${SESSION}/${session.sessionId}`)).status).toBe(200);
      expect(JSON.stringify(await w.q(`SELECT * FROM "AuditLog"`))).not.toContain(
        session.sessionId,
      );
    });

    it("la sesion vence a los 900 s (en el instante exacto ya no existe): 404", async () => {
      const session = await newSession();
      w.h.clock.advance(PREVIEW_SESSION_TTL_SECONDS * 1000 - 1);
      expect((await w.siteGet(`${SESSION}/${session.sessionId}`)).status).toBe(200);
      w.h.clock.advance(1);
      const expired = await w.siteGet(`${SESSION}/${session.sessionId}`);
      expect(expired.status).toBe(404);
    });

    it("inexistente, vencida, de otro tenant y con formato invalido responden el MISMO 404; sin firma, 401", async () => {
      const session = await newSession();
      const missing = await w.siteGet(`${SESSION}/${"x".repeat(43)}`);
      const otherTenant = await w.siteGet(`${SESSION}/${session.sessionId}`, { tenant: "b" });
      const badFormat = await w.siteGet(`${SESSION}/corto`);
      const traversal = await w.siteGet(`${SESSION}/..%2F..%2Fsite`);
      for (const res of [missing, otherTenant, badFormat, traversal]) {
        expect(res.status).toBe(404);
        expect(res.body).toEqual(missing.body);
      }
      w.h.clock.advance(PREVIEW_SESSION_TTL_SECONDS * 1000);
      const expired = await w.siteGet(`${SESSION}/${session.sessionId}`);
      expect(expired.status).toBe(404);
      expect(expired.body).toEqual(missing.body);
      // La firma manda: sin firma valida, o declarando otro tenant, 401 (SEC-02).
      expect(
        (await w.siteGet(`${SESSION}/${session.sessionId}`, { signWith: "none" })).status,
      ).toBe(401);
      expect((await w.siteGet(`${SESSION}/${session.sessionId}`, { declare: b })).status).toBe(401);
    });

    it("tope por tenant: al crear la sesion 21 se descarta la mas vieja; las vencidas se limpian al crear; B no se toca", async () => {
      const ids: string[] = [];
      for (let i = 0; i < PREVIEW_SESSIONS_MAX_PER_TENANT; i += 1) {
        ids.push((await newSession()).sessionId);
        w.h.clock.advance(1_000);
      }
      const count = async () =>
        (await w.q(`SELECT 1 FROM "SitePreviewSession" WHERE "tenantId" = $1`, [a])).length;
      const seededB = (await w.q(`SELECT 1 FROM "SitePreviewSession" WHERE "tenantId" = $1`, [b]))
        .length;
      // 20 propias + la de la semilla (vive 15 min reales, no vencida para el reloj falso de 2026-11-11)
      expect(await count()).toBeLessThanOrEqual(PREVIEW_SESSIONS_MAX_PER_TENANT + 1);
      const extra = await newSession();
      expect((await w.siteGet(`${SESSION}/${ids[0]!}`)).status).toBe(404); // la mas vieja se fue
      expect((await w.siteGet(`${SESSION}/${extra.sessionId}`)).status).toBe(200);
      expect((await w.siteGet(`${SESSION}/${ids[ids.length - 1]!}`)).status).toBe(200);
      // Todas vencen: la siguiente sesion limpia las vencidas.
      w.h.clock.advance(PREVIEW_SESSION_TTL_SECONDS * 1000 + 60_000);
      await w.signInRoot(); // el access token (900 s) tambien vencio con el reloj falso
      const fresh = await newSession();
      const alive = await w.q<{ sessionHash: string }>(
        `SELECT "sessionHash" FROM "SitePreviewSession" WHERE "tenantId" = $1 AND "sessionHash" = ANY($2::text[])`,
        [a, [...ids, extra.sessionId].map(sha)],
      );
      expect(alive).toEqual([]);
      expect((await w.siteGet(`${SESSION}/${fresh.sessionId}`)).status).toBe(200);
      expect(
        (await w.q(`SELECT 1 FROM "SitePreviewSession" WHERE "tenantId" = $1`, [b])).length,
      ).toBe(seededB);
    });

    it("un token vencido (mas alla de los 30 s de tolerancia) no se canjea; dentro de la tolerancia si", async () => {
      const token = tokenOf(SitePreviewResponseSchema.parse((await preview(a)).body).data.url);
      w.h.clock.advance(300_000 + 29_000);
      expect((await exchange(token)).status).toBe(200);
      const late = tokenOf(SitePreviewResponseSchema.parse((await preview(a)).body).data.url);
      w.h.clock.advance(300_000 + 31_000);
      const expired = await exchange(late);
      expect(expired.status).toBe(401);
    });

    it("el tenant sale de la firma del sitio: el token de A no sirve en el sitio de B ni con el tenant declarado de A", async () => {
      const token = tokenOf(SitePreviewResponseSchema.parse((await preview(a)).body).data.url);
      expect((await exchange(token, { tenant: "b" })).status).toBe(401);
      // Firmado con la clave de B declarando a A: la firma no valida (SEC-02).
      expect((await exchange(token, { tenant: "a", signWith: "b" })).status).toBe(401);
      expect((await exchange(token, { tenant: "a", signWith: "none" })).status).toBe(401);
      expect((await exchange(token, { tenant: "a", declare: b })).status).toBe(401);
      // Los intentos fallidos no consumieron el token: el sitio de A lo canjea.
      expect((await exchange(token)).status).toBe(200);
      expect(await w.q(`SELECT 1 FROM "SitePreviewUse" WHERE "tenantId" = $1`, [b])).toHaveLength(
        1,
      ); // solo la semilla
    });

    it("un token alterado, de otro formato o sin cuerpo valido no se canjea", async () => {
      const token = tokenOf(SitePreviewResponseSchema.parse((await preview(a)).body).data.url);
      const [payload, signature] = token.split(".") as [string, string];
      const forged = Buffer.from(
        JSON.stringify({
          ...JSON.parse(Buffer.from(payload, "base64url").toString("utf8")),
          tenantId: b,
        }),
      ).toString("base64url");
      for (const bad of [
        `${forged}.${signature}`,
        `${payload}.${"A".repeat(43)}`,
        `${payload}x.${signature}`,
      ]) {
        expect((await exchange(bad, { tenant: "b" })).status, bad.slice(0, 20)).toBe(401);
      }
      for (const body of [{}, { token: "corto" }, { token, extra: 1 }, { token: 5 }]) {
        const res = await w.sitePost("/api/v1/public/site/preview", body);
        expect(res.status, JSON.stringify(body).slice(0, 30)).toBe(422);
      }
      expect((await exchange(token)).status).toBe(200);
    });

    it("sin direccion https del sitio o sin configuracion no hay vista previa (409); tenant inexistente 404", async () => {
      await w.q(`UPDATE "Tenant" SET "siteUrl" = NULL WHERE "id" = $1`, [a]);
      expect((await preview(a)).status).toBe(409);
      await w.q(
        `UPDATE "Tenant" SET "siteUrl" = 'http://inmo-a-site.example.com' WHERE "id" = $1`,
        [a],
      );
      expect((await preview(a)).status).toBe(409);
      await w.q(
        `UPDATE "Tenant" SET "siteUrl" = 'https://inmo-a-site.example.com' WHERE "id" = $1`,
        [a],
      );
      await w.q(
        `UPDATE "TenantSite" SET "draftConfig" = NULL, "publishedConfig" = NULL, "publishedVersion" = 0, "publishedAt" = NULL WHERE "tenantId" = $1`,
        [a],
      );
      expect((await preview(a)).status).toBe(409);
      expect((await preview(NO_TENANT)).status).toBe(404);
      expect((await send("post", site(a, "/preview"), { tenantId: b })).status).toBe(422);
    });

    it("las filas de jti vencidas se borran al canjear otro token", async () => {
      await w.q(
        `INSERT INTO "SitePreviewUse" ("tenantId","jti","expiresAt") VALUES ($1, gen_random_uuid(), '2020-01-01T00:00:00Z')`,
        [a],
      );
      const token = tokenOf(SitePreviewResponseSchema.parse((await preview(a)).body).data.url);
      expect((await exchange(token)).status).toBe(200);
      const expired = await w.q(
        `SELECT 1 FROM "SitePreviewUse" WHERE "tenantId" = $1 AND "expiresAt" < '2021-01-01'`,
        [a],
      );
      expect(expired).toHaveLength(0);
    });
  });
});
