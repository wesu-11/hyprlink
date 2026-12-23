import { describe, expect, test } from "bun:test";
import { ApiError } from "./api.ts";
import { describeFailure } from "./errors.ts";

describe("describeFailure", () => {
  test("an HTTP response proves the daemon was reached, even 401", () => {
    const unauth = describeFailure(new ApiError(401, "UNAUTHENTICATED", "pair first"));
    expect(unauth.kind).toBe("http");
    expect(unauth.message).toContain("401");
    const forbidden = describeFailure(new ApiError(403, "PERMISSION_DENIED", "not allowed"));
    expect(forbidden.kind).toBe("http");
    expect(forbidden.message).toContain("PERMISSION_DENIED");
    const server = describeFailure(new ApiError(500, "INTERNAL", "internal error"));
    expect(server.kind).toBe("http");
  });

  test("a rejected fetch or timeout is a network/TLS failure", () => {
    const network = describeFailure(new TypeError("Failed to fetch"));
    expect(network.kind).toBe("network");
    expect(network.message).toContain("CA certificate");
    expect(network.message).not.toContain("rejectUnauthorized");
    const timeout = describeFailure(new DOMException("timed out", "TimeoutError"));
    expect(timeout.kind).toBe("network");
  });

  test("unknown errors stay plain", () => {
    expect(describeFailure(new Error("boom"))).toEqual({ kind: "unknown", message: "boom" });
    expect(describeFailure("nope")).toEqual({ kind: "unknown", message: "nope" });
  });
});
