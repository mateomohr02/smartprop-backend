import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { rateLimitIp } from "./rateLimit.middleware.js";

describe("rateLimitIp · clave de IP del rate limit", () => {
  it("IPv4 tal cual", () => {
    expect(rateLimitIp("203.0.113.7")).toBe("203.0.113.7");
  });

  it("IPv6 se agrupa por /64: direcciones del mismo abonado dan la misma clave", () => {
    const a = rateLimitIp("2001:db8:abcd:12:1:2:3:4");
    const b = rateLimitIp("2001:DB8:abcd:0012:ffff:ffff:ffff:ffff");
    const c = rateLimitIp("2001:db8:abcd:12::1");
    expect(a).toBe("2001:db8:abcd:12::/64");
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  it("IPv6 de otra red /64 da otra clave", () => {
    expect(rateLimitIp("2001:db8:abcd:13::1")).not.toBe(rateLimitIp("2001:db8:abcd:12::1"));
  });

  it("expande :: en todas sus posiciones", () => {
    expect(rateLimitIp("::1")).toBe("0:0:0:0::/64");
    expect(rateLimitIp("2001:db8::")).toBe("2001:db8:0:0::/64");
    expect(rateLimitIp("fe80::1%eth0")).toBe("fe80:0:0:0::/64");
  });

  it("IPv6 mapeada a IPv4 se trata como la IPv4", () => {
    expect(rateLimitIp("::ffff:203.0.113.7")).toBe("203.0.113.7");
    expect(rateLimitIp("::ffff:cb00:7107")).toBe("203.0.113.7");
  });

  it("sin IP no hay clave; un formato raro se conserva (se limita igual)", () => {
    expect(rateLimitIp(undefined)).toBeUndefined();
    expect(rateLimitIp("")).toBeUndefined();
    expect(rateLimitIp("no-es-una-ip")).toBe("no-es-una-ip");
    expect(rateLimitIp("1:2:3:4:5:6:7:8:9")).toBe("1:2:3:4:5:6:7:8:9");
  });
});

describe("trust proxy configurable (numero exacto de saltos)", () => {
  const ipOf = async (hops: number | boolean, header: string) => {
    const app = express();
    app.set("trust proxy", hops);
    app.get("/ip", (req, res) => {
      res.json({ ip: req.ip });
    });
    return (await request(app).get("/ip").set("X-Forwarded-For", header)).body.ip as string;
  };

  it("con 0 saltos ignora X-Forwarded-For (el cliente no fija su IP)", async () => {
    expect(await ipOf(0, "198.51.100.9")).not.toBe("198.51.100.9");
  });

  it("con 1 salto toma la IP que agrego el proxy de confianza, no la que inyecto el cliente", async () => {
    expect(await ipOf(1, "6.6.6.6, 198.51.100.9")).toBe("198.51.100.9");
  });
});
