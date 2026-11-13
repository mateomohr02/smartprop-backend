import { describe, expect, it } from "vitest";
import { CodedError } from "../../shared/http/errors.js";
import { translateDbError } from "./listing.errors.js";

const pgError = (constraint: string, code = "23505"): Error =>
  Object.assign(new Error("duplicate key value violates ..."), { code, constraint });

function caught(error: unknown): CodedError {
  try {
    translateDbError(error);
  } catch (thrown) {
    if (thrown instanceof CodedError) return thrown;
    throw thrown;
  }
  throw new Error("no lanzo");
}

describe("translateDbError: errores de la base que no se pudieron prevenir nunca llegan como 500", () => {
  it("publicacion viva duplicada -> 409 CONFLICT", () => {
    const error = caught(pgError("Listing_open_property_operation_key"));
    expect([error.statusCode, error.code]).toEqual([409, "CONFLICT"]);
  });

  it("slug duplicado -> 409 CONFLICT", () => {
    expect(caught(pgError("ListingTranslation_tenant_locale_slug_key")).statusCode).toBe(409);
  });

  it("barrio no visible -> 422 con el mismo mensaje que el servicio", () => {
    const error = caught(pgError("Property_neighborhood_visible_check", "23514"));
    expect([error.statusCode, error.errors?.[0]?.field]).toEqual([422, "neighborhoodId"]);
  });

  it("agente que no es del tenant (FK compuesta) -> 422", () => {
    expect(caught(pgError("Listing_agent_fkey", "23503")).errors?.[0]?.field).toBe("agentId");
  });

  it("inmueble con publicaciones (RESTRICT) -> 409; otra unicidad -> 409 generico", () => {
    expect(caught(pgError("Listing_property_fkey", "23503")).statusCode).toBe(409);
    expect(caught(pgError("otra_clave_unica")).statusCode).toBe(409);
  });

  it("un error que no es de esos se relanza tal cual", () => {
    const other = new Error("boom");
    expect(() => translateDbError(other)).toThrow(other);
    const fk = pgError("alguna_fk", "23503");
    expect(() => translateDbError(fk)).toThrow(fk);
  });

  it("no filtra el mensaje original (puede repetir el valor rechazado)", () => {
    const error = caught(
      Object.assign(new Error("Key (slug)=(casa-secreta) already exists"), {
        code: "23505",
        constraint: "ListingTranslation_tenant_locale_slug_key",
      }),
    );
    expect(error.message).not.toContain("casa-secreta");
  });
});
