import { describe, expect, it } from "vitest";
import { SMARTPROP_EMAIL_THEME, type EmailTheme } from "./email-theme.js";
import { escapeHtml, renderEmailHtml, safeActionUrl } from "./html-layout.js";

const THEME: EmailTheme = {
  primary: "#B5121B",
  onPrimary: "#FFFFFF",
  brandName: "Inmobiliaria Alfa",
  logoUrl: null,
};

const base = {
  theme: THEME,
  title: "Asunto",
  blocks: [{ kind: "paragraph", text: "Hola" }],
} as const;

describe("escapeHtml", () => {
  it("escapa los cinco caracteres del marcado", () => {
    expect(escapeHtml(`<a href="x" onclick='y'>&</a>`)).toBe(
      "&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;",
    );
  });
});

describe("renderEmailHtml · estructura", () => {
  const html = renderEmailHtml({
    ...base,
    heading: "Titulo",
    action: { label: "Ir", url: "https://app.example.com/x" },
  });

  it("es un documento de email: tablas, 600 px, estilos en linea y sin recursos remotos", () => {
    expect(html.startsWith("<!doctype html>")).toBe(true);
    expect(html).toContain('<meta name="viewport"');
    expect(html).toContain("max-width:600px");
    expect(html).toContain('role="presentation"');
    expect(html).toContain('bgcolor="#B5121B"');
    expect(html).not.toMatch(/<script/i);
    expect(html).not.toMatch(/<link\b/i);
    expect(html).not.toMatch(/@import|@font-face|url\(/i);
    expect(html).not.toMatch(/<img\b/i);
    // El unico <style> es estatico, con el modo oscuro.
    expect(html.match(/<style>/g)).toHaveLength(1);
    expect(html).toContain("prefers-color-scheme:dark");
    expect(html).toContain('<meta name="color-scheme" content="light dark">');
  });

  it("el encabezado usa el primario y el nombre; el boton, el primario y su texto", () => {
    expect(html).toMatch(
      /<td class="sp-pad" bgcolor="#B5121B" style="[^"]*background-color:#B5121B/,
    );
    expect(html).toContain("Inmobiliaria Alfa");
    expect(html).toMatch(
      /<a href="https:\/\/app\.example\.com\/x"[^>]*color:#FFFFFF;text-decoration:none/,
    );
    expect(html).toMatch(/<td align="center" bgcolor="#B5121B"/);
    // Pie neutro con el nombre.
    expect(html).toMatch(/color:#57606A;">Inmobiliaria Alfa/);
  });

  it("sin accion no hay boton; sin logo, solo el nombre", () => {
    const plain = renderEmailHtml(base);
    expect(plain).not.toContain("<a ");
    expect(plain).not.toContain("<img");
  });

  it("con logo: <img> https con alt = nombre y fondo blanco propio", () => {
    const withLogo = renderEmailHtml({
      ...base,
      theme: {
        ...THEME,
        logoUrl:
          "https://res.cloudinary.com/demo/image/upload/f_png,h_96,c_fit/smartprop/t/logo.png",
      },
    });
    expect(withLogo).toMatch(
      /<img src="https:\/\/res\.cloudinary\.com\/demo\/[^"]+" alt="Inmobiliaria Alfa"/,
    );
    expect(withLogo).toContain("background-color:#FFFFFF");
  });

  it("incluye los bloques: campos, cita y nota", () => {
    const out = renderEmailHtml({
      ...base,
      blocks: [
        { kind: "fields", rows: [{ label: "Nombre", value: "Juana" }] },
        { kind: "quote", label: "Mensaje", text: "linea 1\nlinea 2" },
        { kind: "note", text: "chico" },
      ],
    });
    expect(out).toContain(">Nombre<");
    expect(out).toContain(">Juana<");
    expect(out).toContain("linea 1<br>linea 2");
    expect(out).toContain(">chico<");
  });

  it("el idioma del documento sale de una lista corta; un valor raro cae a es", () => {
    expect(renderEmailHtml({ ...base, lang: "pt" })).toContain('<html lang="pt"');
    expect(renderEmailHtml({ ...base, lang: 'es" onload="x' })).toContain('<html lang="es"');
  });
});

describe("renderEmailHtml · seguridad", () => {
  const HOSTILE = `<script>alert(1)</script><img src=x onerror=alert(2)>"'&`;

  it("escapa todo texto: nombre, titulo, campos, cita, notas, etiqueta del boton y pie", () => {
    const out = renderEmailHtml({
      theme: { ...THEME, brandName: HOSTILE },
      title: HOSTILE,
      heading: HOSTILE,
      preheader: HOSTILE,
      blocks: [
        { kind: "paragraph", text: HOSTILE },
        { kind: "fields", rows: [{ label: HOSTILE, value: HOSTILE }] },
        { kind: "quote", label: HOSTILE, text: HOSTILE },
        { kind: "note", text: HOSTILE },
      ],
      action: { label: HOSTILE, url: "https://app.example.com/x" },
      footerNote: HOSTILE,
    });
    expect(out).not.toContain("<script>");
    expect(out).not.toMatch(/<img\b/i);
    expect(out).not.toMatch(/<[^>]*\sonerror=/i); // ningun atributo inyectado
    expect(out).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    // Cada ocurrencia del texto hostil esta escapada: ninguna `<` de marcado queda sin etiqueta conocida.
    const tags = [...out.matchAll(/<\/?([a-zA-Z!][a-zA-Z0-9-]*)/g)].map((m) => m[1]!.toLowerCase());
    const allowed = new Set([
      "!doctype",
      "html",
      "head",
      "meta",
      "title",
      "style",
      "body",
      "div",
      "table",
      "tr",
      "td",
      "a",
      "br",
      "!--",
      "!",
      "xml",
      "o",
    ]);
    for (const tag of tags) expect(allowed.has(tag), tag).toBe(true);
  });

  it("colores: solo #RRGGBB; un valor invalido lanza en vez de renderizar", () => {
    expect(() => renderEmailHtml({ ...base, theme: { ...THEME, primary: "red" } })).toThrow(
      RangeError,
    );
    expect(() =>
      renderEmailHtml({ ...base, theme: { ...THEME, onPrimary: "#fff;background:url(x)" } }),
    ).toThrow(RangeError);
    expect(() =>
      renderEmailHtml({ ...base, theme: { ...THEME, primary: '#000000" onload="x' } }),
    ).toThrow(RangeError);
  });

  it("la URL del boton: solo http(s) sin credenciales", () => {
    for (const bad of [
      "javascript:alert(1)",
      "data:text/html,x",
      "//evil.example",
      "/ruta",
      "https://u:p@x.example",
      "no url",
    ]) {
      expect(() => safeActionUrl(bad), bad).toThrow(RangeError);
      expect(() => renderEmailHtml({ ...base, action: { label: "x", url: bad } })).toThrow(
        RangeError,
      );
    }
    expect(safeActionUrl("http://localhost:3001/smartprop/panel/leads")).toBe(
      "http://localhost:3001/smartprop/panel/leads",
    );
  });

  it("una URL con comillas o angulos se escapa en el atributo", () => {
    const out = renderEmailHtml({
      ...base,
      action: { label: "x", url: 'https://app.example.com/a?x="><script>' },
    });
    expect(out).not.toContain("<script>");
    expect(out).not.toMatch(/href="[^"]*"[^>]*><script/);
  });

  it("tema SmartProp por defecto: azul con texto blanco", () => {
    const out = renderEmailHtml({ ...base, theme: SMARTPROP_EMAIL_THEME });
    expect(out).toContain('bgcolor="#0046CE"');
    expect(out).toContain("SmartProp");
  });
});
