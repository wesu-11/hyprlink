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
    localsend: true, // engine bridge, device/transfer events, approvals
    quickshellIpc: true, // local Unix-socket IPC server with pushed events
    input: false, // Phase 4, opt-in
    clipboard: true, // quick-share reads the clipboard safely
    screenshot: true, // quick-share shares configured screenshots
  };
}
