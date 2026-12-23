import type { DaemonCapabilities } from "@hyprlink/protocol";

/**
 * Reports only functionality that actually exists in this build.
 *
 * Tool presence (`grim`, `wl-copy`, `hyprctl`, …) is a dependency check, not a
 * capability: `hyprlinkctl doctor` reports dependencies separately. A feature
 * is advertised here only once the daemon implements it.
 */
export function detectCapabilities(): DaemonCapabilities {
  return {
    phoneApi: false, // Phase 3
    hyprland: false, // no Hyprland adapter yet (Phase 3)
    localsend: false, // engine integration is Phase 1/2
    quickshellIpc: true, // local Unix-socket IPC server implemented in Phase 0
    input: false, // Phase 4, opt-in
    clipboard: false, // Phase 5
    screenshot: false, // Phase 5
  };
}
