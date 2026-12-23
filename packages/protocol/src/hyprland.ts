import { z } from "zod";

/**
 * Normalized Hyprland desktop models.
 *
 * These are HyprLink's own projection. Raw `hyprctl -j` payloads are parsed and
 * validated inside the daemon (`apps/daemon/src/hyprland/raw.ts`) and never
 * reach clients; a field renamed or missing upstream must not leak through.
 */

/** Window addresses are Hyprland's `0x`-prefixed lowercase hex ids. */
export const WindowAddressSchema = z.string().regex(/^0x[0-9a-f]{1,15}$/);
export type WindowAddress = z.infer<typeof WindowAddressSchema>;

/** Workspace names are free-form but bounded (`1`, `special:magic`, `name`). */
export const WorkspaceNameSchema = z.string().min(1).max(256);

export const HyprlandWorkspaceSchema = z
  .object({
    /** Numeric id; special workspaces use negative ids. */
    id: z.number().int(),
    name: WorkspaceNameSchema,
    monitor: z.string().max(256),
    windows: z.number().int().nonnegative(),
    hasFullscreen: z.boolean(),
    lastWindowAddress: WindowAddressSchema.nullable(),
    lastWindowTitle: z.string().max(1024),
    isSpecial: z.boolean(),
    isPersistent: z.boolean(),
  })
  .strict();
export type HyprlandWorkspace = z.infer<typeof HyprlandWorkspaceSchema>;

export const HyprlandWindowSchema = z
  .object({
    address: WindowAddressSchema,
    workspaceId: z.number().int(),
    workspaceName: WorkspaceNameSchema,
    monitor: z.string().max(256),
    class: z.string().max(512),
    initialClass: z.string().max(512),
    title: z.string().max(2048),
    pid: z.number().int().nonnegative(),
    x: z.number().int(),
    y: z.number().int(),
    width: z.number().int().nonnegative(),
    height: z.number().int().nonnegative(),
    floating: z.boolean(),
    /** 0 = none, 1 = maximized, 2 = fullscreen, 3 = maximized fullscreen. */
    fullscreen: z.number().int().min(0).max(3),
    pinned: z.boolean(),
    mapped: z.boolean(),
    hidden: z.boolean(),
    focusHistoryId: z.number().int().nonnegative(),
  })
  .strict();
export type HyprlandWindow = z.infer<typeof HyprlandWindowSchema>;

export const HyprlandMonitorSchema = z
  .object({
    id: z.number().int().nonnegative(),
    name: z.string().min(1).max(256),
    description: z.string().max(512),
    width: z.number().int().nonnegative(),
    height: z.number().int().nonnegative(),
    refreshRate: z.number().nonnegative(),
    x: z.number().int(),
    y: z.number().int(),
    scale: z.number().positive(),
    focused: z.boolean(),
    activeWorkspaceId: z.number().int(),
    activeWorkspaceName: WorkspaceNameSchema,
    specialWorkspaceName: z.string().max(256),
    disabled: z.boolean(),
    dpmsStatus: z.boolean(),
  })
  .strict();
export type HyprlandMonitor = z.infer<typeof HyprlandMonitorSchema>;

export const HyprlandConnectionStateSchema = z.enum([
  "connected",
  "connecting",
  "disconnected",
]);
export type HyprlandConnectionState = z.infer<typeof HyprlandConnectionStateSchema>;

export const HyprlandHealthSchema = z
  .object({
    state: HyprlandConnectionStateSchema,
    /** Directory containing `.socket.sock` / `.socket2.sock`, when known. */
    socketDir: z.string().max(4096).nullable(),
    compositorVersion: z.string().max(256).nullable(),
    lastError: z.string().max(1024).nullable(),
    lastConnectedAt: z.number().int().nonnegative().nullable(),
    reconnectAttempt: z.number().int().nonnegative(),
  })
  .strict();
export type HyprlandHealth = z.infer<typeof HyprlandHealthSchema>;

/**
 * One consistent projection of the desktop.
 *
 * `revision` increases with every applied snapshot or delta. A client must
 * ignore payloads older than the revision it already holds. A snapshot is
 * always complete: a phone that connects late never depends on having seen
 * earlier events.
 */
export const DesktopStateSnapshotSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    health: HyprlandHealthSchema,
    activeWorkspaceId: z.number().int().nullable(),
    activeWorkspaceName: WorkspaceNameSchema.nullable(),
    focusedWindowAddress: WindowAddressSchema.nullable(),
    workspaces: z.array(HyprlandWorkspaceSchema).max(128),
    windows: z.array(HyprlandWindowSchema).max(2048),
    monitors: z.array(HyprlandMonitorSchema).max(32),
    updatedAtEpochMs: z.number().int().nonnegative(),
  })
  .strict();
export type DesktopStateSnapshot = z.infer<typeof DesktopStateSnapshotSchema>;

export const DesktopDeltaSchema = z.discriminatedUnion("type", [
  z
    .object({
      revision: z.number().int().nonnegative(),
      type: z.literal("workspace"),
      change: z.enum(["created", "updated", "removed"]),
      workspace: HyprlandWorkspaceSchema,
    })
    .strict(),
  z
    .object({
      revision: z.number().int().nonnegative(),
      type: z.literal("window"),
      change: z.enum(["opened", "updated", "closed"]),
      window: HyprlandWindowSchema,
    })
    .strict(),
  z
    .object({
      revision: z.number().int().nonnegative(),
      type: z.literal("monitor"),
      change: z.enum(["added", "updated", "removed"]),
      monitor: HyprlandMonitorSchema,
    })
    .strict(),
  z
    .object({
      revision: z.number().int().nonnegative(),
      type: z.literal("activeWorkspace"),
      workspaceId: z.number().int().nullable(),
      workspaceName: WorkspaceNameSchema.nullable(),
    })
    .strict(),
  z
    .object({
      revision: z.number().int().nonnegative(),
      type: z.literal("focusedWindow"),
      address: WindowAddressSchema.nullable(),
    })
    .strict(),
  z
    .object({
      revision: z.number().int().nonnegative(),
      type: z.literal("invalidated"),
      reason: z.string().min(1).max(512),
    })
    .strict(),
]);
export type DesktopDelta = z.infer<typeof DesktopDeltaSchema>;

/**
 * The only desktop operations a remote client may request in Phase 3.
 *
 * Names are a closed enum and arguments are validated here; the daemon maps
 * each entry to a fixed Hyprland dispatch template. A phone can never submit
 * a dispatcher name, a Lua expression, a command string or a path.
 */
export const DesktopActionNames = [
  "workspace.focus",
  "window.focus",
  "window.close",
  "window.moveToWorkspace",
  "window.toggleFloating",
  "window.toggleFullscreen",
] as const;
export const DesktopActionNameSchema = z.enum(DesktopActionNames);
export type DesktopActionName = z.infer<typeof DesktopActionNameSchema>;

export const WorkspaceFocusArgsSchema = z
  .object({ workspaceId: z.number().int().min(1).max(1000) })
  .strict();

export const WindowTargetArgsSchema = z.object({ address: WindowAddressSchema }).strict();

export const WindowMoveToWorkspaceArgsSchema = z
  .object({
    address: WindowAddressSchema,
    workspaceId: z.number().int().min(1).max(1000),
  })
  .strict();

export const DesktopActionRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("workspace.focus"), args: WorkspaceFocusArgsSchema }).strict(),
  z.object({ action: z.literal("window.focus"), args: WindowTargetArgsSchema }).strict(),
  z.object({ action: z.literal("window.close"), args: WindowTargetArgsSchema }).strict(),
  z
    .object({ action: z.literal("window.moveToWorkspace"), args: WindowMoveToWorkspaceArgsSchema })
    .strict(),
  z.object({ action: z.literal("window.toggleFloating"), args: WindowTargetArgsSchema }).strict(),
  z
    .object({ action: z.literal("window.toggleFullscreen"), args: WindowTargetArgsSchema })
    .strict(),
]);
export type DesktopActionRequest = z.infer<typeof DesktopActionRequestSchema>;

export const DesktopActionResultSchema = z
  .object({
    action: DesktopActionNameSchema,
    dispatched: z.boolean(),
  })
  .strict();
export type DesktopActionResult = z.infer<typeof DesktopActionResultSchema>;

/**
 * How `hyprctl dispatch` arguments are interpreted.
 *
 * Hyprland 0.55+ with a Lua config evaluates the argument as Lua; older or
 * non-Lua configurations use the classic dispatcher string. `auto` decides
 * from the config directory at startup; an explicit value overrides it.
 */
export const DispatchModeSchema = z.enum(["auto", "lua", "legacy"]);
export type DispatchMode = z.infer<typeof DispatchModeSchema>;
