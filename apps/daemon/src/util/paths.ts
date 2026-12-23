import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  DAEMON_SOCKET_NAME,
  ENGINE_SOCKET_NAME,
  HYPRLINK_CONFIG_DIR_NAME,
  HYPRLINK_CONFIG_FILE_NAME,
  HYPRLINK_RUNTIME_DIR_NAME,
} from "@hyprlink/protocol";

/** Environment used to resolve HyprLink paths (injectable for tests). */
export type PathEnvironment = Record<string, string | undefined>;

export interface PathLayout {
  /** `$XDG_RUNTIME_DIR`; required for sockets. */
  runtimeRoot: string;
  /** `$XDG_RUNTIME_DIR/hyprlink` (mode 0700), daemon and engine sockets live here. */
  runtimeDir: string;
  daemonSocket: string;
  engineSocket: string;
  configDir: string;
  configFile: string;
  dataDir: string;
  cacheDir: string;
  /** HyprLink-created quick-share artifacts. */
  shareDir: string;
  stateDir: string;
  /** LocalSend identity and peer trust; owned by the Rust engine only. */
  localsendStateDir: string;
}

export class MissingRuntimeDirError extends Error {
  constructor() {
    super("XDG_RUNTIME_DIR is not set; cannot locate the HyprLink sockets");
    this.name = "MissingRuntimeDirError";
  }
}

export class InvalidRuntimeDirError extends Error {
  constructor(value: string) {
    super(`XDG_RUNTIME_DIR must be an absolute path (got ${JSON.stringify(value)})`);
    this.name = "InvalidRuntimeDirError";
  }
}

export function resolvePaths(env: PathEnvironment = process.env): PathLayout {
  const home = env["HOME"] !== undefined && env["HOME"].length > 0 ? env["HOME"] : homedir();
  const runtimeRoot = env["XDG_RUNTIME_DIR"];
  if (runtimeRoot === undefined || runtimeRoot.length === 0) {
    throw new MissingRuntimeDirError();
  }
  if (!isAbsolute(runtimeRoot)) {
    throw new InvalidRuntimeDirError(runtimeRoot);
  }
  const configHome = env["XDG_CONFIG_HOME"] ?? join(home, ".config");
  const dataHome = env["XDG_DATA_HOME"] ?? join(home, ".local", "share");
  const cacheHome = env["XDG_CACHE_HOME"] ?? join(home, ".cache");
  const stateHome = env["XDG_STATE_HOME"] ?? join(home, ".local", "state");
  const runtimeDir = join(runtimeRoot, HYPRLINK_RUNTIME_DIR_NAME);
  const configDir = join(configHome, HYPRLINK_CONFIG_DIR_NAME);
  const stateDir = join(stateHome, "hyprlink");
  return {
    runtimeRoot,
    runtimeDir,
    daemonSocket: join(runtimeDir, DAEMON_SOCKET_NAME),
    engineSocket: join(runtimeDir, ENGINE_SOCKET_NAME),
    configDir,
    configFile: join(configDir, HYPRLINK_CONFIG_FILE_NAME),
    dataDir: join(dataHome, "hyprlink"),
    cacheDir: join(cacheHome, "hyprlink"),
    shareDir: join(cacheHome, "hyprlink", "share"),
    stateDir,
    localsendStateDir: join(stateDir, "localsend"),
  };
}

/**
 * Creates `dir` if needed and enforces an owner-only mode.
 *
 * Refuses symlinks: a symlinked runtime directory would move the sockets
 * somewhere HyprLink did not intend.
 */
export function ensurePrivateDir(dir: string, mode = 0o700): void {
  mkdirSync(dir, { recursive: true, mode });
  const stat = lstatSync(dir);
  if (!stat.isDirectory()) {
    throw new Error(`${dir} exists but is not a directory`);
  }
  if ((stat.mode & 0o777) !== mode) {
    chmodSync(dir, mode);
  }
}
