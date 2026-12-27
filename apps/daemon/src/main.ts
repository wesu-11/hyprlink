#!/usr/bin/env bun
import { join, isAbsolute } from "node:path";
import { homedir } from "node:os";
import { statSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  PROTOCOL_VERSION,
  type DesktopActionResult,
  type LocalSendSetDefaultPeerResult,
  type Phase4InvokeResult,
  type SettingsView,
} from "@hyprlink/protocol";
import { INPUT_ACTIONS, POWER_ACTIONS, type Phase4ActionName } from "@hyprlink/protocol";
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
import { AudioAdapter } from "./features/audio.ts";
import { DisplayAdapter } from "./features/display.ts";
import { PowerAdapter, type PowerAction } from "./features/power.ts";
import { InputAdapter } from "./features/input.ts";
import { PresenterAdapter } from "./features/presenter.ts";
import { Phase4ArgSchemas, Phase4ActionNames } from "@hyprlink/protocol";
import { TokenBucketRateLimiter } from "./util/rate-limit.ts";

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

  // Phase 4 feature adapters (desktop controls, remote input, presenter mode).
  const audio = new AudioAdapter();
  const display = new DisplayAdapter();
  const power = new PowerAdapter();
  const input = new InputAdapter();
  const presenter = new PresenterAdapter();

  // Reflect actual tool availability in capabilities so clients see honest state.
  // ydotool only counts when its daemon socket exists; ddcutil only counts
  // when a DDC/CI monitor is actually detected (probed below, cached).
  capabilities.input = input.pointerAvailable() || input.keyboardAvailable();
  capabilities.displayNightLight = display.nightLightAvailable();
  capabilities.externalMonitorBrightness = false; // refined by the probe below
  capabilities.scenesEnabled = false; // no scene backend implemented
  capabilities.powerEnabled = power.available();
  void display
    .getState()
    .then((state) => {
      capabilities.externalMonitorBrightness = state.externalMonitors.some(
        (m) => m.supportsDdc,
      );
    })
    .catch(() => {
      capabilities.externalMonitorBrightness = false;
    });

  // Remote-input rate limit (pointer/keyboard bursts from one device).
  const inputRateLimiter = new TokenBucketRateLimiter({
    capacity: 120,
    refillPerSecond: 60,
  });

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
    executeAction: async (request, actor) => {
      const action = (request as any).action as string | undefined;
      if (action && (Phase4ActionNames as readonly string[]).includes(action)) {
        const result = await executePhase4Action(action, (request as any).args, actor);
        const data = result.data as { confirmRequired?: boolean; warning?: string } | undefined;
        return {
          action: action as Phase4ActionName,
          dispatched: result.ok,
          ...(data?.confirmRequired !== undefined ? { confirmRequired: data.confirmRequired } : {}),
          ...(data?.warning !== undefined ? { warning: data.warning } : {}),
          data: result.data,
        } as DesktopActionResult;
      }
      return hyprland.executeAction(request, actor);
    },
    staticDir:
      config.phone.static_dir !== ""
        ? config.phone.static_dir
        : join(import.meta.dir, "../../phone/dist"),
    onEvent: (event, data) => server?.broadcast(event, data),
  });
  const phoneService = phone;

  // Presenter timer is daemon-owned: fan every change out to Quickshell
  // (local IPC) and paired phones (WebSocket) so both stay consistent.
  presenter.subscribe((timer) => {
    server?.broadcast("presenter.changed", { ...timer });
    phoneService.broadcastPresenter(timer);
  });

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
    if (patch.phase4 !== undefined) {
      if (patch.phase4.inputEnabled !== undefined) {
        // inputEnabled is a config-level opt-in; actual availability depends on backends
        logger.info("phase4 inputEnabled updated", { inputEnabled: patch.phase4.inputEnabled });
      }
      if (patch.phase4.powerEnabled !== undefined) {
        capabilities.powerEnabled = patch.phase4.powerEnabled && power.available();
      }
    }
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

  /**
 * Execute a Phase 4 desktop control action.
 *
 * Validates permissions server-side for every operation, validates arguments
 * against fixed schemas, and maps to fixed executable + argv tables.
 * Phone input can never influence the command line.
 */
async function executePhase4Action(
  action: string,
  actionParams: Record<string, unknown>,
  actor: { kind: string; deviceId?: string; permissions?: readonly string[] },
): Promise<{ action: string; ok: boolean; data: unknown }> {
  const permissions = actor?.permissions ?? [];
  const isDesktop = actor?.kind === "desktop";
  const hasInputPerm = permissions.includes("input");
  const hasPowerPerm = permissions.includes("power");
  const hasDesktopPerm = permissions.includes("desktop.actions");

  const localOnlyActions = ["input.setEnabled", "input.emergencyDisable"];
  const presenterActions = ["presenter.start", "presenter.pause", "presenter.reset"];
  const audioDisplayActions = [
    "audio.getVolume", "audio.setVolume", "audio.listSinks", "audio.setDefaultSink",
    "audio.getMicrophone", "audio.setMicrophoneMuted",
    "display.getBrightness", "display.setBrightness", "display.setMonitorBrightness",
    "display.setNightLight", "display.getNightLight", "display.listScenes", "display.listPreferences",
  ];

  // Local desktop clients (Quickshell IPC, same-user socket) may do anything;
  // phones are re-checked against their current grants on EVERY operation,
  // so revocation takes effect on the very next request.
  if (!isDesktop) {
    if (localOnlyActions.includes(action)) {
      throw new RequestError(
        "PERMISSION_DENIED",
        "input enablement and emergency disable are desktop-only controls",
      );
    }
    if ((INPUT_ACTIONS as readonly string[]).includes(action)) {
      if (!hasInputPerm) {
        throw new RequestError("PERMISSION_DENIED", "remote input is disabled for this device");
      }
      if (!config.phase4.inputEnabled) {
        throw new RequestError("ACTIONS_DISABLED", "remote input is not enabled on the desktop");
      }
    }
    if ((POWER_ACTIONS as readonly string[]).includes(action) && !hasPowerPerm) {
      throw new RequestError("PERMISSION_DENIED", "power actions are disabled for this device");
    }
    if (
      (audioDisplayActions.includes(action) || presenterActions.includes(action)) &&
      !hasDesktopPerm
    ) {
      throw new RequestError("PERMISSION_DENIED", "this device may not control the desktop");
    }
  }

  // Bounded injection rate for pointer/keyboard actions.
  if ((INPUT_ACTIONS as readonly string[]).includes(action)) {
    const key = actor?.deviceId ?? actor?.kind ?? "unknown";
    if (!inputRateLimiter.tryConsume(key)) {
      throw new RequestError("RATE_LIMITED", "remote input rate limit exceeded");
    }
  }

  // Validate arguments against fixed schema
  const argSchema = (Phase4ArgSchemas as Record<string, import("zod").ZodType>)[action];
  if (!argSchema) {
    throw new RequestError("BAD_REQUEST", `unknown phase4 action: ${action}`);
  }
  const parsed = argSchema.safeParse(actionParams);
  if (!parsed.success) {
    throw new RequestError(
      "BAD_REQUEST",
      parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    );
  }
  const validated = parsed.data as Record<string, unknown>;

  try {
    // ----- Audio (wpctl) -----
    if (action === "audio.getVolume") {
      const state = await audio.getState();
      const sinkIndex = (validated.sinkIndex as number) ?? state.defaultSinkIndex;
      if (sinkIndex === null) {
        return { action, ok: true, data: { volume: null, sinks: state.sinks } };
      }
      const volume = await audio.getVolume(sinkIndex);
      return { action, ok: true, data: { volume, sinkIndex, sinks: state.sinks } };
    }
    if (action === "audio.setVolume") {
      const sinkIndex = (validated.sinkIndex as number) ?? (await audio.getState()).defaultSinkIndex;
      if (sinkIndex === null) throw new Error("no default audio sink");
      await audio.setVolume(sinkIndex, validated.value as number);
      return { action, ok: true, data: { sinkIndex, volume: validated.value } };
    }
    if (action === "audio.listSinks") {
      const state = await audio.getState();
      return { action, ok: true, data: { sinks: state.sinks } };
    }
    if (action === "audio.setDefaultSink") {
      await audio.setDefaultSink(validated.sinkIndex as number);
      return { action, ok: true, data: { sinkIndex: validated.sinkIndex } };
    }
    if (action === "audio.getMicrophone") {
      const state = await audio.getState();
      const micIndex = (validated.sourceIndex as number) ?? state.defaultMicIndex;
      if (micIndex === null) {
        return { action, ok: true, data: { muted: null, sources: state.sources } };
      }
      const mic = await audio.getMicrophone(micIndex);
      return { action, ok: true, data: { muted: mic.muted, sourceIndex: micIndex } };
    }
    if (action === "audio.setMicrophoneMuted") {
      const micIndex = (validated.sourceIndex as number) ?? (await audio.getState()).defaultMicIndex;
      if (micIndex === null) throw new Error("no default microphone");
      await audio.setMicrophoneMuted(micIndex, validated.muted as boolean);
      return { action, ok: true, data: { sourceIndex: micIndex, muted: validated.muted } };
    }

    // ----- Display (brightnessctl, ddcutil, hyprsunset) -----
    if (action === "display.getBrightness") {
      const state = await display.getState();
      return { action, ok: true, data: state };
    }
    if (action === "display.setBrightness") {
      await display.setBrightness(validated.level as number);
      return { action, ok: true, data: { level: validated.level } };
    }
    if (action === "display.setMonitorBrightness") {
      await display.setMonitorBrightness(validated.monitorId as string, validated.level as number);
      return { action, ok: true, data: { monitorId: validated.monitorId, level: validated.level } };
    }
    if (action === "display.setNightLight") {
      await display.setNightLight(validated.enabled as boolean);
      return { action, ok: true, data: { enabled: validated.enabled } };
    }
    if (action === "display.getNightLight") {
      const state = await display.getState();
      return { action, ok: true, data: state.nightLight };
    }
    if (action === "display.listScenes") {
      return { action, ok: true, data: { scenes: [] } };
    }
    if (action === "display.listPreferences") {
      return { action, ok: true, data: { preferences: {} } };
    }

    // ----- Power (loginctl, systemctl) -----
    if (action === "power.action") {
      const powerAction = validated.action as PowerAction;
      const confirm = validated.confirm as boolean | undefined;
      const result = await power.execute(powerAction, confirm);
      return { action, ok: result.executed, data: result };
    }

    // ----- Remote input (ydotool, wtype) -----
    if ((INPUT_ACTIONS as readonly string[]).includes(action) && input.isEmergencyDisabled()) {
      throw new RequestError("ACTIONS_DISABLED", "remote input is emergency-disabled");
    }
    if (action === "input.pointerMove") {
      await input.pointerMove(validated.dx as number, validated.dy as number);
      return { action, ok: true, data: { dx: validated.dx, dy: validated.dy } };
    }
    if (action === "input.pointerClick") {
      await input.pointerClick(validated.button as "left" | "right");
      return { action, ok: true, data: { button: validated.button } };
    }
    if (action === "input.pointerDown") {
      await input.pointerDown(validated.button as "left" | "right");
      return { action, ok: true, data: { button: validated.button } };
    }
    if (action === "input.pointerUp") {
      await input.pointerUp(validated.button as "left" | "right");
      return { action, ok: true, data: { button: validated.button } };
    }
    if (action === "input.scroll") {
      await input.scroll(validated.direction as "up" | "down" | "left" | "right", validated.amount as number);
      return { action, ok: true, data: { direction: validated.direction, amount: validated.amount } };
    }
    if (action === "input.dragStart") {
      await input.dragStart(validated.button as "left" | "right");
      return { action, ok: true, data: { button: validated.button } };
    }
    if (action === "input.dragMove") {
      await input.dragMove(validated.dx as number, validated.dy as number);
      return { action, ok: true, data: { dx: validated.dx, dy: validated.dy } };
    }
    if (action === "input.dragEnd") {
      await input.dragEnd(validated.button as "left" | "right");
      return { action, ok: true, data: { button: validated.button } };
    }
    if (action === "input.keyboardType") {
      await input.keyboardType(validated.text as string);
      return { action, ok: true, data: { text: validated.text } };
    }
    if (action === "input.keyboardKey") {
      await input.keyboardKey(validated.key as string);
      return { action, ok: true, data: { key: validated.key } };
    }
    if (action === "input.keyboardCombo") {
      await input.keyboardCombo(validated.combo as string);
      return { action, ok: true, data: { combo: validated.combo } };
    }

    // ----- Presenter mode -----
    if (action === "presenter.start") {
      return { action, ok: true, data: presenter.start() };
    }
    if (action === "presenter.pause") {
      return { action, ok: true, data: presenter.pause() };
    }
    if (action === "presenter.reset") {
      return { action, ok: true, data: presenter.reset() };
    }

    // ----- Input enablement / emergency disable -----
    if (action === "input.setEnabled") {
      if (validated.enabled === true) input.reenable();
      else input.emergencyDisable();
      return { action, ok: true, data: { enabled: validated.enabled as boolean } };
    }
    if (action === "input.emergencyDisable") {
      input.emergencyDisable();
      return { action, ok: true, data: { emergencyDisabled: true } };
    }

    throw new RequestError("BAD_REQUEST", `unknown phase4 action: ${action}`);
  } catch (error) {
    if (error instanceof RequestError) throw error;
    throw new RequestError("ACTIONS_DISABLED", error instanceof Error ? error.message : String(error));
  }
}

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
      phase4: {
        invoke: async (params: { action: string; params: Record<string, unknown> }) => {
          const result = await executePhase4Action(params.action, params.params, {
            kind: "desktop",
            permissions: [],
          });
          return result as Phase4InvokeResult;
        },
        getState: async () => {
          const [audioState, displayState] = await Promise.all([
            audio.available()
              ? audio.getState().catch(() => null)
              : Promise.resolve(null),
            display.available()
              ? display.getState().catch(() => null)
              : Promise.resolve(null),
          ]);
          const backends = input.detectBackends();
          return {
            input: {
              available: backends.pointer.available || backends.keyboard.available,
              pointerBackend: backends.pointer,
              keyboardBackend: backends.keyboard,
              emergencyDisabled: input.isEmergencyDisabled(),
              enabled: config.phase4.inputEnabled,
            },
            audio: audioState,
            display: displayState,
            power: {
              available: power.available(),
              enabled: config.phase4.powerEnabled,
            },
            presenter: presenter.getState(),
          };
        },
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
