import type { Request, Response } from "express";
import { describe, expect, it } from "vitest";
import { clearCookie, COOKIE_NAMES, readCookie, setCookie } from "./cookies.js";

function fakeResponse() {
  const headers: string[] = [];
  const res = {
    append: (name: string, value: string) => {
      expect(name).toBe("Set-Cookie");
      headers.push(value);
    },
  } as unknown as Response;
  return { res, headers };
}

const req = (cookie?: string): Request => ({ headers: { cookie } }) as unknown as Request;

describe("cookies de sesion", () => {
  it("todas son HttpOnly, Secure y SameSite=Lax, con ambito y vida acotados", () => {
    const { res, headers } = fakeResponse();
    setCookie(res, "access", "abc.def_ghi.j", 900);
    setCookie(res, "refresh", "tok_en-1", 2_592_000);
    setCookie(res, "challenge", "uid.123.sig", 300);
    expect(headers).toHaveLength(3);
    for (const header of headers) {
      expect(header).toMatch(/; HttpOnly/);
      expect(header).toMatch(/; Secure/);
      expect(header).toMatch(/; SameSite=Lax/);
      expect(header).not.toMatch(/Domain=/);
    }
    expect(headers[0]).toBe(
      "sp_access=abc.def_ghi.j; Max-Age=900; Path=/; HttpOnly; Secure; SameSite=Lax",
    );
    expect(headers[1]).toContain("Path=/api/v1/auth;");
    expect(headers[2]).toContain("Path=/api/v1/auth/login/2fa;");
    expect(headers[2]).toContain("Max-Age=300");
  });

  it("borrar una cookie la vence con el mismo ambito", () => {
    const { res, headers } = fakeResponse();
    clearCookie(res, "refresh");
    expect(headers[0]).toBe(
      "sp_refresh=; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; Path=/api/v1/auth; HttpOnly; Secure; SameSite=Lax",
    );
  });

  it("no permite valores que rompan el header", () => {
    const { res } = fakeResponse();
    for (const value of ["a;b", "a b", "a\r\nSet-Cookie: x=1", "", "a=b"]) {
      expect(() => setCookie(res, "access", value, 10), JSON.stringify(value)).toThrow();
    }
  });

  it("lee una cookie por nombre, ignora las demas y los valores raros", () => {
    expect(readCookie(req("a=1; sp_refresh=tok-1_x; b=2"), "refresh")).toBe("tok-1_x");
    expect(readCookie(req("sp_refreshX=zzz"), "refresh")).toBeUndefined();
    expect(readCookie(req("xsp_refresh=zzz"), "refresh")).toBeUndefined();
    expect(readCookie(req(undefined), "refresh")).toBeUndefined();
    expect(readCookie(req(""), "refresh")).toBeUndefined();
    expect(readCookie(req("sp_refresh="), "refresh")).toBeUndefined();
    expect(readCookie(req('sp_refresh="quoted value"'), "refresh")).toBeUndefined();
    expect(readCookie(req("sp_refresh=a".padEnd(5000, "a")), "refresh")).toBeUndefined();
    // Si el nombre se repite, se toma la primera.
    expect(readCookie(req("sp_refresh=uno; sp_refresh=dos"), "refresh")).toBe("uno");
    expect(Object.values(COOKIE_NAMES)).toEqual(["sp_access", "sp_refresh", "sp_2fa", "sp_google"]);
  });
});
