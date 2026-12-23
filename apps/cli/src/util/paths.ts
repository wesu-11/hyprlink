import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  DAEMON_SOCKET_NAME,
  ENGINE_SOCKET_NAME,
  HYPRLINK_CONFIG_DIR_NAME,
  HYPRLINK_CONFIG_FILE_NAME,
  HYPRLINK_RUNTIME_DIR_NAME,
} from "@hyprlink/protocol";

export type CliPathEnvironment = Record<string, string | undefined>;

export interface CliPaths {
  runtimeDir: string | null;
  daemonSocket: string | null;
  engineSocket: string | null;
  configFile: string;
}

/** Resolves the local paths the CLI needs; never requires a running daemon. */
export function resolveCliPaths(env: CliPathEnvironment = process.env): CliPaths {
  const home = env["HOME"] !== undefined && env["HOME"].length > 0 ? env["HOME"] : homedir();
  const runtimeRoot = env["XDG_RUNTIME_DIR"];
  const runtimeDir =
    runtimeRoot !== undefined && runtimeRoot.length > 0 && isAbsolute(runtimeRoot)
      ? join(runtimeRoot, HYPRLINK_RUNTIME_DIR_NAME)
      : null;
  const configHome = env["XDG_CONFIG_HOME"] ?? join(home, ".config");
  return {
    runtimeDir,
    daemonSocket: runtimeDir === null ? null : join(runtimeDir, DAEMON_SOCKET_NAME),
    engineSocket: runtimeDir === null ? null : join(runtimeDir, ENGINE_SOCKET_NAME),
    configFile: join(configHome, HYPRLINK_CONFIG_DIR_NAME, HYPRLINK_CONFIG_FILE_NAME),
  };
}
