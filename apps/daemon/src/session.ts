import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { SessionInfo } from "@hyprlink/protocol";

export type SessionEnvironment = Record<string, string | undefined>;

export interface SessionDetectionOptions {
  exists?: (path: string) => boolean;
}

/**
 * Detects the graphical session without requiring it.
 *
 * `hyprlinkd` may run outside a Hyprland session (degraded mode); only
 * `hyprlink-engine` must stay independent of these variables entirely.
 */
export function detectSession(
  env: SessionEnvironment = process.env,
  options: SessionDetectionOptions = {},
): SessionInfo {
  const exists = options.exists ?? existsSync;
  const runtimeDir = env["XDG_RUNTIME_DIR"] !== undefined && env["XDG_RUNTIME_DIR"].length > 0
    ? env["XDG_RUNTIME_DIR"]
    : null;

  let wayland = false;
  if (env["WAYLAND_DISPLAY"] !== undefined && env["WAYLAND_DISPLAY"].length > 0 && runtimeDir !== null) {
    const display = env["WAYLAND_DISPLAY"];
    wayland = exists(isAbsolute(display) ? display : join(runtimeDir, display));
  }

  let hyprland = false;
  if (
    env["HYPRLAND_INSTANCE_SIGNATURE"] !== undefined &&
    env["HYPRLAND_INSTANCE_SIGNATURE"].length > 0 &&
    runtimeDir !== null
  ) {
    const instanceDir = join(runtimeDir, "hypr", env["HYPRLAND_INSTANCE_SIGNATURE"]);
    hyprland = exists(join(instanceDir, ".socket.sock"));
  }

  return { runtimeDir, wayland, hyprland };
}
