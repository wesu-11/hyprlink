import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  DesktopActionRequestSchema,
  type DesktopActionRequest,
  type DesktopActionResult,
  type DevicePermission,
  type DispatchMode,
} from "@hyprlink/protocol";
import { RequestError } from "../ipc/errors.ts";
import type { Logger } from "../util/log.ts";
import type { HyprlandHealth } from "@hyprlink/protocol";

/** The transport surface actions need (fakeable in tests). */
export interface ActionIpc {
  readonly health: HyprlandHealth;
  request(command: string): Promise<string>;
}

/**
 * Typed desktop action registry.
 *
 * Every action is declared here with a fixed dispatch template. Phones can
 * only name a declared action with validated arguments; they never submit a
 * dispatcher name, Lua source, shell command or path. Hyprland's Lua mode
 * evaluates dispatch arguments as code, so the only values interpolated are
 * integers and `0x` hex window addresses that were validated by the schema.
 */

export type ActionActor =
  | { kind: "phone"; deviceId: string; permissions: readonly DevicePermission[] }
  | { kind: "desktop" };

export interface ActionContext {
  actor: ActionActor;
  windowExists: (address: string) => boolean;
}

const WINDOW_ADDRESS = /^0x[0-9a-f]{1,15}$/;

function assertAddress(address: string): string {
  if (!WINDOW_ADDRESS.test(address)) {
    throw new RequestError("BAD_REQUEST", "invalid window address");
  }
  return address;
}

function assertWorkspaceId(id: number): number {
  if (!Number.isInteger(id) || id < 1 || id > 1000) {
    throw new RequestError("BAD_REQUEST", "invalid workspace id");
  }
  return id;
}

/**
 * Chooses how dispatch arguments are interpreted.
 *
 * Hyprland 0.55+ with a Lua config evaluates them as Lua. Detection in
 * `auto` mode is a documented heuristic (a `hyprland.lua` in the config
 * directory); an explicit configuration value always wins.
 */
export function detectDispatchMode(
  configured: DispatchMode,
  configDir: string,
  exists: (path: string) => boolean = existsSync,
): "lua" | "legacy" {
  if (configured === "lua" || configured === "legacy") return configured;
  return exists(join(configDir, "hyprland.lua")) ? "lua" : "legacy";
}

/**
 * Builds the exact dispatch sequence for one validated action.
 *
 * Templates are fixed per action; only validated integers and window
 * addresses are interpolated. Most actions are one dispatcher. Hyprland's Lua
 * `window.move` accepts no window argument (only the active window), so a
 * targeted move is a fixed two-step sequence: focus the target, then move the
 * active window.
 */
export function buildDispatchSequence(
  mode: "lua" | "legacy",
  request: DesktopActionRequest,
): string[] {
  if (mode === "lua") {
    switch (request.action) {
      case "workspace.focus":
        return [`hl.dsp.focus({ workspace = ${assertWorkspaceId(request.args.workspaceId)} })`];
      case "window.focus":
        return [`hl.dsp.focus({ window = "address:${assertAddress(request.args.address)}" })`];
      case "window.close":
        return [
          `hl.dsp.window.close({ window = "address:${assertAddress(request.args.address)}" })`,
        ];
      case "window.moveToWorkspace":
        return [
          `hl.dsp.focus({ window = "address:${assertAddress(request.args.address)}" })`,
          `hl.dsp.window.move({ workspace = ${assertWorkspaceId(request.args.workspaceId)} })`,
        ];
      case "window.toggleFloating":
        return [
          `hl.dsp.window.float({ action = "toggle", window = "address:${assertAddress(
            request.args.address,
          )}" })`,
        ];
      case "window.toggleFullscreen":
        return [
          `hl.dsp.window.fullscreen({ mode = "fullscreen", window = "address:${assertAddress(
            request.args.address,
          )}" })`,
        ];
    }
  }
  switch (request.action) {
    case "workspace.focus":
      return [`workspace ${assertWorkspaceId(request.args.workspaceId)}`];
    case "window.focus":
      return [`focuswindow address:${assertAddress(request.args.address)}`];
    case "window.close":
      return [`closewindow address:${assertAddress(request.args.address)}`];
    case "window.moveToWorkspace":
      return [
        `movetoworkspace ${assertWorkspaceId(
          request.args.workspaceId,
        )},address:${assertAddress(request.args.address)}`,
      ];
    case "window.toggleFloating":
      return [`togglefloating address:${assertAddress(request.args.address)}`];
    case "window.toggleFullscreen":
      return [`fullscreen 0,address:${assertAddress(request.args.address)}`];
  }
  return []
}

export interface HyprlandActionServiceOptions {
  ipc: ActionIpc;
  logger: Logger;
  mode: "lua" | "legacy";
  /** Actions stay off until the dispatch templates were smoke-tested. */
  enabled: () => boolean;
}

export class HyprlandActionService {
  readonly #ipc: ActionIpc;
  readonly #logger: Logger;
  readonly #mode: "lua" | "legacy";
  readonly #enabled: () => boolean;

  constructor(options: HyprlandActionServiceOptions) {
    this.#ipc = options.ipc;
    this.#logger = options.logger;
    this.#mode = options.mode;
    this.#enabled = options.enabled;
  }

  get mode(): "lua" | "legacy" {
    return this.#mode;
  }

  async execute(raw: unknown, context: ActionContext): Promise<DesktopActionResult> {
    const parsed = DesktopActionRequestSchema.safeParse(raw);
    if (!parsed.success) {
      throw new RequestError(
        "BAD_REQUEST",
        parsed.error.issues
          .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
          .join("; "),
      );
    }
    const request = parsed.data;

    if (context.actor.kind === "phone" && !context.actor.permissions.includes("desktop.actions")) {
      this.#logDenied(context, request, "permission denied");
      throw new RequestError("PERMISSION_DENIED", "this device may not control the desktop");
    }
    if (!this.#enabled()) {
      this.#logDenied(context, request, "actions disabled");
      throw new RequestError(
        "ACTIONS_DISABLED",
        "desktop actions are disabled until the dispatch templates are smoke-tested",
      );
    }
    if (this.#ipc.health.state !== "connected") {
      throw new RequestError("HYPRLAND_UNAVAILABLE", "Hyprland IPC is not connected");
    }
    const _args: Record<string, unknown> = request.args as Record<string, unknown>;
    if ("address" in _args && !context.windowExists(_args.address as string)) {
      throw new RequestError("WINDOW_NOT_FOUND", "the window is not open any more");
    }

    const sequence = buildDispatchSequence(this.#mode, request);
    for (let index = 0; index < sequence.length; index++) {
      await this.#dispatch(sequence[index]!, request, context);
      // A targeted move is focus-then-move: never move whatever happened to
      // be focused if the target vanished in between.
      if (
        index === 0 &&
        sequence.length > 1 &&
        request.action === "window.moveToWorkspace"
      ) {
        const focused = await this.#activeWindowAddress();
        if (focused !== request.args.address) {
          throw new RequestError(
            "DISPATCH_FAILED",
            "the target window could not be focused; nothing was moved",
          );
        }
      }
    }

    this.#logger.info("desktop action", {
      action: request.action,
      actor: context.actor.kind,
      mode: this.#mode,
      deviceId: context.actor.kind === "phone" ? context.actor.deviceId : undefined,
    });
    return { action: request.action, dispatched: true };
  }

  async #dispatch(
    expression: string,
    request: DesktopActionRequest,
    context: ActionContext,
  ): Promise<void> {
    let response: string;
    try {
      response = await this.#ipc.request(`dispatch ${expression}`);
    } catch (error) {
      throw new RequestError(
        "HYPRLAND_UNAVAILABLE",
        error instanceof Error ? error.message : String(error),
      );
    }
    const outcome = response.trim();
    if (/^ok\b/.test(outcome)) return;
    const reason = outcome.replace(/[\r\n]+/g, " ").slice(0, 200) || "dispatch failed";
    this.#logger.warn("desktop action rejected by Hyprland", {
      action: request.action,
      actor: context.actor.kind,
      reason,
    });
    throw new RequestError("DISPATCH_FAILED", `Hyprland rejected the action: ${reason}`);
  }

  async #activeWindowAddress(): Promise<string | null> {
    let raw: string;
    try {
      raw = await this.#ipc.request("j/activewindow");
    } catch (error) {
      throw new RequestError(
        "HYPRLAND_UNAVAILABLE",
        error instanceof Error ? error.message : String(error),
      );
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new RequestError("DISPATCH_FAILED", "Hyprland returned invalid active-window state");
    }
    if (typeof parsed !== "object" || parsed === null) return null;
    const address = (parsed as { address?: unknown }).address;
    return typeof address === "string" && /^0x[0-9a-f]{1,15}$/.test(address) ? address : null;
  }

  #logDenied(context: ActionContext, request: DesktopActionRequest, reason: string): void {
    this.#logger.warn("desktop action denied", {
      action: request.action,
      actor: context.actor.kind,
      deviceId: context.actor.kind === "phone" ? context.actor.deviceId : undefined,
      reason,
    });
  }
}
