import type { z } from 'zod';

/** Errors that will never succeed on retry (bad PDF, auth expired, …). */
export class PermanentError extends Error {}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Cap concurrent calls of `fn` at `n` (process-wide). */
export function limiter(n: number) {
  let active = 0;
  const waiting: (() => void)[] = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active >= n) await new Promise<void>((r) => waiting.push(r));
    active++;
    try { return await fn(); } finally { active--; waiting.shift()?.(); }
  };
}

/** Run fn up to `attempts` times; PermanentError is never retried. */
export async function retry<T>(attempts: number, label: string, fn: (attempt: number, lastError?: Error) => Promise<T>): Promise<T> {
  let last: Error | undefined;
  for (let i = 1; i <= attempts; i++) {
    try { return await fn(i, last); } catch (e) {
      if (e instanceof PermanentError) throw e;
      last = e as Error;
      console.warn(`[${label}] attempt ${i}/${attempts} failed: ${last.message}`);
      if (i < attempts) await sleep(1000 * i);
    }
  }
  throw new Error(`${label} failed after ${attempts} attempts: ${last?.message}`);
}

export const errMsg = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** All zod issues as one readable line (also fed back to the LLM on retry). */
export const zodMessage = (e: z.ZodError) => e.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.message}`).join('; ');

/** Parser that throws a readable Error instead of a ZodError. */
export const validator = <T extends z.ZodType>(schema: T) => (data: unknown): z.infer<T> => {
  const r = schema.safeParse(data);
  if (!r.success) throw new Error(zodMessage(r.error));
  return r.data;
};
