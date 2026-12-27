import { z } from "zod";
import {
  HyprlandMonitorSchema,
  HyprlandWindowSchema,
  HyprlandWorkspaceSchema,
  type HyprlandMonitor,
  type HyprlandWindow,
  type HyprlandWorkspace,
} from "@hyprlink/protocol";

/**
 * Parsing and normalization of raw `hyprctl -j` payloads.
 *
 * Raw shapes are upstream details: they are validated here, projected onto
 * HyprLink's own models and never forwarded to clients. A malformed payload
 * throws {@link HyprlandParseError}; the service treats that as a failed
 * snapshot and retries instead of serving partial state.
 */

export class HyprlandParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HyprlandParseError";
  }
}

/**
 * Hyprland 0.57 workspace references carry `address` + `type`; special
 * workspaces omit `id` entirely (normal ones always have it). Older
 * payloads may carry only `id`/`name`, and older specials used negative
 * ids — all shapes are normalized by {@link workspaceRefOf}.
 */
interface RawWorkspaceRef {
  address?: string | undefined;
  id?: number | undefined;
  type?: string | undefined;
  name: string;
}

const RawWorkspaceSchema = z.object({
  address: z.string().max(256).optional(),
  id: z.number().int().optional(),
  type: z.string().max(32).optional(),
  name: z.string().min(1).max(256),
  monitor: z.string().max(256).optional(),
  windows: z.number().int().nonnegative().optional(),
  hasfullscreen: z.boolean().optional(),
  lastwindow: z.string().max(64).optional(),
  lastwindowtitle: z.string().max(4096).optional(),
  ispersistent: z.boolean().optional(),
});

const RawClientSchema = z.object({
  address: z.string().max(32),
  workspace: z.object({
    address: z.string().max(256).optional(),
    id: z.number().int().optional(),
    type: z.string().max(32).optional(),
    name: z.string().min(1).max(256),
  }),
  monitor: z.number().int().optional(),
  class: z.string().max(2048).optional(),
  initialClass: z.string().max(2048).optional(),
  title: z.string().max(8192).optional(),
  pid: z.number().int().nonnegative().optional(),
  at: z.array(z.number().int()).length(2).optional(),
  size: z.array(z.number().int().nonnegative()).length(2).optional(),
  floating: z.boolean().optional(),
  fullscreen: z.number().int().min(0).max(3).optional(),
  pinned: z.boolean().optional(),
  mapped: z.boolean().optional(),
  hidden: z.boolean().optional(),
  focusHistoryID: z.number().int().nonnegative().optional(),
});

const RawMonitorSchema = z.object({
  id: z.number().int().nonnegative(),
  name: z.string().min(1).max(256),
  description: z.string().max(1024).optional(),
  width: z.number().int().nonnegative(),
  height: z.number().int().nonnegative(),
  refreshRate: z.number().nonnegative(),
  x: z.number().int(),
  y: z.number().int(),
  scale: z.number().positive(),
  focused: z.boolean(),
  activeWorkspace: z.object({
    address: z.string().max(256).optional(),
    id: z.number().int().optional(),
    type: z.string().max(32).optional(),
    name: z.string().max(256),
  }),
  specialWorkspace: z
    .object({
      address: z.string().max(256).optional(),
      id: z.number().int().optional(),
      type: z.string().max(32).optional(),
      name: z.string().max(256),
    })
    .optional(),
  disabled: z.boolean().optional(),
  dpmsStatus: z.boolean().optional(),
});

const RawActiveWorkspaceSchema = z.object({
  address: z.string().max(256).optional(),
  id: z.number().int().optional(),
  type: z.string().max(32).optional(),
  name: z.string().min(1).max(256),
});

const RawActiveWindowSchema = z.object({
  address: z.string().max(32).optional(),
});

const WINDOW_ADDRESS = /^0x[0-9a-f]{1,15}$/;

function parseArray<T>(schema: z.ZodType<T>, raw: unknown, label: string, max: number): T[] {
  if (!Array.isArray(raw)) throw new HyprlandParseError(`${label}: expected an array`);
  if (raw.length > max) throw new HyprlandParseError(`${label}: ${raw.length} entries exceed the ${max} limit`);
  return raw.map((entry, index) => {
    const parsed = schema.safeParse(entry);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new HyprlandParseError(
        `${label}[${index}]: ${issue === undefined ? "invalid entry" : `${issue.path.join(".")}: ${issue.message}`}`,
      );
    }
    return parsed.data;
  });
}

function normalizeAddress(value: string | undefined): string | null {
  if (value === undefined || value === "" || value === "0x0") return null;
  return WINDOW_ADDRESS.test(value) ? value : null;
}

function clip(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

/**
 * Normalizes a raw workspace reference (workspace entry, client workspace,
 * monitor workspace, activeworkspace).
 *
 * Special detection, in order: explicit `type: "special"`, the
 * `special:` name prefix, or a negative legacy id. Normal workspaces
 * MUST carry a numeric id — missing one is a parse error, never guessed.
 * Special workspaces may omit id (Hyprland 0.57) and keep a legacy
 * negative id when present. `address` falls back to the id as string,
 * then to the name (specials are addressed by name).
 */
function workspaceRefOf(ref: RawWorkspaceRef, label: string): {
  id: number | null;
  address: string;
  type: "normal" | "special";
  name: string;
} {
  const isSpecial =
    ref.type === "special" || ref.name.startsWith("special:") || (ref.id !== undefined && ref.id < 0);
  if (!isSpecial && ref.id === undefined) {
    throw new HyprlandParseError(`${label}: normal workspace ${JSON.stringify(ref.name)} has no numeric id`);
  }
  let address = ref.address !== undefined && ref.address !== "" ? ref.address : undefined;
  if (address === undefined) {
    address = ref.id !== undefined ? String(ref.id) : ref.name;
  } else if (isSpecial && ref.name.startsWith("special:") && !address.startsWith("special")) {
    // Stale/derived addresses (e.g. fixtures) must not shadow the real one.
    address = ref.name;
  }
  return {
    id: ref.id ?? null,
    address: clip(address, 256),
    type: isSpecial ? "special" : "normal",
    name: ref.name,
  };
}

export function normalizeWorkspaces(raw: unknown): HyprlandWorkspace[] {
  const entries = parseArray(RawWorkspaceSchema, raw, "workspaces", 128);
  return entries.map((entry) => {
    const lastWindow = normalizeAddress(entry.lastwindow);
    const ref = workspaceRefOf(entry, "workspaces");
    const parsed = HyprlandWorkspaceSchema.safeParse({
      id: ref.id,
      address: ref.address,
      type: ref.type,
      name: entry.name,
      monitor: entry.monitor ?? "",
      windows: entry.windows ?? 0,
      hasFullscreen: entry.hasfullscreen ?? false,
      lastWindowAddress: lastWindow,
      lastWindowTitle: clip(entry.lastwindowtitle ?? "", 1024),
      isSpecial: ref.type === "special",
      isPersistent: entry.ispersistent ?? false,
    });
    if (!parsed.success) {
      throw new HyprlandParseError(`workspace ${JSON.stringify(entry.name)}: ${parsed.error.issues[0]?.message}`);
    }
    return parsed.data;
  });
}

export function normalizeWindows(raw: unknown): HyprlandWindow[] {
  const entries = parseArray(RawClientSchema, raw, "clients", 2048);
  return entries.map((entry) => {
    if (!WINDOW_ADDRESS.test(entry.address)) {
      throw new HyprlandParseError(`client with invalid address ${JSON.stringify(entry.address)}`);
    }
    const [x, y] = entry.at ?? [0, 0];
    const [width, height] = entry.size ?? [0, 0];
    const wsRef = workspaceRefOf(entry.workspace, `client ${entry.address}`);
    const parsed = HyprlandWindowSchema.safeParse({
      address: entry.address,
      workspaceId: wsRef.id,
      workspaceAddress: wsRef.address,
      workspaceType: wsRef.type,
      workspaceName: entry.workspace.name,
      monitor: entry.monitor === undefined ? "" : String(entry.monitor),
      class: clip(entry.class ?? "", 512),
      initialClass: clip(entry.initialClass ?? "", 512),
      title: clip(entry.title ?? "", 2048),
      pid: entry.pid ?? 0,
      x,
      y,
      width,
      height,
      floating: entry.floating ?? false,
      fullscreen: entry.fullscreen ?? 0,
      pinned: entry.pinned ?? false,
      mapped: entry.mapped ?? true,
      hidden: entry.hidden ?? false,
      focusHistoryId: entry.focusHistoryID ?? 0,
    });
    if (!parsed.success) {
      throw new HyprlandParseError(`client ${entry.address}: ${parsed.error.issues[0]?.message}`);
    }
    return parsed.data;
  });
}

export function normalizeMonitors(raw: unknown): HyprlandMonitor[] {
  const entries = parseArray(RawMonitorSchema, raw, "monitors", 32);
  return entries.map((entry) => {
    // Monitor workspace refs may be empty placeholders ("") when no special
    // workspace is shown; only the active one must resolve to a real ref.
    const activeRef =
      entry.activeWorkspace.id === undefined &&
      entry.activeWorkspace.name === "" &&
      (entry.activeWorkspace.address === undefined || entry.activeWorkspace.address === "")
        ? { id: null, address: "", name: "" }
        : workspaceRefOf(entry.activeWorkspace, `monitor ${entry.name} activeWorkspace`);
    const specialName = entry.specialWorkspace?.name ?? "";
    const specialType =
      entry.specialWorkspace?.type === "special" || entry.specialWorkspace?.type === "normal"
        ? entry.specialWorkspace.type
        : specialName === ""
          ? ""
          : "special";
    const parsed = HyprlandMonitorSchema.safeParse({
      id: entry.id,
      name: entry.name,
      description: clip(entry.description ?? "", 512),
      width: entry.width,
      height: entry.height,
      refreshRate: entry.refreshRate,
      x: entry.x,
      y: entry.y,
      scale: entry.scale,
      focused: entry.focused,
      activeWorkspaceId: activeRef.id,
      activeWorkspaceName:
        activeRef.name === "" ? (activeRef.address !== "" ? activeRef.address : String(activeRef.id ?? "")) : activeRef.name,
      specialWorkspaceAddress: entry.specialWorkspace?.address ?? "",
      specialWorkspaceType: specialType,
      specialWorkspaceName: specialName,
      disabled: entry.disabled ?? false,
      dpmsStatus: entry.dpmsStatus ?? true,
    });
    if (!parsed.success) {
      throw new HyprlandParseError(`monitor ${entry.name}: ${parsed.error.issues[0]?.message}`);
    }
    return parsed.data;
  });
}

export function normalizeActiveWorkspace(raw: unknown): {
  id: number | null;
  address: string;
  type: "normal" | "special";
  name: string;
} {
  const parsed = RawActiveWorkspaceSchema.safeParse(raw);
  if (!parsed.success) throw new HyprlandParseError("activeworkspace: invalid payload");
  return workspaceRefOf(parsed.data, "activeworkspace");
}

export function normalizeActiveWindow(raw: unknown): string | null {
  if (typeof raw !== "object" || raw === null) {
    throw new HyprlandParseError("activewindow: expected an object");
  }
  if (Object.keys(raw).length === 0) return null;
  const parsed = RawActiveWindowSchema.safeParse(raw);
  if (!parsed.success) throw new HyprlandParseError("activewindow: invalid payload");
  const address = normalizeAddress(parsed.data.address);
  if (parsed.data.address !== undefined && address === null) {
    throw new HyprlandParseError("activewindow: invalid address");
  }
  return address;
}

export interface NormalizedDesktop {
  workspaces: HyprlandWorkspace[];
  windows: HyprlandWindow[];
  monitors: HyprlandMonitor[];
  activeWorkspace: { id: number | null; address: string; type: "normal" | "special"; name: string } | null;
  focusedWindowAddress: string | null;
}
