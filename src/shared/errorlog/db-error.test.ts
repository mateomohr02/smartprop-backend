import { describe, expect, it } from "vitest";
import { databaseErrorInfo, describeDatabaseError, stackWithoutMessage } from "./db-error.js";

function sequelizeError(name: string, message: string, parent: Record<string, unknown>): Error {
  return Object.assign(new Error(message), { name, parent });
}

describe("databaseErrorInfo (hallazgo 3)", () => {
  it("de un error de datos (clase 22) conserva solo SQLSTATE, constraint, tabla y columna", () => {
    const error = sequelizeError(
      "SequelizeDatabaseError",
      'invalid input syntax for type uuid: "juan.perez@example.com"',
      {
        code: "22P02",
        detail: "Key (email)=(juan.perez@example.com)",
        table: "User",
        column: "id",
      },
    );
    const info = databaseErrorInfo(error);
    expect(info).toEqual({ sqlState: "22P02", table: "User", column: "id" });
    const text = describeDatabaseError(info!);
    expect(text).toBe("database error SQLSTATE 22P02 table=User column=id");
    expect(text).not.toContain("juan");
  });

  it("clase 23 (integridad) con constraint", () => {
    const error = sequelizeError(
      "SequelizeUniqueConstraintError",
      "Validation error: x@example.com",
      { code: "23505", constraint: "User_emailNorm_key", table: "User" },
    );
    expect(databaseErrorInfo(error)).toEqual({
      sqlState: "23505",
      constraint: "User_emailNorm_key",
      table: "User",
    });
  });

  it("un error de pg sin envoltorio Sequelize, con clase 22 o 23, tambien cuenta", () => {
    expect(databaseErrorInfo(Object.assign(new Error("x"), { code: "23502" }))).toEqual({
      sqlState: "23502",
    });
    expect(databaseErrorInfo(Object.assign(new Error("x"), { code: "22003" }))).toEqual({
      sqlState: "22003",
    });
  });

  it("un Sequelize*Error sin SQLSTATE (ej. conexion) tambien se trata como de base de datos", () => {
    expect(databaseErrorInfo(sequelizeError("SequelizeConnectionError", "password=x", {}))).toEqual(
      {},
    );
  });

  it("descarta identificadores que no parecen nombres de esquema", () => {
    const error = sequelizeError("SequelizeDatabaseError", "x", {
      code: "23505",
      table: "User; DROP",
      column: "juan perez@example.com",
      constraint: "ok_name",
    });
    expect(databaseErrorInfo(error)).toEqual({ sqlState: "23505", constraint: "ok_name" });
  });

  it("no considera de base de datos a un error comun ni a otras clases de SQLSTATE", () => {
    expect(databaseErrorInfo(new TypeError("x"))).toBeUndefined();
    expect(
      databaseErrorInfo(Object.assign(new Error("x"), { code: "ECONNREFUSED" })),
    ).toBeUndefined();
    expect(databaseErrorInfo(Object.assign(new Error("x"), { code: "42P01" }))).toBeUndefined();
    expect(databaseErrorInfo(null)).toBeUndefined();
  });
});

describe("stackWithoutMessage", () => {
  it("quita la primera linea (donde viaja el mensaje) y conserva los frames", () => {
    const error = new Error("valor secreto marcador@example.com");
    const stack = stackWithoutMessage(error);
    expect(stack).not.toContain("marcador");
    expect(stack).toContain("Error\n");
    expect(stack).toMatch(/\bat\b/);
  });

  it("devuelve null si no hay frames", () => {
    const error = new Error("x");
    error.stack = "Error: x";
    expect(stackWithoutMessage(error)).toBeNull();
  });
});
