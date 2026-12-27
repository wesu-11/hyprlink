import type { DaemonCapabilities } from "@hyprlink/protocol";

/**
 * Reports only functionality that actually exists in this build.
 *
 * Tool presence (`grim`, `wl-copy`, `hyprctl`, …) is a dependency check, not a
 * capability: `hyprlinkctl doctor` reports dependencies separately. A feature
 * is advertised here only once the daemon implements it. `hyprland` and
 * `phoneApi` are refined at runtime by `hyprlinkd` (session availability and
 * the explicit phone API enable switch).
 */
export function detectCapabilities(): DaemonCapabilities {
  return {
    phoneApi: false, // overridden by hyprlinkd with the runtime enable state
    hyprland: false, // overridden by hyprlinkd when a Hyprland session is available
    localsend: true, // engine bridge, device/transfer events, approvals
    quickshellIpc: true, // local Unix-socket IPC server with pushed events
    input: false, // Phase 4, opt-in
    displayNightLight: false, // capability-detected
    externalMonitorBrightness: false, // capability-detected
    scenesEnabled: false, // capability-detected
    powerEnabled: false, // per-device permission, default off
    clipboard: true, // quick-share reads the clipboard safely
    screenshot: true, // quick-share shares configured screenshots
  };
}
