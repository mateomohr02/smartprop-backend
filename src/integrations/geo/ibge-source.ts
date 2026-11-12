import type { CatalogSeedSource } from "@smartprop/shared";
import { z } from "zod";
import {
  type GeoDepartment,
  type GeoLocality,
  type GeoProvince,
  type GeoSource,
  GeoSourceError,
} from "./geo-source.js";
import { cleanName } from "./geo-names.js";
import { getJson, type HttpJsonOptions } from "./http-json.js";

/** API de Localidades del IBGE (https://servicodados.ibge.gov.br/api/docs/localidades). */
export const IBGE_BASE_URL = "https://servicodados.ibge.gov.br/api/v1/localidades";

// El IBGE devuelve ids numericos, sin paginacion y UTF-8.
const Id = z.number().int().positive();
const Name = z.string().min(1);

const Estados = z.array(z.object({ id: Id, sigla: z.string().min(1), nome: Name }));

/** `[]` o `null` cuando el id no existe: la API responde 200 igual. */
const Microrregioes = z.array(
  z.object({
    id: Id,
    nome: Name,
    mesorregiao: z.object({ UF: z.object({ id: Id }) }),
  }),
);

const Municipios = z.array(
  z.object({
    id: Id,
    nome: Name,
    // Null: la API devuelve algunos municipios sin microrregion. No se inventa una: se informa.
    microrregiao: z
      .object({ id: Id, mesorregiao: z.object({ UF: z.object({ id: Id }) }) })
      .nullable(),
  }),
);

export interface IbgeSourceOptions extends HttpJsonOptions {
  /** URL base; en pruebas apunta al servidor de fakes (`.../ibge/api/v1/localidades`). */
  baseUrl?: string;
}

/** Implementacion real de `GeoSource` para Brasil (API de Localidades del IBGE). */
export class IbgeSource implements GeoSource {
  readonly source: CatalogSeedSource = "ibge";
  private readonly baseUrl: string;
  private readonly http: HttpJsonOptions;

  constructor(options: IbgeSourceOptions = {}) {
    const { baseUrl, ...http } = options;
    this.baseUrl = (baseUrl ?? IBGE_BASE_URL).replace(/\/+$/, "");
    this.http = http;
  }

  async listProvinces(): Promise<GeoProvince[]> {
    const states = await this.fetch("estados", Estados);
    return states.map((s) => ({ externalId: String(s.id), name: cleanName(s.nome) }));
  }

  async listDepartments(provinceExternalId: string): Promise<GeoDepartment[]> {
    const items = await this.fetch(
      `estados/${encodeURIComponent(provinceExternalId)}/microrregioes`,
      Microrregioes,
    );
    return items.map((m) => ({
      externalId: String(m.id),
      name: cleanName(m.nome),
      provinceExternalId: String(m.mesorregiao.UF.id),
    }));
  }

  async listLocalities(provinceExternalId: string): Promise<GeoLocality[]> {
    const items = await this.fetch(
      `estados/${encodeURIComponent(provinceExternalId)}/municipios`,
      Municipios,
    );
    return items.map((m) => {
      if (m.microrregiao === null) {
        throw new GeoSourceError(
          "invalid_shape",
          `IBGE: el municipio ${String(m.id)} no tiene microrregiao (no se puede ubicar en un departamento)`,
        );
      }
      return {
        externalId: String(m.id),
        name: cleanName(m.nome),
        departmentExternalId: String(m.microrregiao.id),
        provinceExternalId: String(m.microrregiao.mesorregiao.UF.id),
      };
    });
  }

  private async fetch<T>(path: string, schema: z.ZodType<T>): Promise<T> {
    const url = new URL(`${this.baseUrl}/${path}`);
    const parsed = schema.safeParse(await getJson(url, this.http));
    if (!parsed.success) {
      throw new GeoSourceError("invalid_shape", `IBGE /${path}: forma inesperada`);
    }
    return parsed.data;
  }
}
