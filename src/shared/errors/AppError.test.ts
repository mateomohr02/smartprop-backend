import { describe, expect, it } from "vitest";
import { AppError } from "./AppError.js";

describe("AppError", () => {
  it("marca 4xx como fail", () => {
    const error = new AppError("no existe", 404);
    expect(error).toBeInstanceOf(Error);
    expect(error.statusCode).toBe(404);
    expect(error.status).toBe("fail");
    expect(error.isOperational).toBe(true);
    expect(error.message).toBe("no existe");
  });

  it("marca 5xx como error y conserva el detalle", () => {
    const error = new AppError("falla", 503, [{ field: "x", message: "m" }]);
    expect(error.status).toBe("error");
    expect(error.errors).toEqual([{ field: "x", message: "m" }]);
  });
});
