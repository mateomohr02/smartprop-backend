import type { CatalogSeedSource } from "@smartprop/shared";

/**
 * Formato neutro de una ubicacion importada (D9 y su ampliacion del 2026-11-12). Georef (Argentina) e
 * IBGE (Brasil) se traducen a esta forma con la equivalencia: estado (UF) -> provincia,
 * microrregion -> departamento, municipio -> localidad. El resto del sistema no conoce la forma de
 * ninguna de las dos APIs.
 */
export interface GeoProvince {
  /** Id oficial de la fuente, como texto (Georef: "30"; IBGE: "42"). */
  externalId: string;
  name: string;
}

export interface GeoDepartment {
  externalId: string;
  name: string;
  provinceExternalId: string;
}

export interface GeoLocality {
  externalId: string;
  name: string;
  departmentExternalId: string;
  provinceExternalId: string;
  /** Categoria de la fuente cuando la informa (Georef: "Entidad", "Localidad simple"...). Solo informativa. */
  category?: string;
}

/** Interfaz de la integracion de ubicaciones: una implementacion real por fuente y una falsa. */
export interface GeoSource {
  readonly source: CatalogSeedSource;
  /** Todas las provincias (estados) de la fuente; quien llama elige las del seed. */
  listProvinces(): Promise<GeoProvince[]>;
  /** Departamentos (microrregiones) de una provincia (estado). */
  listDepartments(provinceExternalId: string): Promise<GeoDepartment[]>;
  /** Localidades (municipios) de una provincia (estado), cada una con su departamento. */
  listLocalities(provinceExternalId: string): Promise<GeoLocality[]>;
}

export type GeoSourceErrorCode =
  /** Respuesta con una forma distinta de la documentada (la API cambio o el dato esta incompleto). */
  | "invalid_shape"
  /** La API respondio con un codigo no recuperable (4xx). */
  | "http_error"
  /** 5xx, 429, timeout o corte de red tras agotar los reintentos. */
  | "unavailable";

/** Error de una integracion de ubicaciones. El mensaje no incluye cuerpos de respuesta. */
export class GeoSourceError extends Error {
  constructor(
    readonly code: GeoSourceErrorCode,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "GeoSourceError";
  }
}
