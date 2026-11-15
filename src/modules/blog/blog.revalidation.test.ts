import { PostRevalidatePayloadSchema, postRevalidateTags } from "@smartprop/shared";
import { describe, expect, it } from "vitest";
import { OutboxPayloadSchema } from "../../shared/outbox/index.js";
import {
  AdminAlertPayloadError,
  describeAdminAlert,
} from "../../worker/handlers/admin-alert.handler.js";
import { DEFAULT_BLOG_CONFIG, resolveBlogConfig } from "./blog.config.js";

const TENANT = "3f2b8c1e-5d4a-4b6e-9a7c-1d2e3f4a5b6c";
const POST = "4a3c9d2f-6e5b-4c7f-8b8d-2e3f4a5b6c7d";
const PROPERTY = "5b4d0e3a-7f6c-4d8a-9c9e-3f4a5b6c7d8e";

describe("payload del job `revalidate` de una nota (L08)", () => {
  it("cumple la lista blanca del outbox: solo `postId` y la etiqueta `event` (ni PII ni tenant)", () => {
    for (const event of ["post.created", "post.updated", "post.published", "post.archived"]) {
      const payload = PostRevalidatePayloadSchema.parse({ postId: POST, event });
      expect(OutboxPayloadSchema.safeParse(payload).success, event).toBe(true);
    }
  });

  it("rechaza claves de mas, un evento desconocido y un id que no es UUID", () => {
    for (const bad of [
      { postId: POST, event: "post.updated", titulo: "x" },
      { postId: POST, event: "post.hackeado" },
      { postId: "no-es-uuid", event: "post.updated" },
      { postId: POST },
      { event: "post.updated" },
    ]) {
      expect(PostRevalidatePayloadSchema.safeParse(bad).success, JSON.stringify(bad)).toBe(false);
    }
  });

  it("los tags son los del contrato compartido: lista, sitemap y detalle de ESA nota, con el tenant del job", () => {
    expect(postRevalidateTags(TENANT, { postId: POST, event: "post.published" })).toEqual([
      `tenant:${TENANT}:posts`,
      `tenant:${TENANT}:sitemap`,
      `post:${POST}`,
    ]);
  });
});

describe("admin_alert de revalidacion fallida (inmueble o nota)", () => {
  it("acepta `{ postId, event: revalidation.failed }` de un job de tenant y expone solo el id", () => {
    expect(describeAdminAlert({ postId: POST, event: "revalidation.failed" }, TENANT)).toEqual({
      alert: "revalidation.failed",
      ids: { postId: POST },
    });
  });

  it("sigue aceptando la forma de inmuebles (compatibilidad, expand/contract)", () => {
    expect(
      describeAdminAlert({ propertyId: PROPERTY, event: "revalidation.failed" }, TENANT),
    ).toEqual({
      alert: "revalidation.failed",
      ids: { propertyId: PROPERTY },
    });
  });

  it("rechaza ambos ids juntos, un job global, un evento distinto y datos personales", () => {
    for (const [payload, tenant] of [
      [{ postId: POST, propertyId: PROPERTY, event: "revalidation.failed" }, TENANT],
      [{ postId: POST, event: "revalidation.failed" }, null],
      [{ postId: POST, event: "otro.evento" }, TENANT],
      [{ postId: POST, event: "revalidation.failed", title: "Mi nota" }, TENANT],
    ] as const) {
      expect(() => describeAdminAlert({ ...payload }, tenant), JSON.stringify(payload)).toThrow(
        AdminAlertPayloadError,
      );
    }
  });
});

describe("resolveBlogConfig", () => {
  it("usa los valores por defecto y deja pisar solo lo indicado", () => {
    expect(resolveBlogConfig(undefined)).toEqual(DEFAULT_BLOG_CONFIG);
    expect(resolveBlogConfig({ writePerUserPerMinute: 5 })).toEqual({
      ...DEFAULT_BLOG_CONFIG,
      writePerUserPerMinute: 5,
    });
  });
});
