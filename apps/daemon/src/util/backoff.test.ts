import { describe, expect, test } from "bun:test";
import { backoffDelay } from "./backoff.ts";

describe("backoffDelay", () => {
  const options = { initialMs: 100, maxMs: 1000, factor: 2, jitterRatio: 0 };

  test("grows exponentially and caps at maxMs", () => {
    expect(backoffDelay(1, options)).toBe(100);
    expect(backoffDelay(2, options)).toBe(200);
    expect(backoffDelay(3, options)).toBe(400);
    expect(backoffDelay(4, options)).toBe(800);
    expect(backoffDelay(5, options)).toBe(1000);
    expect(backoffDelay(50, options)).toBe(1000);
  });

  test("treats attempt 0 like attempt 1", () => {
    expect(backoffDelay(0, options)).toBe(100);
  });

  test("jitter stays within the configured ratio", () => {
    const jittered = { ...options, jitterRatio: 0.2 };
    expect(backoffDelay(3, jittered, () => 0)).toBe(320);
    expect(backoffDelay(3, jittered, () => 1)).toBe(480);
    expect(backoffDelay(3, jittered, () => 0.5)).toBe(400);
  });

  test("jitter never exceeds maxMs", () => {
    const jittered = { ...options, maxMs: 400, jitterRatio: 0.5 };
    // At the cap, positive jitter would exceed 400 without the final clamp.
    expect(backoffDelay(10, jittered, () => 1)).toBe(400);
    expect(backoffDelay(10, jittered, () => 0)).toBe(200);
  });

  test("never returns a negative delay", () => {
    expect(backoffDelay(1, { ...options, jitterRatio: 1 }, () => 0)).toBe(0);
  });
});
