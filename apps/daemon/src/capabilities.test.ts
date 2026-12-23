import { describe, expect, test } from "bun:test";
import { DaemonCapabilitiesSchema } from "@hyprlink/protocol";
import { detectCapabilities } from "./capabilities.ts";

describe("daemon capabilities", () => {
  test("only advertises functionality whose adapter exists", () => {
    const capabilities = detectCapabilities();
    expect(DaemonCapabilitiesSchema.parse(capabilities)).toEqual(capabilities);
    // Phase 2: LocalSend bridge, pushed IPC events and quick-share sources.
    for (const feature of ["quickshellIpc", "localsend", "clipboard", "screenshot"] as const) {
      expect(capabilities[feature]).toBe(true);
    }
    // Not implemented yet: phone API/Hyprland (Phase 3), input (Phase 4).
    for (const feature of ["phoneApi", "hyprland", "input"] as const) {
      expect(capabilities[feature]).toBe(false);
    }
  });
});
