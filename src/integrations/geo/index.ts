import type { CatalogSeedSource } from "@smartprop/shared";
import { GeorefSource, type GeorefSourceOptions } from "./georef-source.js";
import { IbgeSource, type IbgeSourceOptions } from "./ibge-source.js";
import type { GeoSource } from "./geo-source.js";

export { FakeGeoSource, type FakeGeoData } from "./fake-geo-source.js";
export {
  GeoSourceError,
  type GeoDepartment,
  type GeoLocality,
  type GeoProvince,
  type GeoSource,
  type GeoSourceErrorCode,
} from "./geo-source.js";
export { GEOREF_BASE_URL, GeorefSource, type GeorefSourceOptions } from "./georef-source.js";
export { IBGE_BASE_URL, IbgeSource, type IbgeSourceOptions } from "./ibge-source.js";

/**
 * Crea la implementacion real de la fuente. Con `baseUrl` apuntando al servidor de fakes
 * (`<fakes>/georef/api`, `<fakes>/ibge/api/v1/localidades`) es la que usan las pruebas.
 */
export function createGeoSource(
  source: CatalogSeedSource,
  options: GeorefSourceOptions & IbgeSourceOptions = {},
): GeoSource {
  return source === "georef" ? new GeorefSource(options) : new IbgeSource(options);
}
