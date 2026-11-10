import type { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { catchAsync } from "./catchAsync.js";

const req = {} as Request;
const res = {} as Response;

describe("catchAsync", () => {
  it("pasa al next el rechazo de un handler async", async () => {
    const error = new Error("boom");
    const next = vi.fn() as unknown as NextFunction;
    catchAsync(async () => {
      throw error;
    })(req, res, next);
    await new Promise((resolve) => setImmediate(resolve));
    expect(next).toHaveBeenCalledWith(error);
  });

  it("pasa al next un throw sincrono", () => {
    const error = new Error("sync");
    const next = vi.fn() as unknown as NextFunction;
    catchAsync(() => {
      throw error;
    })(req, res, next);
    expect(next).toHaveBeenCalledWith(error);
  });

  it("no llama a next con error si el handler termina bien", async () => {
    const next = vi.fn() as unknown as NextFunction;
    catchAsync(async () => "ok")(req, res, next);
    await new Promise((resolve) => setImmediate(resolve));
    expect(next).not.toHaveBeenCalled();
  });
});
