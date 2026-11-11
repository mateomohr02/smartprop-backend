/** Reloj inyectable: toda logica temporal (avisos por hora, ventanas de rate limit) lo usa. */
export interface Clock {
  now(): Date;
}

export const systemClock: Clock = { now: () => new Date() };
