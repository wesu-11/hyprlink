import { z } from "zod";
import {
  Phase4ActionNameSchema,
  Phase4ActionNames,
  Phase4ArgSchemas,
} from "./phase4.ts";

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

/** Hyprland 0.57 `type` discriminator on workspace/client objects. */
export const WorkspaceTypeSchema = z.enum(["normal", "special"]);
export type WorkspaceType = z.infer<typeof WorkspaceTypeSchema>;

export const HyprlandWorkspaceSchema = z
  .object({
    /**
     * Numeric id. Required for normal workspaces; special workspaces on
     * Hyprland 0.57 omit it entirely (`null` here), older versions used
     * negative ids, which are preserved when present.
     */
    id: z.number().int().nullable(),
    /** Hyprland `address`: numeric-as-string for numbered workspaces, the workspace name otherwise (`special:communication`). */
    address: z.string().min(1).max(256),
    type: WorkspaceTypeSchema,
    name: WorkspaceNameSchema,
    monitor: z.string().max(256),
    windows: z.number().int().nonnegative(),
    hasFullscreen: z.boolean(),
    lastWindowAddress: WindowAddressSchema.nullable(),
    lastWindowTitle: z.string().max(1024),
    isSpecial: z.boolean(),
    isPersistent: z.boolean(),
  })
  .strict()
  .superRefine((workspace, ctx) => {
    if (workspace.type === "normal" && workspace.id === null) {
      ctx.addIssue({
        code: "custom",
        path: ["id"],
        message: "normal workspaces require a numeric id",
      });
    }
    if (workspace.isSpecial !== (workspace.type === "special")) {
      ctx.addIssue({
        code: "custom",
        path: ["isSpecial"],
        message: "isSpecial must match type",
      });
    }
  });
export type HyprlandWorkspace = z.infer<typeof HyprlandWorkspaceSchema>;

export const HyprlandWindowSchema = z
  .object({
    address: WindowAddressSchema,
    /** Numeric workspace id; `null` for special workspaces (Hyprland 0.57 omits it). */
    workspaceId: z.number().int().nullable(),
    /** Hyprland workspace `address` (`"1"`, `"special:communication"`, …). */
    workspaceAddress: z.string().min(1).max(256),
    workspaceType: WorkspaceTypeSchema,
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
  .strict()
  .superRefine((window, ctx) => {
    if (window.workspaceType === "normal" && window.workspaceId === null) {
      ctx.addIssue({
        code: "custom",
        path: ["workspaceId"],
        message: "clients on normal workspaces require a numeric workspace id",
      });
    }
  });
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
    /** `null` when the monitor's active workspace reference has no numeric id (special). */
    activeWorkspaceId: z.number().int().nullable(),
    activeWorkspaceName: WorkspaceNameSchema,
    /** Currently-shown special workspace on this monitor ("" when none). */
    specialWorkspaceAddress: z.string().max(256),
    specialWorkspaceType: z.enum(["normal", "special", ""]),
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

// Phase 4 actions (desktop controls, remote input, presenter mode) share the
// same `{ action, args }` request shape as the Phase 3 actions.
const Phase4RequestSchemas = Phase4ActionNames.map(
  (name) =>
    z.object({ action: z.literal(name), args: Phase4ArgSchemas[name] }).strict(),
);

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
  ...Phase4RequestSchemas,
]);
export type DesktopActionRequest = z.infer<typeof DesktopActionRequestSchema>;

export const DesktopActionResultSchema = z
  .object({
    action: z.union([DesktopActionNameSchema, Phase4ActionNameSchema]),
    dispatched: z.boolean(),
    /** Phase 4 power actions: true when a second confirmation is required. */
    confirmRequired: z.boolean().optional(),
    /** Human-readable warning (e.g. connection will terminate). */
    warning: z.string().max(512).optional(),
    /** Phase 4 read/state payloads (validated by the receiving client). */
    data: z.unknown().optional(),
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
