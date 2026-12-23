import {
  DispatchModeSchema,
  type DesktopActionRequest,
  type DesktopActionResult,
  type DesktopDelta,
  type DesktopStateSnapshot,
  type DispatchMode,
  type HyprlandHealth,
} from "@hyprlink/protocol";
import { RequestError } from "../ipc/errors.ts";
import type { Logger } from "../util/log.ts";
import {
  HyprlandIpc,
  resolveHyprlandSocketPaths,
  type HyprlandConnectionListener,
  type HyprlandEvent,
  type HyprlandEventListener,
  type HyprlandSocketPaths,
} from "./ipc.ts";
import {
  HyprlandParseError,
  normalizeActiveWindow,
  normalizeActiveWorkspace,
  normalizeMonitors,
  normalizeWindows,
  normalizeWorkspaces,
} from "./raw.ts";
import { DesktopState } from "./state.ts";
import { HyprlandActionService, detectDispatchMode, type ActionActor } from "./actions.ts";

/** The transport surface the service needs (fakeable in tests). */
export interface HyprlandIpcLink {
  readonly health: HyprlandHealth;
  onEvent(listener: HyprlandEventListener): () => void;
  onConnectionChange(listener: HyprlandConnectionListener): () => void;
  start(): void;
  stop(): void;
  request(command: string): Promise<string>;
}

export interface HyprlandServiceOptions {
  env: Record<string, string | undefined>;
  logger: Logger;
  /** Hyprland configuration directory (dispatch-mode detection). */
  hyprlandConfigDir: string;
  dispatchMode: DispatchMode;
  /** Actions stay disabled until the user smoke-tested the templates. */
  actionsEnabled: () => boolean;
  onSnapshot: (snapshot: DesktopStateSnapshot) => void;
  onDelta: (delta: DesktopDelta) => void;
  /** Injectable transport; the default is built from the session environment. */
  ipc?: HyprlandIpcLink;
  socketPaths?: HyprlandSocketPaths | null;
  now?: () => number;
  /** Coalescing window for event-triggered refreshes. */
  refreshDelayMs?: number;
}

type RefreshKind = "workspaces" | "clients" | "monitors" | "active";

const KNOWN_EVENTS = new Set([
  "workspace",
  "focusedmon",
  "activewindow",
  "activewindowv2",
  "openwindow",
  "closewindow",
  "movewindow",
  "windowtitle",
  "windowtitlev2",
  "changefloatingmode",
  "fullscreen",
  "pin",
  "monitoradded",
  "monitoraddedv2",
  "monitorremoved",
  "createworkspace",
  "destroyworkspace",
  "renameworkspace",
  "moveworkspace",
  "activespecial",
]);

function normalizeEventAddress(value: string): string | null {
  // The event socket historically sends bare hex ("5575db8df460"), while
  // `hyprctl -j` uses "0x5575db8df460". Accept both, store one canonical form.
  const match = /^(?:0x)?([0-9a-f]{1,15})$/.exec(value.trim());
  return match === null ? null : `0x${match[1]}`;
}

function parseAddressAndValue(data: string): { address: string; value: string } | null {
  const comma = data.indexOf(",");
  if (comma <= 0) return null;
  const address = normalizeEventAddress(data.slice(0, comma));
  if (address === null) return null;
  return { address, value: data.slice(comma + 1) };
}

/**
 * Owns the Hyprland IPC subscription and the desktop-state projection.
 *
 * On connect it takes a full snapshot; events then update the state
 * incrementally. Structural events that cannot be interpreted safely trigger
 * a coalesced refresh of just the affected part (or a full resync after a
 * failure). A compositor restart clears the state before the new snapshot, so
 * stale data is never published as current.
 */
export class HyprlandService {
  readonly #logger: Logger;
  readonly #state: DesktopState;
  readonly #ipc: HyprlandIpcLink | null;
  readonly #onSnapshot: (snapshot: DesktopStateSnapshot) => void;
  readonly #onDelta: (delta: DesktopDelta) => void;
  readonly #refreshDelayMs: number;
  readonly #actions: HyprlandActionService | null;

  #unsubscribeEvent: (() => void) | undefined;
  #unsubscribeConnection: (() => void) | undefined;
  #refreshTimers = new Map<RefreshKind, ReturnType<typeof setTimeout>>();
  #syncTimer: ReturnType<typeof setTimeout> | undefined;
  #started = false;
  #generation = 0;
  #syncAttempt = 0;

  constructor(options: HyprlandServiceOptions) {
    this.#logger = options.logger;
    this.#onSnapshot = options.onSnapshot;
    this.#onDelta = options.onDelta;
    this.#refreshDelayMs = options.refreshDelayMs ?? 150;

    const paths =
      options.socketPaths !== undefined
        ? options.socketPaths
        : resolveHyprlandSocketPaths(options.env);
    this.#ipc =
      options.ipc ??
      (paths === null
        ? null
        : new HyprlandIpc({ paths, logger: options.logger.child("ipc") }));

    const initialHealth: HyprlandHealth =
      this.#ipc?.health ?? {
        state: "disconnected",
        socketDir: null,
        compositorVersion: null,
        lastError: "Hyprland session not detected",
        lastConnectedAt: null,
        reconnectAttempt: 0,
      };

    this.#state = new DesktopState(initialHealth, {
      onDelta: (delta) => this.#onDelta(delta),
      ...(options.now === undefined ? {} : { now: options.now }),
    });

    if (this.#ipc !== null) {
      const mode = detectDispatchMode(
        DispatchModeSchema.parse(options.dispatchMode),
        options.hyprlandConfigDir,
      );
      this.#actions = new HyprlandActionService({
        ipc: this.#ipc,
        logger: options.logger.child("actions"),
        mode,
        enabled: options.actionsEnabled,
      });
    } else {
      this.#actions = null;
    }
  }

  get available(): boolean {
    return this.#ipc !== null;
  }

  get health(): HyprlandHealth {
    return this.#state.health;
  }

  get snapshot(): DesktopStateSnapshot {
    return this.#state.snapshot();
  }

  get actionMode(): "lua" | "legacy" | null {
    return this.#actions?.mode ?? null;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    if (this.#ipc === null) {
      this.#onSnapshot(this.#state.snapshot());
      return;
    }
    this.#unsubscribeEvent = this.#ipc.onEvent((event) => this.#handleEvent(event));
    this.#unsubscribeConnection = this.#ipc.onConnectionChange((health) =>
      this.#handleConnection(health),
    );
    this.#ipc.start();
  }

  stop(): void {
    this.#started = false;
    this.#generation += 1;
    this.#unsubscribeEvent?.();
    this.#unsubscribeConnection?.();
    this.#unsubscribeEvent = undefined;
    this.#unsubscribeConnection = undefined;
    this.#clearTimers();
    this.#ipc?.stop();
  }

  async executeAction(
    request: DesktopActionRequest,
    actor: ActionActor,
  ): Promise<DesktopActionResult> {
    if (this.#actions === null) {
      throw new RequestError("HYPRLAND_UNAVAILABLE", "Hyprland is not available");
    }
    return await this.#actions.execute(request, {
      actor,
      windowExists: (address) => this.#state.hasWindow(address),
    });
  }

  #handleConnection(health: HyprlandHealth): void {
    this.#generation += 1;
    this.#clearTimers();
    if (health.state === "connected") {
      this.#state.setHealth(health);
      this.#syncAttempt = 0;
      this.#onSnapshot(this.#state.snapshot());
      void this.#fullSync(this.#generation);
    } else {
      this.#onSnapshot(this.#state.markDisconnected(health));
    }
  }

  #handleEvent(event: HyprlandEvent): void {
    if (!KNOWN_EVENTS.has(event.name)) {
      this.#logger.debug("ignoring unknown Hyprland event", { event: event.name });
      return;
    }
    try {
      switch (event.name) {
        case "activewindowv2": {
          const address = normalizeEventAddress(event.data.split(",", 1)[0] ?? "");
          this.#state.setFocusedWindow(address);
          break;
        }
        case "activewindow":
        case "workspace":
        case "focusedmon":
        case "activespecial":
          this.#schedule("active");
          // Monitors carry their own activeWorkspace fields.
          this.#schedule("monitors");
          break;
        case "openwindow":
        case "movewindow":
          this.#schedule("clients");
          // Workspace window counts and last-window fields changed too.
          this.#schedule("workspaces");
          break;
        case "windowtitle":
        case "windowtitlev2":
          this.#schedule("clients");
          break;
        case "closewindow": {
          const address = normalizeEventAddress(event.data.split(",", 1)[0] ?? "");
          if (address !== null) {
            this.#state.removeWindow(address);
            this.#schedule("workspaces");
          } else this.#invalidate(`invalid closewindow event: ${event.data.slice(0, 64)}`);
          break;
        }
        case "changefloatingmode": {
          const parsed = parseAddressAndValue(event.data);
          if (parsed === null || (parsed.value !== "0" && parsed.value !== "1")) {
            this.#invalidate(`invalid changefloatingmode event`);
            break;
          }
          this.#state.updateWindow(parsed.address, { floating: parsed.value === "1" });
          break;
        }
        case "pin": {
          const parsed = parseAddressAndValue(event.data);
          if (parsed === null || (parsed.value !== "0" && parsed.value !== "1")) {
            this.#invalidate(`invalid pin event`);
            break;
          }
          this.#state.updateWindow(parsed.address, { pinned: parsed.value === "1" });
          break;
        }
        case "fullscreen": {
          const snapshot = this.#state.snapshot();
          if (snapshot.focusedWindowAddress !== null) {
            this.#state.updateWindow(snapshot.focusedWindowAddress, {
              fullscreen: event.data.trim() === "1" ? 2 : 0,
            });
          }
          break;
        }
        case "monitoradded":
        case "monitoraddedv2":
        case "monitorremoved":
          this.#schedule("monitors");
          break;
        case "createworkspace":
        case "destroyworkspace":
        case "renameworkspace":
        case "moveworkspace":
          this.#schedule("workspaces");
          break;
      }
    } catch (error) {
      this.#invalidate(
        `event ${event.name} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  #invalidate(reason: string): void {
    this.#logger.warn("desktop state invalidated", { reason });
    this.#state.invalidate(reason);
    this.#onSnapshot(this.#state.snapshot());
    this.#scheduleFullSync();
  }

  #schedule(kind: RefreshKind): void {
    if (this.#refreshTimers.has(kind)) return;
    const generation = this.#generation;
    this.#refreshTimers.set(
      kind,
      setTimeout(() => {
        this.#refreshTimers.delete(kind);
        void this.#refresh(kind, generation);
      }, this.#refreshDelayMs),
    );
  }

  #scheduleFullSync(): void {
    if (this.#syncTimer !== undefined) return;
    const generation = this.#generation;
    this.#syncAttempt += 1;
    const delay = Math.min(1000 * this.#syncAttempt, 10_000);
    this.#syncTimer = setTimeout(() => {
      this.#syncTimer = undefined;
      void this.#fullSync(generation);
    }, delay);
  }

  async #refresh(kind: RefreshKind, generation: number): Promise<void> {
    if (this.#ipc === null || generation !== this.#generation) return;
    try {
      switch (kind) {
        case "workspaces": {
          const raw = await this.#json("j/workspaces");
          if (generation !== this.#generation) return;
          this.#state.replaceWorkspaces(normalizeWorkspaces(raw));
          break;
        }
        case "clients": {
          const raw = await this.#json("j/clients");
          if (generation !== this.#generation) return;
          this.#state.replaceWindows(normalizeWindows(raw));
          break;
        }
        case "monitors": {
          const raw = await this.#json("j/monitors");
          if (generation !== this.#generation) return;
          this.#state.replaceMonitors(normalizeMonitors(raw));
          break;
        }
        case "active": {
          const [workspaceRaw, windowRaw] = await Promise.all([
            this.#json("j/activeworkspace"),
            this.#json("j/activewindow"),
          ]);
          if (generation !== this.#generation) return;
          const workspace = normalizeActiveWorkspace(workspaceRaw);
          this.#state.setActiveWorkspace(workspace.id, workspace.name);
          this.#state.setFocusedWindow(normalizeActiveWindow(windowRaw));
          break;
        }
      }
    } catch (error) {
      if (generation !== this.#generation) return;
      this.#invalidate(
        `refresh ${kind} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  async #fullSync(generation: number): Promise<void> {
    if (this.#ipc === null || generation !== this.#generation) return;
    try {
      const [workspacesRaw, clientsRaw, monitorsRaw, activeWorkspaceRaw, activeWindowRaw] =
        await Promise.all([
          this.#json("j/workspaces"),
          this.#json("j/clients"),
          this.#json("j/monitors"),
          this.#json("j/activeworkspace"),
          this.#json("j/activewindow"),
        ]);
      const version = await this.#ipc.request("version").catch(() => "");
      if (generation !== this.#generation) return;
      const activeWorkspace = normalizeActiveWorkspace(activeWorkspaceRaw);
      const snapshot = this.#state.applySnapshot(
        {
          workspaces: normalizeWorkspaces(workspacesRaw),
          windows: normalizeWindows(clientsRaw),
          monitors: normalizeMonitors(monitorsRaw),
          activeWorkspace,
          focusedWindowAddress: normalizeActiveWindow(activeWindowRaw),
        },
        { ...this.#ipc.health, state: "connected", lastError: null },
      );
      const match = /Hyprland\s+([0-9][^\s]*)/.exec(version);
      this.#state.setCompositorVersion(match?.[1] ?? null);
      this.#syncAttempt = 0;
      this.#onSnapshot({ ...snapshot, health: this.#state.health });
    } catch (error) {
      if (generation !== this.#generation) return;
      this.#invalidate(
        `snapshot failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  #clearTimers(): void {
    for (const timer of this.#refreshTimers.values()) clearTimeout(timer);
    this.#refreshTimers.clear();
    if (this.#syncTimer !== undefined) {
      clearTimeout(this.#syncTimer);
      this.#syncTimer = undefined;
    }
  }

  /** One `j/...` request, parsed as JSON. */
  async #json(command: string): Promise<unknown> {
    if (this.#ipc === null) throw new HyprlandParseError("Hyprland is not connected");
    const text = await this.#ipc.request(command);
    try {
      return JSON.parse(text);
    } catch {
      throw new HyprlandParseError(`${command}: response is not valid JSON`);
    }
  }
}
