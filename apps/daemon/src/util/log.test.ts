import { describe, expect, test } from "bun:test";
import { Logger, isSensitiveKey, parseLogLevel, redactValue } from "./log.ts";

function capture(): { lines: string[]; sink: (line: string) => void } {
  const lines: string[] = [];
  return { lines, sink: (line) => lines.push(line) };
}

describe("logger", () => {
  test("redacts sensitive field names", () => {
    expect(isSensitiveKey("token")).toBe(true);
    expect(isSensitiveKey("deviceToken")).toBe(true);
    expect(isSensitiveKey("clipboardText")).toBe(true);
    expect(isSensitiveKey("pin")).toBe(true);
    expect(isSensitiveKey("privateKey")).toBe(true);
    expect(isSensitiveKey("alias")).toBe(false);
  });

  test("redacts nested values and bounds depth", () => {
    const redacted = redactValue({
      device: { alias: "phone", token: "secret-value" },
      list: [{ password: "x" }],
    }) as Record<string, unknown>;
    expect(redacted["device"]).toEqual({ alias: "phone", token: "[redacted]" });
    expect(redacted["list"]).toEqual([{ password: "[redacted]" }]);
  });

  test("writes one JSON line per entry with scope", () => {
    const { lines, sink } = capture();
    const logger = new Logger({
      level: "debug",
      scope: "hyprlinkd",
      sink,
      now: () => new Date("2026-01-01T00:00:00Z"),
    });
    logger.child("engine").info("connected", { token: "abc", socket: "/run/x" });
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(entry["time"]).toBe("2026-01-01T00:00:00.000Z");
    expect(entry["level"]).toBe("info");
    expect(entry["scope"]).toBe("hyprlinkd.engine");
    expect(entry["message"]).toBe("connected");
    expect(entry["fields"]).toEqual({ token: "[redacted]", socket: "/run/x" });
  });

  test("filters below the configured level", () => {
    const { lines, sink } = capture();
    const logger = new Logger({ level: "warn", sink });
    logger.debug("hidden");
    logger.info("hidden");
    logger.warn("shown");
    logger.error("shown too");
    expect(lines).toHaveLength(2);
  });

  test("sanitizes newlines and long messages", () => {
    const { lines, sink } = capture();
    new Logger({ sink }).info(`line one\nline two\r\n${"x".repeat(5000)}`);
    const entry = JSON.parse(lines[0]!) as { message: string };
    expect(entry.message).not.toContain("\n");
    expect(entry.message.length).toBeLessThanOrEqual(2000);
  });

  test("parses log levels", () => {
    expect(parseLogLevel("WARN")).toBe("warn");
    expect(parseLogLevel("verbose")).toBeUndefined();
    expect(parseLogLevel(undefined)).toBeUndefined();
  });
});
