import { ApiError } from "./api.ts";

/**
 * Classifies a failed phone API call for the UI.
 *
 * An HTTP response (even 401/403/500) proves the daemon was reached; only a
 * rejected fetch (TypeError) or a timeout means the network/TLS path failed.
 * The messages never suggest disabling certificate checks: the only correct
 * fix for an untrusted certificate is installing the HyprLink CA.
 */

export type FailureKind = "http" | "network" | "unknown";

export interface FailureDescription {
  kind: FailureKind;
  message: string;
}

export function describeFailure(error: unknown): FailureDescription {
  if (error instanceof ApiError) {
    if (error.status === 401) {
      return {
        kind: "http",
        message: "This phone is not paired with the desktop (401 UNAUTHENTICATED).",
      };
    }
    return { kind: "http", message: `${error.code}: ${error.message}` };
  }
  if (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "TimeoutError"
  ) {
    return {
      kind: "network",
      message:
        "HyprLink did not answer in time. Check that hyprlinkd is running and reachable on this network.",
    };
  }
  if (error instanceof TypeError) {
    return {
      kind: "network",
      message:
        "Cannot reach HyprLink over HTTPS. Check that this phone trusts the HyprLink CA certificate, that hyprlinkd is running, and that both devices are on the same network.",
    };
  }
  return {
    kind: "unknown",
    message: error instanceof Error ? error.message : String(error),
  };
}
