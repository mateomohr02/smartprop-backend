import { AsyncLocalStorage } from "node:async_hooks";

/** Identificadores del job del outbox que esta enviando un email (solo ids y tipo: nunca datos personales). */
export interface EmailJobContext {
  readonly jobId: string;
  readonly type: string;
}

const storage = new AsyncLocalStorage<EmailJobContext>();

/** Ejecuta `fn` con el contexto del job: los avisos del emisor (p. ej. descartes de `allowlist`) pueden citarlo. */
export function runWithEmailJob<T>(context: EmailJobContext, fn: () => Promise<T>): Promise<T> {
  return storage.run(context, fn);
}

export function currentEmailJob(): EmailJobContext | undefined {
  return storage.getStore();
}
