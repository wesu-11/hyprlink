import { describe, expect, test } from "bun:test";
import { DaemonCapabilitiesSchema } from "@hyprlink/protocol";
import { detectCapabilities } from "./capabilities.ts";

describe("daemon capabilities", () => {
  test("only advertises functionality whose adapter exists", () => {
    const capabilities = detectCapabilities();
    expect(DaemonCapabilitiesSchema.parse(capabilities)).toEqual(capabilities);
    // The Phase 0 daemon implements only its local IPC socket.
    expect(capabilities.quickshellIpc).toBe(true);
    for (const feature of [
      "phoneApi",
      "hyprland",
      "localsend",
      "input",
      "clipboard",
      "screenshot",
    ] as const) {
      expect(capabilities[feature]).toBe(false);
    }
  });
});
