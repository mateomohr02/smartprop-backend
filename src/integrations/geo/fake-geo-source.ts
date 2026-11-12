import type { CatalogSeedSource } from "@smartprop/shared";
import type { GeoDepartment, GeoLocality, GeoProvince, GeoSource } from "./geo-source.js";

export interface FakeGeoData {
  provinces: readonly GeoProvince[];
  departments: readonly GeoDepartment[];
  localities: readonly GeoLocality[];
}

/**
 * Implementacion falsa en memoria de `GeoSource`: para pruebas de quien CONSUME la interfaz sin pasar
 * por HTTP. (Las implementaciones reales se prueban contra el servidor de fakes de `infra/fakes`.)
 */
export class FakeGeoSource implements GeoSource {
  readonly calls: string[] = [];

  constructor(
    readonly source: CatalogSeedSource,
    private readonly data: FakeGeoData,
  ) {}

  listProvinces(): Promise<GeoProvince[]> {
    this.calls.push("listProvinces");
    return Promise.resolve([...this.data.provinces]);
  }

  listDepartments(provinceExternalId: string): Promise<GeoDepartment[]> {
    this.calls.push(`listDepartments:${provinceExternalId}`);
    return Promise.resolve(
      this.data.departments.filter((d) => d.provinceExternalId === provinceExternalId),
    );
  }

  listLocalities(provinceExternalId: string): Promise<GeoLocality[]> {
    this.calls.push(`listLocalities:${provinceExternalId}`);
    return Promise.resolve(
      this.data.localities.filter((l) => l.provinceExternalId === provinceExternalId),
    );
  }
}
