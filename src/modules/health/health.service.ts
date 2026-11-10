export type HealthCheck = () => Promise<boolean> | boolean;

export interface HealthResponseDTO {
  status: "ok";
  uptimeSeconds: number;
}

/** Punto de extension: M1 registra aqui el chequeo de DB. */
export function createHealthService(
  options: { checks?: HealthCheck[]; uptime?: () => number } = {},
) {
  const checks = options.checks ?? [];
  const uptime = options.uptime ?? (() => process.uptime());

  return {
    async getHealth(): Promise<HealthResponseDTO | null> {
      const results = await Promise.all(checks.map(async (check) => check()));
      if (results.some((ok) => !ok)) return null;
      return { status: "ok", uptimeSeconds: Math.floor(uptime()) };
    },
  };
}
