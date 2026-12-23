import { existsSync, readFileSync } from "node:fs";
import { DaemonConfigSchema, type DaemonConfig } from "./schema.ts";

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export interface LoadConfigOptions {
  /** Returns the file contents, or undefined when the file does not exist. */
  readFile?: (path: string) => string | undefined;
  /** TOML parser, injectable so tests do not depend on the Bun runtime. */
  parseToml?: (text: string) => unknown;
}

export interface LoadedConfig {
  config: DaemonConfig;
  source: "file" | "defaults";
  path: string;
}

function defaultReadFile(path: string): string | undefined {
  return existsSync(path) ? readFileSync(path, "utf8") : undefined;
}

/**
 * Loads and validates `config.toml`.
 *
 * A missing file is not an error: documented defaults apply. An unreadable or
 * invalid file is an error and must not silently fall back to defaults.
 */
export function loadConfig(path: string, options: LoadConfigOptions = {}): LoadedConfig {
  const readFile = options.readFile ?? defaultReadFile;
  const parseToml = options.parseToml ?? ((text: string) => Bun.TOML.parse(text));

  const text = readFile(path);
  if (text === undefined) {
    return { config: DaemonConfigSchema.parse({}), source: "defaults", path };
  }

  let raw: unknown;
  try {
    raw = parseToml(text);
  } catch (error) {
    throw new ConfigError(
      `invalid TOML in ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const parsed = DaemonConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
      .join("; ");
    throw new ConfigError(`invalid configuration in ${path}: ${details}`);
  }
  return { config: parsed.data, source: "file", path };
}
