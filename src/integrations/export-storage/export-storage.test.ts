import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import {
  CloudinaryExportStorage,
  ExportStorageError,
  FakeExportStorage,
  createExportStorage,
  exportKeyFor,
  isExportKey,
} from "./index.js";

const TENANT = "11111111-1111-4111-8111-111111111111";
const EXPORT = "22222222-2222-4222-8222-222222222222";
const KEY = exportKeyFor(TENANT, EXPORT);
const SECRET = ["secreto", "de", "prueba", "cloudinary"].join("-");

describe("claves de exportacion", () => {
  it("solo `smartprop/<tenant>/exports/<id>.zip`", () => {
    expect(isExportKey(KEY)).toBe(true);
    for (const bad of [
      "",
      "x.zip",
      `smartprop/${TENANT}/exports/../x.zip`,
      `smartprop/${TENANT}/properties/${EXPORT}.zip`,
      `${KEY}.exe`,
      `https://evil.test/${KEY}`,
    ]) {
      expect(isExportKey(bad), bad).toBe(false);
    }
  });
});

describe("FakeExportStorage", () => {
  it("guarda, firma y 'descarga' con vencimiento; una firma alterada no entrega nada", async () => {
    const fake = new FakeExportStorage();
    await fake.put({ key: KEY, body: Buffer.from("zip"), contentType: "application/zip" });
    const url = await fake.signedDownloadUrl(KEY, new Date("2026-11-11T12:15:00Z"));
    expect(url.startsWith("https://")).toBe(true);
    expect(fake.fetch(url, new Date("2026-11-11T12:14:00Z"))?.toString()).toBe("zip");
    expect(fake.fetch(url, new Date("2026-11-11T12:16:00Z"))).toBeNull();
    expect(
      fake.fetch(
        url.replace(/signature=[0-9a-f]+/, "signature=00"),
        new Date("2026-11-11T12:14:00Z"),
      ),
    ).toBeNull();
    await fake.delete(KEY);
    expect(fake.fetch(url, new Date("2026-11-11T12:14:00Z"))).toBeNull();
    // Borrar algo que no existe no es un error.
    await expect(fake.delete(KEY)).resolves.toBeUndefined();
  });

  it("rechaza claves invalidas y simula la caida del almacen", async () => {
    const fake = new FakeExportStorage();
    await expect(
      fake.put({ key: "x.zip", body: Buffer.from("x"), contentType: "x" }),
    ).rejects.toMatchObject({ code: "rejected" });
    fake.unavailable = true;
    await expect(fake.signedDownloadUrl(KEY, new Date())).rejects.toBeInstanceOf(
      ExportStorageError,
    );
    expect(createExportStorage(undefined)).toBeInstanceOf(FakeExportStorage);
    expect(createExportStorage({ cloudName: "n", apiKey: "k", apiSecret: SECRET })).toBeInstanceOf(
      CloudinaryExportStorage,
    );
  });
});

describe("CloudinaryExportStorage (fetch inyectado: nunca llama a Cloudinary)", () => {
  const now = () => Date.UTC(2026, 10, 11, 12, 0, 0);
  const make = (fetchImpl: typeof fetch) =>
    new CloudinaryExportStorage({
      cloudName: "nube",
      apiKey: "key123",
      apiSecret: SECRET,
      fetchImpl,
      now,
    });

  it("sube un archivo PRIVADO y firmado a la carpeta del tenant", async () => {
    const fetchImpl = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    await make(fetchImpl).put({
      key: KEY,
      body: Buffer.from("zip"),
      contentType: "application/zip",
    });
    const [url, init] = fetchImpl.mock.calls[0] as [string, RequestInit];
    expect(url).toBe("https://api.cloudinary.com/v1_1/nube/raw/upload");
    expect(init.method).toBe("POST");
    expect(init.redirect).toBe("error");
    const form = init.body as FormData;
    expect(form.get("type")).toBe("private");
    expect(form.get("public_id")).toBe(KEY);
    const timestamp = String(Math.floor(now() / 1000));
    const expected = createHash("sha1")
      .update(`public_id=${KEY}&timestamp=${timestamp}&type=private${SECRET}`)
      .digest("hex");
    expect(form.get("signature")).toBe(expected);
    // El secreto no viaja, solo la firma.
    expect([...form.values()].map(String).join("|")).not.toContain(SECRET);
  });

  it("la URL de descarga lleva vencimiento firmado y nunca el secreto", async () => {
    const url = await make(vi.fn()).signedDownloadUrl(KEY, new Date("2026-11-11T12:15:00Z"));
    const parsed = new URL(url);
    expect(parsed.origin + parsed.pathname).toBe(
      "https://api.cloudinary.com/v1_1/nube/raw/download",
    );
    expect(parsed.searchParams.get("expires_at")).toBe(
      String(Date.UTC(2026, 10, 11, 12, 15) / 1000),
    );
    expect(parsed.searchParams.get("type")).toBe("private");
    expect(url).not.toContain(SECRET);
    const expected = createHash("sha1")
      .update(
        `expires_at=${parsed.searchParams.get("expires_at")}&public_id=${KEY}&timestamp=${parsed.searchParams.get("timestamp")}&type=private${SECRET}`,
      )
      .digest("hex");
    expect(parsed.searchParams.get("signature")).toBe(expected);
  });

  it("borra con la Admin API; 404 es exito; el resto de los rechazos son errores", async () => {
    const ok = vi.fn().mockResolvedValue(new Response("{}", { status: 200 }));
    await make(ok).delete(KEY);
    const [url, init] = ok.mock.calls[0] as [string, RequestInit];
    expect(url).toContain("/v1_1/nube/resources/raw/private?public_ids%5B%5D=");
    expect(init.method).toBe("DELETE");
    expect(
      String((init.headers as Record<string, string>).Authorization).startsWith("Basic "),
    ).toBe(true);
    await expect(
      make(vi.fn().mockResolvedValue(new Response("", { status: 404 }))).delete(KEY),
    ).resolves.toBeUndefined();
    await expect(
      make(vi.fn().mockResolvedValue(new Response("", { status: 401 }))).delete(KEY),
    ).rejects.toMatchObject({ code: "rejected" });
  });

  it("5xx, 429 y fallas de red son `unavailable` y ningun error lleva claves, URL ni el cuerpo", async () => {
    for (const fetchImpl of [
      vi.fn().mockResolvedValue(new Response("cuerpo secreto", { status: 503 })),
      vi.fn().mockResolvedValue(new Response("", { status: 429 })),
      vi.fn().mockRejectedValue(new Error(`boom https://api.cloudinary.com ${SECRET}`)),
    ]) {
      const error = (await make(fetchImpl)
        .put({ key: KEY, body: Buffer.from("x"), contentType: "application/zip" })
        .catch((e: unknown) => e)) as ExportStorageError;
      expect(error.code).toBe("unavailable");
      expect(error.message).not.toMatch(/https?:|cuerpo secreto|secreto-de-prueba/);
    }
  });

  it("una clave invalida ni siquiera sale por la red", async () => {
    const fetchImpl = vi.fn();
    const storage = make(fetchImpl);
    await expect(
      storage.put({ key: "../x", body: Buffer.from("x"), contentType: "x" }),
    ).rejects.toMatchObject({ code: "rejected" });
    await expect(storage.signedDownloadUrl("../x", new Date())).rejects.toMatchObject({
      code: "rejected",
    });
    await expect(storage.delete("../x")).rejects.toMatchObject({ code: "rejected" });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
