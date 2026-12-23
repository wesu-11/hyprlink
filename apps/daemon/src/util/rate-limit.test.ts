import { describe, expect, test } from "bun:test";
import { TokenBucketRateLimiter } from "./rate-limit.ts";

describe("TokenBucketRateLimiter", () => {
  test("consumes capacity and refills over time", () => {
    let now = 0;
    const limiter = new TokenBucketRateLimiter({
      capacity: 2,
      refillPerSecond: 1,
      now: () => now,
    });
    expect(limiter.tryConsume("a")).toBe(true);
    expect(limiter.tryConsume("a")).toBe(true);
    expect(limiter.tryConsume("a")).toBe(false);
    now = 1000;
    expect(limiter.tryConsume("a")).toBe(true);
    expect(limiter.tryConsume("a")).toBe(false);
  });

  test("keeps buckets independent per key", () => {
    const limiter = new TokenBucketRateLimiter({ capacity: 1, refillPerSecond: 1 });
    expect(limiter.tryConsume("a")).toBe(true);
    expect(limiter.tryConsume("a")).toBe(false);
    expect(limiter.tryConsume("b")).toBe(true);
  });

  test("bounds the bucket map", () => {
    const limiter = new TokenBucketRateLimiter({
      capacity: 1,
      refillPerSecond: 1,
      maxKeys: 3,
    });
    for (const key of ["a", "b", "c", "d", "e"]) limiter.tryConsume(key);
    expect(limiter.size).toBeLessThanOrEqual(3);
  });

  test("prunes full buckets", () => {
    let now = 0;
    const limiter = new TokenBucketRateLimiter({
      capacity: 1,
      refillPerSecond: 1,
      now: () => now,
    });
    limiter.tryConsume("a");
    now = 5000;
    limiter.prune();
    expect(limiter.size).toBe(0);
  });
});
