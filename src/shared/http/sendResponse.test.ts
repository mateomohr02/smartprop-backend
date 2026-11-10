import type { Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { sendResponse } from "./sendResponse.js";

function fakeRes() {
  const json = vi.fn();
  const status = vi.fn(() => ({ json }));
  return { res: { status } as unknown as Response, status, json };
}

describe("sendResponse", () => {
  it("responde { status, data } sin message", () => {
    const { res, status, json } = fakeRes();
    sendResponse(res, 201, { id: "1" });
    expect(status).toHaveBeenCalledWith(201);
    expect(json).toHaveBeenCalledWith({ status: "success", data: { id: "1" } });
  });

  it("incluye message y admite data null", () => {
    const { res, json } = fakeRes();
    sendResponse(res, 200, null, "listo");
    expect(json).toHaveBeenCalledWith({ status: "success", data: null, message: "listo" });
  });
});
