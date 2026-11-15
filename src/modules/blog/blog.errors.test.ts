import { describe, expect, it } from "vitest";
import { translateDbError } from "./blog.errors.js";

/** Un error de base de datos como lo entrega Sequelize (con `parent` de pg): solo SQLSTATE y constraint. */
function pgError(code: string, constraint?: string): Error {
  const error = new Error("mensaje que repite el valor rechazado: titulo secreto") as Error & {
    parent: { code: string; constraint?: string };
  };
  error.name = "SequelizeDatabaseError";
  error.parent = { code, ...(constraint ? { constraint } : {}) };
  return error;
}

const run = (error: unknown): ThrownError => {
  try {
    translateDbError(error);
  } catch (caught) {
    return caught as ThrownError;
  }
  throw new Error("se esperaba que lanzara");
};

interface ThrownError {
  statusCode?: number;
  code?: string;
  message?: string;
  errors?: Array<{ field: string }>;
}

describe("translateDbError (carreras que el servicio no pudo prevenir)", () => {
  it("slug ocupado por una carrera: 409 CONFLICT sin repetir el valor", () => {
    const out = run(pgError("23505", "PostTranslation_tenant_locale_slug_key"));
    expect([out.statusCode, out.code]).toEqual([409, "CONFLICT"]);
    expect(out.message).not.toContain("titulo secreto");
  });

  it("slug de una nota ya publicada: 409", () => {
    expect(run(pgError("23514", "PostTranslation_slug_frozen_check")).statusCode).toBe(409);
  });

  it("transicion no permitida o alta fuera de borrador (trigger): 409 INVALID_TRANSITION", () => {
    for (const constraint of ["Post_transition_check", "Post_insert_draft_check"]) {
      const out = run(pgError("23514", constraint));
      expect([out.statusCode, out.code]).toEqual([409, "INVALID_TRANSITION"]);
    }
  });

  it("portada fuera de la carpeta del tenant: 422 con el campo", () => {
    const out = run(pgError("23514", "Post_cover_folder_check"));
    expect(out.statusCode).toBe(422);
    expect(out.errors?.map((e) => e.field)).toEqual(["coverCloudinaryId"]);
  });

  it("una publicacion mencionada que ya no existe (FK): 422 con el campo listingIds", () => {
    const out = run(pgError("23503", "PostListing_listing_fkey"));
    expect(out.statusCode).toBe(422);
    expect(out.errors?.map((e) => e.field)).toEqual(["listingIds"]);
  });

  it("autor eliminado entre la lectura y la escritura: 409", () => {
    expect(run(pgError("23503", "Post_author_fkey")).statusCode).toBe(409);
  });

  it("cualquier otro unico (23505): 409 generico; lo demas se relanza tal cual", () => {
    expect(run(pgError("23505", "otra_key")).statusCode).toBe(409);
    const unknown = pgError("23502");
    expect(() => translateDbError(unknown)).toThrow(unknown);
    const plain = new Error("no es de la base");
    expect(() => translateDbError(plain)).toThrow(plain);
    expect(() => translateDbError("texto")).toThrow();
  });
});
