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

/** API publica de Georef AR (https://apis.datos.gob.ar/georef/api). */
export const GEOREF_BASE_URL = "https://apis.datos.gob.ar/georef/api";

/** Tope de `max` de Georef: pedir mas devuelve 400. */
const GEOREF_MAX = 5000;

const Id = z.string().min(1);
const Name = z.string().min(1);

const PageShape = {
  total: z.number().int().nonnegative(),
  cantidad: z.number().int().nonnegative(),
  inicio: z.number().int().nonnegative(),
};

const ProvinciasPage = z.object({
  ...PageShape,
  provincias: z.array(z.object({ id: Id, nombre: Name })),
});

const DepartamentosPage = z.object({
  ...PageShape,
  departamentos: z.array(
    z.object({ id: Id, nombre: Name, provincia: z.object({ id: Id, nombre: Name }) }),
  ),
});

const LocalidadesPage = z.object({
  ...PageShape,
  localidades: z.array(
    z.object({
      id: Id,
      nombre: Name,
      categoria: z.string().optional(),
      departamento: z.object({ id: Id, nombre: Name }),
      provincia: z.object({ id: Id, nombre: Name }),
    }),
  ),
});

export interface GeorefSourceOptions extends HttpJsonOptions {
  /** URL base; en pruebas apunta al servidor de fakes (`.../georef/api`). */
  baseUrl?: string;
  /** Tamano de pagina (1..5000). Por defecto 5000. */
  pageSize?: number;
}

/** Implementacion real de `GeoSource` para Argentina (API Georef). */
export class GeorefSource implements GeoSource {
  readonly source: CatalogSeedSource = "georef";
  private readonly baseUrl: string;
  private readonly pageSize: number;
  private readonly http: HttpJsonOptions;

  constructor(options: GeorefSourceOptions = {}) {
    const { baseUrl, pageSize, ...http } = options;
    this.baseUrl = (baseUrl ?? GEOREF_BASE_URL).replace(/\/+$/, "");
    this.pageSize = Math.min(Math.max(1, pageSize ?? GEOREF_MAX), GEOREF_MAX);
    this.http = http;
  }

  async listProvinces(): Promise<GeoProvince[]> {
    const pages = await this.fetchAll("provincias", ProvinciasPage, {
      campos: "id,nombre",
    });
    return pages
      .flatMap((page) => page.provincias)
      .map((p) => ({ externalId: p.id, name: cleanName(p.nombre) }));
  }

  async listDepartments(provinceExternalId: string): Promise<GeoDepartment[]> {
    const pages = await this.fetchAll("departamentos", DepartamentosPage, {
      provincia: provinceExternalId,
      campos: "id,nombre,provincia.id,provincia.nombre",
    });
    return pages
      .flatMap((page) => page.departamentos)
      .map((d) => ({
        externalId: d.id,
        name: cleanName(d.nombre),
        provinceExternalId: d.provincia.id,
      }));
  }

  async listLocalities(provinceExternalId: string): Promise<GeoLocality[]> {
    const pages = await this.fetchAll("localidades", LocalidadesPage, {
      provincia: provinceExternalId,
      campos:
        "id,nombre,categoria,departamento.id,departamento.nombre,provincia.id,provincia.nombre",
    });
    return pages
      .flatMap((page) => page.localidades)
      .map((l) => ({
        externalId: l.id,
        name: cleanName(l.nombre),
        departmentExternalId: l.departamento.id,
        provinceExternalId: l.provincia.id,
        ...(l.categoria ? { category: l.categoria } : {}),
      }));
  }

  /** Recorre las paginas (`inicio`/`max`) hasta cubrir `total`. */
  private async fetchAll<T extends { total: number; cantidad: number }>(
    resource: string,
    schema: z.ZodType<T>,
    params: Record<string, string>,
  ): Promise<T[]> {
    const pages: T[] = [];
    let inicio = 0;
    for (;;) {
      const url = new URL(`${this.baseUrl}/${resource}`);
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      url.searchParams.set("max", String(this.pageSize));
      url.searchParams.set("inicio", String(inicio));
      const parsed = schema.safeParse(await getJson(url, this.http));
      if (!parsed.success) {
        throw new GeoSourceError("invalid_shape", `Georef /${resource}: forma inesperada`);
      }
      pages.push(parsed.data);
      inicio += parsed.data.cantidad;
      // Sin progreso (pagina vacia) o ya cubierto el total: se corta (evita un bucle infinito).
      if (parsed.data.cantidad === 0 || inicio >= parsed.data.total) break;
    }
    return pages;
  }
}
