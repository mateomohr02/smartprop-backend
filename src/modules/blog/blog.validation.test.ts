import type { Request, Response } from "express";
import { describe, expect, it } from "vitest";
import { validatePostBody } from "./blog.validation.js";

const TENANT_A = "3f2b8c1e-5d4a-4b6e-9a7c-1d2e3f4a5b6c";
const TENANT_B = "4a3c9d2f-6e5b-4c7f-8b8d-2e3f4a5b6c7d";

const para = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
const doc = (...blocks: unknown[]) => ({ type: "doc", content: blocks });
const translation = (contentJson: unknown) => ({
  locale: "es",
  title: "Un titulo de prueba",
  contentJson,
});

/** Corre el middleware con la sesion dada y devuelve el error (si hubo) y el body resultante. */
function run(
  kind: "create" | "update",
  tenantId: string | null,
  body: unknown,
): { error: unknown; body: unknown } {
  const req = { body } as Request;
  const res = {
    locals: { session: { userId: "u", tenantId, role: "owner" } },
  } as unknown as Response;
  let error: unknown;
  validatePostBody(kind)(req, res, (arg?: unknown) => {
    error = arg;
  });
  return { error, body: req.body };
}

const fields = (error: unknown): string[] =>
  ((error as { errors?: Array<{ field?: string }> }).errors ?? []).map((e) => e.field ?? "");

describe("validatePostBody (segunda pasada con el tenant de la SESION)", () => {
  it("una imagen de la carpeta del blog del propio tenant pasa", () => {
    const image = {
      type: "image",
      attrs: { cloudinaryId: `smartprop/${TENANT_A}/blog/plano`, alt: "Plano" },
    };
    const out = run("create", TENANT_A, {
      coverCloudinaryId: `smartprop/${TENANT_A}/blog/portada`,
      translations: [translation(doc(para("hola"), image))],
    });
    expect(out.error).toBeUndefined();
  });

  it("la misma imagen con la sesion de OTRO tenant se rechaza con la ruta del problema (portada y cuerpo)", () => {
    const image = {
      type: "image",
      attrs: { cloudinaryId: `smartprop/${TENANT_A}/blog/plano`, alt: "Plano" },
    };
    const body = run("create", TENANT_B, {
      coverCloudinaryId: `smartprop/${TENANT_A}/blog/portada`,
      translations: [translation(doc(para("hola"), image))],
    });
    expect(body.error).toMatchObject({ statusCode: 422 });
    const paths = fields(body.error);
    expect(paths).toContain("coverCloudinaryId");
    expect(paths.some((p) => p.startsWith("translations.0.contentJson"))).toBe(true);
  });

  it("deja en req.body SOLO la salida normalizada (no la entrada): marcas ordenadas, rel forzado, defaults", () => {
    const out = run("update", TENANT_A, {
      translations: [
        translation(
          doc({
            type: "paragraph",
            content: [
              { type: "text", text: "" },
              {
                type: "text",
                text: "enlace",
                marks: [{ type: "link", attrs: { href: "https://ejemplo.com" } }, { type: "bold" }],
              },
            ],
          }),
        ),
      ],
    });
    expect(out.error).toBeUndefined();
    const stored = (
      out.body as { translations: Array<{ contentJson: unknown; status: string; excerpt: string }> }
    ).translations[0]!;
    expect(stored).not.toHaveProperty("status");
    expect(stored.excerpt).toBe("");
    expect(stored.contentJson).toEqual({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            {
              type: "text",
              text: "enlace",
              marks: [
                { type: "bold" },
                {
                  type: "link",
                  attrs: {
                    href: "https://ejemplo.com",
                    target: "_blank",
                    rel: "noopener noreferrer",
                  },
                },
              ],
            },
          ],
        },
      ],
    });
  });

  it("contenido hostil -> 422 sin repetir el valor y sin tocar el body", () => {
    const hostile = doc({
      type: "paragraph",
      content: [
        {
          type: "text",
          text: "x",
          marks: [{ type: "link", attrs: { href: "javascript:alert(1)" } }],
        },
      ],
    });
    const body = { translations: [translation(hostile)] };
    const out = run("create", TENANT_A, body);
    expect(out.error).toMatchObject({ statusCode: 422 });
    expect(JSON.stringify(out.error)).not.toContain("alert(1)");
    expect(out.body).toBe(body);
  });

  it("sin tenant en la sesion (nunca deberia pasar en el panel) falla cerrado con 422, no valida contra un tenant inventado", () => {
    const out = run("create", null, { translations: [translation(doc(para("hola")))] });
    expect(out.error).toMatchObject({ statusCode: 422 });
  });

  it("el tenant sale SOLO de la sesion: un tenantId en el body no cambia la carpeta permitida", () => {
    const image = {
      type: "image",
      attrs: { cloudinaryId: `smartprop/${TENANT_B}/blog/plano`, alt: "Plano" },
    };
    const out = run("create", TENANT_A, {
      tenantId: TENANT_B,
      translations: [translation(doc(para("hola"), image))],
    });
    expect(out.error).toMatchObject({ statusCode: 422 });
  });

  it("en una edicion, una traduccion sin `status` queda sin status (se conserva el actual); con status se respeta; en el alta rige draft", () => {
    const t = (extra: object) => ({
      locale: "es",
      title: "Un titulo de prueba",
      contentJson: doc(para("hola")),
      ...extra,
    });
    type Out = { translations: Array<{ status?: string }> };
    const upd = run("update", TENANT_A, {
      translations: [t({}), t({ locale: "pt", status: "approved" })],
    });
    const list = (upd.body as Out).translations;
    expect(list[0]).not.toHaveProperty("status");
    expect(list[1]!.status).toBe("approved");
    const created = run("create", TENANT_A, { translations: [t({})] });
    expect((created.body as Out).translations[0]!.status).toBe("draft");
  });
});
