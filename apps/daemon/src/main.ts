#!/usr/bin/env bun
import { join, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { statSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  PROTOCOL_VERSION,
  type LocalSendSetDefaultPeerResult,
  type SettingsView,
} from "@hyprlink/protocol";
import { detectCapabilities } from "./capabilities.ts";
import {
  ConfigError,
  loadConfig,
  saveConfig,
  type DaemonConfig,
} from "./config/index.ts";
import {
  applySettingsUpdate,
  setDefaultPeerInConfig,
  setPhoneEnabledInConfig,
  settingsView,
} from "./settings/view.ts";
import { DaemonIpcServer } from "./ipc/daemon-server.ts";
import { EngineClient } from "./ipc/engine-client.ts";
import { RequestError } from "./ipc/errors.ts";
import { LocalSendService } from "./localsend/service.ts";
import { LocalSendState } from "./localsend/state.ts";
import { HyprlandService } from "./hyprland/service.ts";
import { PhoneService } from "./phone/service.ts";
import { ArtifactRegistry } from "./quick-share/artifacts.ts";
import { waylandClipboardRunner } from "./quick-share/clipboard.ts";
import { QuickShareService } from "./quick-share/service.ts";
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
    ["--config", options.config],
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
  let config: DaemonConfig;
  try {
    config = loadConfig(configPath).config;
  } catch (error) {
    if (error instanceof ConfigError) {
      logger.error("configuration error", { error: error.message, path: configPath });
      return 2;
    }
    throw error;
  }
  logger.info("configuration loaded", { path: configPath });

  ensurePrivateDir(paths.runtimeDir);
  ensurePrivateDir(paths.shareDir);
  ensurePrivateDir(paths.dataDir);
  ensurePrivateDir(paths.stateDir);
  const session = detectSession();
  const capabilities = detectCapabilities();
  if (!session.hyprland) {
    logger.warn("Hyprland session not detected; desktop features will be unavailable");
  }

  const databasePath = join(paths.dataDir, "hyprlink.sqlite");
  const artifacts = ArtifactRegistry.open(databasePath, { ownedRoot: paths.shareDir });
  artifacts.prune();

  const engineSocketPath = options.engineSocket ?? paths.engineSocket;
  const engineClient = new EngineClient({
    socketPath: engineSocketPath,
    logger: logger.child("engine"),
  });
  const state = new LocalSendState(engineClient.health);

  let server: DaemonIpcServer | undefined;
  // Assigned before any event can be published (localsend.start() runs after).
  let quickShare: QuickShareService;

  const publish = (event: string, data: Record<string, unknown>): void => {
    if (
      event === "localsend.transfer.completed" ||
      event === "localsend.transfer.failed" ||
      event === "localsend.transfer.cancelled"
    ) {
      const transferId = (data as { transferId?: unknown }).transferId;
      if (typeof transferId === "string") quickShare.onTransferTerminal(transferId);
    }
    server?.broadcast(event, data);
  };

  /** With no desktop UI connected, offers must not sit unanswered. */
  const enforceApprovalSurface = (): void => {
    if (server !== undefined && server.desktopUiClients === 0) {
      void localsend
        .declineAllPending("no desktop approval surface")
        .catch((error: unknown) =>
          logger.warn("could not decline pending offers", { error: String(error) }),
        );
    }
  };

  const localsend = new LocalSendService({
    client: engineClient,
    state,
    logger: logger.child("localsend"),
    settings: () => config,
    shareRoots: () => quickShare.approvedRoots(),
    onEvent: (event, data) => {
      publish(event, data);
      if (event === "localsend.incoming.request" || event === "state.snapshot") {
        enforceApprovalSurface();
      }
    },
  });

  quickShare = new QuickShareService({
    config: () => config,
    paths,
    artifacts,
    localsend,
    clipboardRunner: () => waylandClipboardRunner(),
  });

  // Hyprland publishes desktop state to the local dashboard and paired phones.
  let phone: PhoneService | undefined;
  const hyprland = new HyprlandService({
    env: process.env,
    logger: logger.child("hyprland"),
    hyprlandConfigDir: join(
      process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"),
      "hypr",
    ),
    dispatchMode: config.hyprland.dispatch_mode,
    actionsEnabled: () => config.hyprland.actions_enabled,
    onSnapshot: (snapshot) => {
      server?.broadcast("hyprland.snapshot", snapshot);
      phone?.broadcastDesktopSnapshot(snapshot);
    },
    onDelta: (delta) => {
      server?.broadcast("hyprland.delta", delta);
      phone?.broadcastDesktopDelta(delta);
    },
  });

  phone = new PhoneService({
    config: () => config,
    paths,
    logger: logger.child("phone"),
    snapshot: () => hyprland.snapshot,
    executeAction: (request, actor) => hyprland.executeAction(request, actor),
    staticDir:
      config.phone.static_dir !== ""
        ? config.phone.static_dir
        : join(import.meta.dir, "../../phone/dist"),
    onEvent: (event, data) => server?.broadcast(event, data),
  });
  const phoneService = phone;

  capabilities.hyprland = hyprland.available;
  capabilities.phoneApi = phoneService.enabled;

  const updateSettings = async (
    patch: Parameters<typeof applySettingsUpdate>[1],
  ): Promise<SettingsView> => {
    for (const [label, value] of [
      ["screenshot folder", patch.share?.screenshotDirectory],
      ["downloads folder", patch.share?.downloadsDirectory],
    ] as const) {
      if (value === undefined || value === "") continue;
      let valid = false;
      try {
        valid = statSync(value).isDirectory();
      } catch {
        valid = false;
      }
      if (!valid) {
        throw new RequestError("BAD_REQUEST", `the ${label} does not exist or is not a directory`);
      }
    }
    const previous = config;
    const next = applySettingsUpdate(config, patch);
    saveConfig(configPath, next);
    config = next;
    if (next.share.downloads_directory !== previous.share.downloads_directory) {
      // Existing download artifact ids must not survive a root change.
      artifacts.expireSource("download");
    }
    try {
      await localsend.applySettings();
    } catch (error) {
      // Saved locally; the engine applies it when it reconnects.
      logger.warn("settings saved but the engine is unavailable", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return settingsView(config, state.statusResult().status);
  };

  const setDefaultPeer = async (fingerprint: string): Promise<LocalSendSetDefaultPeerResult> => {
    const normalized = fingerprint.toUpperCase();
    if (normalized !== "") {
      const device = state.deviceByFingerprint(normalized);
      if (device === null) {
        throw new RequestError("PEER_UNAVAILABLE", "the device is not currently discovered");
      }
      if (!device.verified) {
        throw new RequestError(
          "PEER_UNVERIFIED",
          "the device fingerprint was not verified over TLS",
        );
      }
      const paired = await localsend.listPaired();
      if (!paired.devices.some((entry) => entry.fingerprint.toUpperCase() === normalized)) {
        throw new RequestError("PEER_UNAVAILABLE", "the device is not paired");
      }
    }
    const next = setDefaultPeerInConfig(config, normalized);
    saveConfig(configPath, next);
    config = next;
    return { fingerprint: config.share.default_recipient_fingerprint };
  };

  const forgetDevice = async (fingerprint: string): Promise<{ removed: boolean }> => {
    const result = await localsend.forgetDevice(fingerprint);
    if (
      result.removed &&
      config.share.default_recipient_fingerprint.toUpperCase() === fingerprint.toUpperCase()
    ) {
      const next = setDefaultPeerInConfig(config, "");
      saveConfig(configPath, next);
      config = next;
    }
    return result;
  };

  const openReceiveFolder = async (): Promise<{ opened: boolean; path: string }> => {
    const status = state.statusResult().status;
    const path = status?.receiveDir ?? config.localsend.receive_directory;
    if (path === null || path === "") {
      throw new RequestError(
        "ENGINE_UNAVAILABLE",
        "the receive folder is unknown while the engine is disconnected",
      );
    }
    if (!isAbsolute(path) || path.includes("\0")) {
      throw new RequestError("BAD_REQUEST", "the receive folder is not a valid absolute path");
    }
    if (Bun.which("xdg-open") === null) {
      throw new RequestError("UNAVAILABLE", "xdg-open is not installed");
    }
    Bun.spawn({
      cmd: ["xdg-open", path],
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }).unref();
    return { opened: true, path };
  };

  const socketPath = options.socket ?? paths.daemonSocket;
  const startedAt = Date.now();
  server = new DaemonIpcServer({
    socketPath,
    logger: logger.child("ipc"),
    handlers: {
      status: () => ({
        daemonVersion: DAEMON_VERSION,
        protocolVersion: PROTOCOL_VERSION,
        pid: process.pid,
        uptimeMs: Date.now() - startedAt,
        socketPath,
        session,
        engine: engineClient.health,
      }),
      capabilities: () => ({
        ...capabilities,
        hyprland: hyprland.available,
        phoneApi: phoneService.enabled,
      }),
      engineStatus: () => ({ health: engineClient.health, status: engineClient.status }),
      localsend: {
        getSnapshot: () => state.snapshot(),
        getStatus: () => state.statusResult(),
        listDevices: () => state.devicesResult(),
        refreshDiscovery: () => localsend.refreshDiscovery(),
        discover: (params) => localsend.discover(params.host, params.port),
        listIncoming: () => state.incomingResult(),
        decideIncoming: (params) =>
          localsend.decideIncoming({
            requestId: params.requestId,
            accept: params.accept,
            ...(params.fileIds === undefined ? {} : { fileIds: params.fileIds }),
          }),
        sendSelectedFiles: (params, requestId) =>
          localsend.sendSelectedFiles({ target: params.target, paths: params.paths }, requestId),
        cancelTransfer: (transferId) => localsend.cancelTransfer(transferId),
        listTransfers: () => state.transfersResult(),
        listPaired: () => localsend.listPaired(),
        pairDevice: (fingerprint) => localsend.pairDevice(fingerprint),
        forgetDevice,
        openReceiveFolder,
        setDefaultPeer,
        listQuickShareArtifacts: () => quickShare.listArtifacts(),
        quickShareArtifact: (artifactId, requestId) =>
          quickShare.artifact(artifactId, requestId),
        quickShareClipboard: (requestId) => quickShare.clipboard(requestId),
        quickShareRecent: (source, requestId) => quickShare.recent(source, requestId),
      },
      settings: {
        get: () => settingsView(config, state.statusResult().status),
        update: updateSettings,
      },
      hyprland: {
        getSnapshot: () => hyprland.snapshot,
        action: (params) => hyprland.executeAction(params, { kind: "desktop" }),
      },
      phone: {
        getStatus: () => phoneService.overview(),
        setEnabled: (enabled) => {
          const previous = config;
          if (previous.phone.enabled !== enabled) {
            const next = setPhoneEnabledInConfig(previous, enabled);
            saveConfig(configPath, next);
            config = next;
          }
          try {
            return phoneService.setEnabled(enabled);
          } catch (error) {
            if (previous.phone.enabled !== enabled) {
              saveConfig(configPath, previous);
              config = previous;
            }
            throw error;
          }
        },
        getTlsInfo: () => phoneService.tlsInfo(),
        startPairing: () => phoneService.startPairing(),
        cancelPairing: () => {
          phoneService.cancelPairing();
          return phoneService.overview();
        },
        approve: (claimId) => phoneService.approveClaim(claimId),
        reject: (claimId) => {
          phoneService.rejectClaim(claimId);
          return phoneService.overview();
        },
        listDevices: () => ({ devices: phoneService.listDevices() }),
        revokeDevice: (deviceId) => ({ revoked: phoneService.revokeDevice(deviceId) }),
        setPermissions: (deviceId, permissions) =>
          phoneService.setPermissions(deviceId, permissions),
      },
    },
    onDesktopUiClientsChanged: (count) => {
      if (count === 0) enforceApprovalSurface();
    },
  });

  try {
    await server.start();
  } catch (error) {
    artifacts.close();
    throw error;
  }
  hyprland.start();
  phoneService.start();
  localsend.start();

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
  hyprland.stop();
  localsend.stop();
  await server.stop();
  phoneService.stop();
  artifacts.close();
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
