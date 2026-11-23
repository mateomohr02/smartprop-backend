/**
 * Ajustes del modulo `metrics` (ingesta, M6-02). Variables `METRICS_*` de `config/env.ts`.
 */
export interface MetricsConfig {
  /**
   * Capa por IP, ANTES de la firma. El servidor del sitio es quien llama (no el visitante) y los servidores de
   * Vercel comparten IPs de salida entre muchos sitios: el tope es alto a proposito (frena solo el barrido).
   */
  ipPerMinute: number;
  /** Capa por tenant, DESPUES de la firma: un sitio desbocado no agota la capacidad de los demas. */
  tenantPerMinute: number;
  /**
   * Capa 4 de D3 (frecuencia): un visitante (hash diario) con mas de N eventos ACEPTADOS en el ultimo minuto
   * se descarta. D3 deja el umbral "a calibrar" con los conteos de `MetricRejection`; 60 es un punto de partida
   * holgado (una persona real navegando no pasa de unas decenas por minuto).
   */
  visitorMaxEventsPerMinute: number;
  /** Ventana de deduplicacion (D3: "ventana corta, ~10 s"): mismo visitante + tipo + entidad = un evento. */
  duplicateWindowMs: number;
  /** Lecturas del panel (agregaciones sobre el resumen): por inmobiliaria y por usuario de la sesion, por minuto. */
  readPerTenantPerMinute: number;
  readPerUserPerMinute: number;
}

export const DEFAULT_METRICS_CONFIG: MetricsConfig = {
  ipPerMinute: 30_000,
  tenantPerMinute: 3_000,
  visitorMaxEventsPerMinute: 60,
  duplicateWindowMs: 10_000,
  readPerTenantPerMinute: 300,
  readPerUserPerMinute: 120,
};

export function resolveMetricsConfig(overrides: Partial<MetricsConfig> | undefined): MetricsConfig {
  return { ...DEFAULT_METRICS_CONFIG, ...overrides };
}

/**
 * Tiempo real: tope de dias ABIERTOS (sin marcador de resumen) que cada lectura del panel agrega en vivo del crudo. Con el
 * cron al dia hay 1 o 2; con el cron caido o un tenant sin marcadores no se agregan mas que los `N` mas recientes (acota el
 * costo por request) y la respuesta avisa con `hasPendingDays` que las fechas anteriores pueden estar incompletas.
 */
export const MAX_LIVE_OPEN_DAYS = 7;

/** El resumen nocturno alerta (ErrorLog `MetricSummaryBacklog`) si encuentra MAS de N dias vencidos sin resumir de un tenant. */
export const SUMMARY_BACKLOG_ALERT_DAYS = 2;

/** Scope del contador por IP de las rutas de ingesta (un solo presupuesto para eventos y busquedas). */
export const METRICS_INGEST_IP_SCOPE = "metrics-ingest:ip";

/**
 * D34: topes propios de `search_impression` (inflar las apariciones de una publicacion es barato: un lote lleva muchos ids).
 * Por VISITANTE y minuto (cuenta las filas livianas ya guardadas) y por LOTE. El excedente se rechaza como
 * `visitor_rate_exceeded`. Son constantes (no variables de entorno): un cambio de umbral es una decision de diseno.
 */
export const MAX_SEARCH_IMPRESSIONS_PER_VISITOR_PER_MINUTE = 10;
export const MAX_SEARCH_IMPRESSIONS_PER_BATCH = 3;

/** Ventana (ms) del conteo de frecuencia de un visitante. */
export const VISITOR_RATE_WINDOW_MS = 60_000;

/** Scopes de los contadores de las lecturas del panel de metricas (por inmobiliaria y por usuario). */
export const METRICS_READ_SCOPES = {
  tenant: "metrics-read:tenant",
  user: "metrics-read:user",
} as const;
