#!/usr/bin/env bun
import { isAbsolute } from "node:path";
import { parseArgs } from "node:util";
import { PROTOCOL_VERSION } from "@hyprlink/protocol";
import { detectCapabilities } from "./capabilities.ts";
import { ConfigError, loadConfig } from "./config/index.ts";
import { DaemonIpcServer } from "./ipc/daemon-server.ts";
import { EngineClient } from "./ipc/engine-client.ts";
import { detectSession } from "./session.ts";
import { Logger, parseLogLevel } from "./util/log.ts";
import {
  InvalidRuntimeDirError,
  MissingRuntimeDirError,
  ensurePrivateDir,
  resolvePaths,
} from "./util/paths.ts";
import { DAEMON_VERSION } from "./version.ts";

const HELP = `hyprlinkd ${DAEMON_VERSION} - HyprLink desktop daemon

Usage: hyprlinkd [options]

Options:
  --config <path>         Configuration file (default: $XDG_CONFIG_HOME/hyprlink/config.toml)
  --socket <path>         Local client socket (default: $XDG_RUNTIME_DIR/hyprlink/daemon.sock)
  --engine-socket <path>  LocalSend engine socket (default: $XDG_RUNTIME_DIR/hyprlink/localsend.sock)
  --log-level <level>     trace | debug | info | warn | error (default: info)
  -h, --help              Show this help
  -V, --version           Print the version
`;

interface CliOptions {
  config: string | undefined;
  socket: string | undefined;
  engineSocket: string | undefined;
  logLevel: string | undefined;
  help: boolean;
  version: boolean;
}

function parseCli(args: string[]): CliOptions {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      config: { type: "string" },
      socket: { type: "string" },
      "engine-socket": { type: "string" },
      "log-level": { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "V" },
    },
  });
  return {
    config: values.config,
    socket: values.socket,
    engineSocket: values["engine-socket"],
    logLevel: values["log-level"],
    help: values.help ?? false,
    version: values.version ?? false,
  };
}

/** Runs the daemon; resolves when it shuts down. Exported for tests. */
export async function runDaemon(args: string[]): Promise<number> {
  const options = parseCli(args);
  if (options.help) {
    process.stdout.write(HELP);
    return 0;
  }
  if (options.version) {
    process.stdout.write(`${DAEMON_VERSION}\n`);
    return 0;
  }

  const logger = new Logger({
    level: parseLogLevel(options.logLevel ?? process.env["HYPRLINK_LOG_LEVEL"]) ?? "info",
    scope: "hyprlinkd",
  });

  // Validate path overrides before touching the filesystem or connecting.
  for (const [flag, value] of [
    ["--socket", options.socket],
    ["--engine-socket", options.engineSocket],
  ] as const) {
    if (value !== undefined && !isAbsolute(value)) {
      logger.error(`${flag} must be an absolute path`, { path: value });
      return 2;
    }
  }

  let paths;
  try {
    paths = resolvePaths();
  } catch (error) {
    if (error instanceof MissingRuntimeDirError || error instanceof InvalidRuntimeDirError) {
      logger.error(error.message);
      return 2;
    }
    throw error;
  }

  const configPath = options.config ?? paths.configFile;
  let loadedConfig;
  try {
    loadedConfig = loadConfig(configPath);
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error("configuration error", { error: error.message, path: configPath });
      return 2;
    }
    throw error;
  }
  logger.info("configuration loaded", { path: loadedConfig.path, source: loadedConfig.source });

  ensurePrivateDir(paths.runtimeDir);
  const session = detectSession();
  const capabilities = detectCapabilities();
  if (!session.hyprland) {
    logger.warn("Hyprland session not detected; desktop features will be unavailable");
  }

  const engineSocketPath = options.engineSocket ?? paths.engineSocket;
  const engine = new EngineClient({ socketPath: engineSocketPath, logger: logger.child("engine") });
  engine.start();

  const socketPath = options.socket ?? paths.daemonSocket;
  const startedAt = Date.now();
  const server = new DaemonIpcServer({
    socketPath,
    logger: logger.child("ipc"),
    status: () => ({
      daemonVersion: DAEMON_VERSION,
      protocolVersion: PROTOCOL_VERSION,
      pid: process.pid,
      uptimeMs: Date.now() - startedAt,
      socketPath,
      session,
      engine: engine.health,
    }),
    capabilities: () => capabilities,
    engineStatus: () => ({ health: engine.health, status: engine.status }),
  });
  try {
    await server.start();
  } catch (error) {
    // A failed bind must not leave the engine's reconnect timer keeping the
    // process alive.
    engine.stop();
    throw error;
  }

  logger.info("hyprlinkd started", {
    version: DAEMON_VERSION,
    pid: process.pid,
    socketPath,
    engineSocketPath,
    wayland: session.wayland,
    hyprland: session.hyprland,
  });

  const shutdown = new Promise<void>((resolve) => {
    let requested = false;
    const handle = (signal: string): void => {
      if (requested) return;
      requested = true;
      logger.info("shutting down", { signal });
      resolve();
    };
    process.on("SIGINT", () => handle("SIGINT"));
    process.on("SIGTERM", () => handle("SIGTERM"));
  });

  await shutdown;
  engine.stop();
  await server.stop();
  logger.info("hyprlinkd stopped");
  return 0;
}

if (import.meta.main) {
  runDaemon(Bun.argv.slice(2)).then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`hyprlinkd fatal: ${error instanceof Error ? error.stack : String(error)}\n`);
      process.exitCode = 1;
    },
  );
}
