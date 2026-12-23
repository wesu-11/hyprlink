/**
 * Bounded exponential backoff used by reconnecting clients and process
 * supervision. Attempt 0 is treated like attempt 1 so callers can pass a
 * monotonically increasing counter without special-casing.
 */
export interface BackoffOptions {
  initialMs: number;
  maxMs: number;
  factor: number;
  /** Fraction of the delay that may be added/subtracted randomly (0..1). */
  jitterRatio?: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = {
  initialMs: 250,
  maxMs: 5000,
  factor: 2,
  jitterRatio: 0.2,
};

export function backoffDelay(
  attempt: number,
  options: BackoffOptions = DEFAULT_BACKOFF,
  random: () => number = Math.random,
): number {
  const exponent = Math.max(0, attempt - 1);
  const raw = Math.min(options.maxMs, options.initialMs * Math.pow(options.factor, exponent));
  const jitterRatio = options.jitterRatio ?? 0;
  const jitter = raw * jitterRatio * (random() * 2 - 1);
  // Jitter is applied first, then clamped: maxMs is the absolute ceiling.
  return Math.round(Math.min(options.maxMs, Math.max(0, raw + jitter)));
}
