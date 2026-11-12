/**
 * Catalogos iniciales (D16: catalogos globales). Lista editable: agregar una fila aqui y correr
 * `pnpm --filter @smartprop/api run db:seed:geo` la crea (UPSERT por `slug`). Quitar una fila de la lista
 * NO la borra de la base (puede estar en uso por inmuebles); eso lo decide el superadmin.
 *
 * El `slug` es estable: identifica la fila entre corridas, asi que renombrar un `name` actualiza el
 * texto pero cambiar un `slug` crearia otra fila. Nombres en espanol; las traducciones llegan con i18n.
 */
export interface CatalogDefault {
  slug: string;
  name: string;
}

export const PROPERTY_TYPE_DEFAULTS: readonly CatalogDefault[] = [
  { slug: "casa", name: "Casa" },
  { slug: "departamento", name: "Departamento" },
  { slug: "ph", name: "PH" },
  { slug: "duplex", name: "Dúplex" },
  { slug: "terreno", name: "Terreno" },
  { slug: "lote", name: "Lote" },
  { slug: "local", name: "Local comercial" },
  { slug: "oficina", name: "Oficina" },
  { slug: "galpon", name: "Galpón" },
  { slug: "campo", name: "Campo" },
  { slug: "quinta", name: "Quinta" },
  { slug: "cochera", name: "Cochera" },
  { slug: "edificio", name: "Edificio" },
];

export const AMENITY_DEFAULTS: readonly CatalogDefault[] = [
  { slug: "pileta", name: "Pileta" },
  { slug: "quincho", name: "Quincho" },
  { slug: "parrilla", name: "Parrilla" },
  { slug: "cochera", name: "Cochera" },
  { slug: "balcon", name: "Balcón" },
  { slug: "terraza", name: "Terraza" },
  { slug: "aire-acondicionado", name: "Aire acondicionado" },
  { slug: "calefaccion", name: "Calefacción" },
  { slug: "seguridad", name: "Seguridad" },
  { slug: "ascensor", name: "Ascensor" },
  { slug: "gimnasio", name: "Gimnasio" },
  { slug: "sum", name: "Salón de usos múltiples" },
  { slug: "jardin", name: "Jardín" },
  { slug: "baulera", name: "Baulera" },
  { slug: "gas-natural", name: "Gas natural" },
  { slug: "agua-corriente", name: "Agua corriente" },
  { slug: "cloacas", name: "Cloacas" },
  { slug: "apto-profesional", name: "Apto profesional" },
  { slug: "acepta-mascotas", name: "Acepta mascotas" },
];

export const ROOM_TYPE_DEFAULTS: readonly CatalogDefault[] = [
  { slug: "dormitorio", name: "Dormitorio" },
  { slug: "bano", name: "Baño" },
  { slug: "toilette", name: "Toilette" },
  { slug: "cocina", name: "Cocina" },
  { slug: "living", name: "Living" },
  { slug: "comedor", name: "Comedor" },
  { slug: "lavadero", name: "Lavadero" },
  { slug: "garaje", name: "Garaje" },
  { slug: "patio", name: "Patio" },
  { slug: "escritorio", name: "Escritorio" },
  { slug: "vestidor", name: "Vestidor" },
  { slug: "balcon", name: "Balcón" },
  { slug: "terraza", name: "Terraza" },
];

export const CATALOG_DEFAULTS = {
  PropertyType: PROPERTY_TYPE_DEFAULTS,
  Amenity: AMENITY_DEFAULTS,
  RoomType: ROOM_TYPE_DEFAULTS,
} as const;
