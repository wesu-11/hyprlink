import {
  closeSync,
  existsSync,
  fchmodSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { DaemonConfigSchema, type DaemonConfig } from "./schema.ts";

/**
 * Serializes the daemon configuration as TOML.
 *
 * Only the fixed, schema-validated shape is written: no user-controlled keys
 * or table names can appear, and strings are escaped with JSON escapes, which
 * are a subset of TOML basic-string escapes.
 */
export function serializeConfig(config: DaemonConfig): string {
  const parsed = DaemonConfigSchema.parse(config);
  const string = (value: string): string => JSON.stringify(value);
  const lines: string[] = [
    "[phone]",
    `enabled = ${String(parsed.phone.enabled)}`,
    `bind_address = ${string(parsed.phone.bind_address)}`,
    `port = ${String(parsed.phone.port)}`,
    `public_host = ${string(parsed.phone.public_host)}`,
    `static_dir = ${string(parsed.phone.static_dir)}`,
    "",
    "[hyprland]",
    `actions_enabled = ${String(parsed.hyprland.actions_enabled)}`,
    `dispatch_mode = ${string(parsed.hyprland.dispatch_mode)}`,
    "",
    "[share]",
    `screenshot_directory = ${string(parsed.share.screenshot_directory)}`,
    `downloads_directory = ${string(parsed.share.downloads_directory)}`,
    `default_recipient_fingerprint = ${string(parsed.share.default_recipient_fingerprint)}`,
    "",
    "[share.quick_share]",
    `local_shortcuts_enabled = ${String(parsed.share.quick_share.local_shortcuts_enabled)}`,
    "",
    "[localsend]",
    `receive_directory = ${string(parsed.localsend.receive_directory)}`,
    `auto_accept_paired = ${String(parsed.localsend.auto_accept_paired)}`,
    `offer_timeout_seconds = ${String(parsed.localsend.offer_timeout_seconds)}`,
    "",
  ];
  return lines.join("\n");
}

export interface SaveConfigOptions {
  /** Injectable suffix source for tests; defaults to random hex. */
  randomSuffix?: () => string;
}

const MAX_TEMP_ATTEMPTS = 5;

/**
 * Atomically replaces `path` with the serialized configuration.
 *
 * The temporary file is created exclusively (`O_CREAT | O_EXCL`, mode 0600) in
 * the same directory: a pre-existing path (including a symlink) is never
 * followed or overwritten, and a crash never leaves a truncated config.
 */
export function saveConfig(
  path: string,
  config: DaemonConfig,
  options: SaveConfigOptions = {},
): void {
  const contents = serializeConfig(config);
  const parent = dirname(path);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const suffix = options.randomSuffix ?? (() => randomBytes(6).toString("hex"));

  for (let attempt = 0; attempt < MAX_TEMP_ATTEMPTS; attempt += 1) {
    const temp = join(parent, `.config.toml.${process.pid}.${suffix()}.tmp`);
    let fd: number;
    try {
      // "wx" = O_CREAT | O_EXCL: fails on an existing file or symlink.
      fd = openSync(temp, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") continue;
      throw error;
    }
    try {
      fchmodSync(fd, 0o600);
      writeSync(fd, contents);
    } finally {
      closeSync(fd);
    }
    try {
      renameSync(temp, path);
      return;
    } finally {
      // Only reached on a failed rename; never remove the saved config.
      if (existsSync(temp)) rmSync(temp, { force: true });
    }
  }
  throw new Error("could not create an exclusive temporary config file");
}
