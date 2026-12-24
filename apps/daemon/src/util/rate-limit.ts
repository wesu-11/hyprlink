/**
 * In-memory token bucket rate limiter.
 *
 * Used for unauthenticated or credential-bearing endpoints (pairing claims,
 * claim polling, session lookups). Buckets are keyed by a caller-supplied
 * string (usually the remote address) and the map is bounded so an attacker
 * cannot grow it without limit.
 */
export interface RateLimitOptions {
  capacity: number;
  /** Tokens restored per second. */
  refillPerSecond: number;
  now?: () => number;
  maxKeys?: number;
}

interface Bucket {
  tokens: number;
  updatedAtMs: number;
}

export class TokenBucketRateLimiter {
  readonly #capacity: number;
  readonly #refillPerMs: number;
  readonly #now: () => number;
  readonly #maxKeys: number;
  readonly #buckets = new Map<string, Bucket>();

  constructor(options: RateLimitOptions) {
    if (options.capacity <= 0) throw new Error("capacity must be positive");
    if (options.refillPerSecond <= 0) throw new Error("refillPerSecond must be positive");
    this.#capacity = options.capacity;
    this.#refillPerMs = options.refillPerSecond / 1000;
    this.#now = options.now ?? Date.now;
    this.#maxKeys = options.maxKeys ?? 4096;
  }

  /** Consumes one token; false when the bucket is empty. */
  tryConsume(key: string, cost = 1): boolean {
    const now = this.#now();
    // First prune expired/full buckets to free slots before evicting.
    this.prune();
    let bucket = this.#buckets.get(key);
    if (bucket === undefined) {
      if (this.#buckets.size >= this.#maxKeys) {
        const oldest = this.#buckets.keys().next().value;
        if (oldest !== undefined) this.#buckets.delete(oldest);
      }
      bucket = { tokens: this.#capacity, updatedAtMs: now };
      this.#buckets.set(key, bucket);
    } else {
      const elapsed = Math.max(0, now - bucket.updatedAtMs);
      bucket.tokens = Math.min(this.#capacity, bucket.tokens + elapsed * this.#refillPerMs);
      bucket.updatedAtMs = now;
    }
    if (bucket.tokens < cost) return false;
    bucket.tokens -= cost;
    return true;
  }

  /** Drops buckets that would be full again (bounded memory over time). */
  prune(): void {
    const now = this.#now();
    for (const [key, bucket] of this.#buckets) {
      const elapsed = Math.max(0, now - bucket.updatedAtMs);
      if (bucket.tokens + elapsed * this.#refillPerMs >= this.#capacity) {
        this.#buckets.delete(key);
      }
    }
  }

  get size(): number {
    return this.#buckets.size;
  }
}
