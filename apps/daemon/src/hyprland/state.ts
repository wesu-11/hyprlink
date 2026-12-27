import {
  DesktopStateSnapshotSchema,
  HyprlandHealthSchema,
  HyprlandMonitorSchema,
  HyprlandWindowSchema,
  HyprlandWorkspaceSchema,
  type DesktopDelta,
  type DesktopStateSnapshot,
  type HyprlandHealth,
  type HyprlandMonitor,
  type HyprlandWindow,
  type HyprlandWorkspace,
} from "@hyprlink/protocol";

/**
 * The daemon's single authoritative desktop-state projection.
 *
 * Every change bumps `revision`; clients ignore anything older than the
 * revision they hold. Structural changes are diffed into deltas, while a full
 * snapshot is always available for initial sync and recovery, so a phone that
 * connects late never depends on having observed earlier events.
 */

export interface DesktopStateOptions {
  onDelta?: (delta: DesktopDelta) => void;
  now?: () => number;
}

function sameJson(left: unknown, right: unknown): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

/** A delta without its revision, distributed over the union. */
type DeltaPayload = DesktopDelta extends infer D
  ? D extends { revision: number }
    ? Omit<D, "revision">
    : never
  : never;

export class DesktopState {
  readonly #onDelta: ((delta: DesktopDelta) => void) | undefined;
  readonly #now: () => number;

  #revision = 0;
  #health: HyprlandHealth;
  #workspaces = new Map<string, HyprlandWorkspace>();
  #windows = new Map<string, HyprlandWindow>();
  #monitors = new Map<string, HyprlandMonitor>();
  #activeWorkspaceId: number | null = null;
  #activeWorkspaceName: string | null = null;
  #focusedWindowAddress: string | null = null;
  #updatedAtEpochMs = 0;

  constructor(health: HyprlandHealth, options: DesktopStateOptions = {}) {
    this.#health = HyprlandHealthSchema.parse(health);
    this.#onDelta = options.onDelta;
    this.#now = options.now ?? Date.now;
    this.#updatedAtEpochMs = this.#now();
  }

  get revision(): number {
    return this.#revision;
  }

  get health(): HyprlandHealth {
    return { ...this.#health };
  }

  snapshot(): DesktopStateSnapshot {
    return DesktopStateSnapshotSchema.parse({
      revision: this.#revision,
      health: { ...this.#health },
      activeWorkspaceId: this.#activeWorkspaceId,
      activeWorkspaceName: this.#activeWorkspaceName,
      focusedWindowAddress: this.#focusedWindowAddress,
      // Normal workspaces sort by numeric id; specials (id may be null on
      // Hyprland 0.57) sort after them by address/name.
      workspaces: [...this.#workspaces.values()].sort(
        (left, right) =>
          (left.id ?? Number.MAX_SAFE_INTEGER) - (right.id ?? Number.MAX_SAFE_INTEGER) ||
          left.address.localeCompare(right.address) ||
          left.name.localeCompare(right.name),
      ),
      windows: [...this.#windows.values()].sort(
        (left, right) =>
          (left.workspaceId ?? Number.MAX_SAFE_INTEGER) -
            (right.workspaceId ?? Number.MAX_SAFE_INTEGER) ||
          left.workspaceAddress.localeCompare(right.workspaceAddress) ||
          left.address.localeCompare(right.address),
      ),
      monitors: [...this.#monitors.values()].sort((left, right) => left.id - right.id),
      updatedAtEpochMs: this.#updatedAtEpochMs,
    });
  }

  /**
   * Replaces the whole projection from a Hyprland snapshot.
   *
   * Used for initial sync, reconnect and explicit resync: no delta from an
   * older generation can be mixed into the new state.
   */
  applySnapshot(
    input: {
      workspaces: HyprlandWorkspace[];
      windows: HyprlandWindow[];
      monitors: HyprlandMonitor[];
      activeWorkspace: { id: number | null; name: string } | null;
      focusedWindowAddress: string | null;
    },
    health?: HyprlandHealth,
  ): DesktopStateSnapshot {
    if (health !== undefined) this.#health = HyprlandHealthSchema.parse(health);
    this.#workspaces = new Map(
      input.workspaces.map((workspace) => [workspace.name, HyprlandWorkspaceSchema.parse(workspace)]),
    );
    this.#windows = new Map(
      input.windows.map((window) => [window.address, HyprlandWindowSchema.parse(window)]),
    );
    this.#monitors = new Map(
      input.monitors.map((monitor) => [monitor.name, HyprlandMonitorSchema.parse(monitor)]),
    );
    this.#activeWorkspaceId = input.activeWorkspace?.id ?? null;
    this.#activeWorkspaceName = input.activeWorkspace?.name ?? null;
    this.#focusedWindowAddress = input.focusedWindowAddress;
    this.#updatedAtEpochMs = this.#now();
    this.#revision += 1;
    return this.snapshot();
  }

  /** Applies a validated delta (used by tests and by the WS replay buffer). */
  applyDelta(delta: DesktopDelta): void {
    switch (delta.type) {
      case "workspace":
        if (delta.change === "removed") this.#workspaces.delete(delta.workspace.name);
        else this.#workspaces.set(delta.workspace.name, delta.workspace);
        break;
      case "window":
        if (delta.change === "closed") this.#windows.delete(delta.window.address);
        else this.#windows.set(delta.window.address, delta.window);
        break;
      case "monitor":
        if (delta.change === "removed") this.#monitors.delete(delta.monitor.name);
        else this.#monitors.set(delta.monitor.name, delta.monitor);
        break;
      case "activeWorkspace":
        this.#activeWorkspaceId = delta.workspaceId;
        this.#activeWorkspaceName = delta.workspaceName;
        break;
      case "focusedWindow":
        this.#focusedWindowAddress = delta.address;
        break;
      case "invalidated":
        this.#health = { ...this.#health, lastError: delta.reason };
        break;
    }
    this.#updatedAtEpochMs = this.#now();
    this.#revision = Math.max(this.#revision, delta.revision);
  }

  setHealth(health: HyprlandHealth): boolean {
    const parsed = HyprlandHealthSchema.parse(health);
    if (sameJson(parsed, this.#health)) return false;
    this.#health = parsed;
    this.#revision += 1;
    this.#updatedAtEpochMs = this.#now();
    return true;
  }

  setCompositorVersion(version: string | null): void {
    if (this.#health.compositorVersion === version) return;
    this.#health = { ...this.#health, compositorVersion: version };
  }

  replaceWorkspaces(workspaces: HyprlandWorkspace[]): void {
    const next = new Map(
      workspaces.map((workspace) => [workspace.name, HyprlandWorkspaceSchema.parse(workspace)]),
    );
    for (const [name, previous] of this.#workspaces) {
      if (!next.has(name)) this.#emitWorkspace("removed", previous);
    }
    for (const [name, workspace] of next) {
      const previous = this.#workspaces.get(name);
      if (previous === undefined) this.#emitWorkspace("created", workspace);
      else if (!sameJson(previous, workspace)) this.#emitWorkspace("updated", workspace);
    }
    this.#workspaces = next;
  }

  replaceWindows(windows: HyprlandWindow[]): void {
    const next = new Map(
      windows.map((window) => [window.address, HyprlandWindowSchema.parse(window)]),
    );
    for (const [address, previous] of this.#windows) {
      if (!next.has(address)) this.#emitWindow("closed", previous);
    }
    for (const [address, window] of next) {
      const previous = this.#windows.get(address);
      if (previous === undefined) this.#emitWindow("opened", window);
      else if (!sameJson(previous, window)) this.#emitWindow("updated", window);
    }
    this.#windows = next;
  }

  replaceMonitors(monitors: HyprlandMonitor[]): void {
    const next = new Map(
      monitors.map((monitor) => [monitor.name, HyprlandMonitorSchema.parse(monitor)]),
    );
    for (const [name, previous] of this.#monitors) {
      if (!next.has(name)) this.#emitMonitor("removed", previous);
    }
    for (const [name, monitor] of next) {
      const previous = this.#monitors.get(name);
      if (previous === undefined) this.#emitMonitor("added", monitor);
      else if (!sameJson(previous, monitor)) this.#emitMonitor("updated", monitor);
    }
    this.#monitors = next;
  }

  setActiveWorkspace(id: number | null, name: string | null): void {
    if (this.#activeWorkspaceId === id && this.#activeWorkspaceName === name) return;
    this.#activeWorkspaceId = id;
    this.#activeWorkspaceName = name;
    this.#emit({ type: "activeWorkspace", workspaceId: id, workspaceName: name });
  }

  setFocusedWindow(address: string | null): void {
    if (this.#focusedWindowAddress === address) return;
    this.#focusedWindowAddress = address;
    this.#emit({ type: "focusedWindow", address });
  }

  updateWindow(address: string, patch: Partial<HyprlandWindow>): void {
    const current = this.#windows.get(address);
    if (current === undefined) return;
    const next = HyprlandWindowSchema.parse({ ...current, ...patch, address });
    if (sameJson(current, next)) return;
    this.#windows.set(address, next);
    this.#emitWindow("updated", next);
  }

  removeWindow(address: string): void {
    const current = this.#windows.get(address);
    if (current === undefined) return;
    this.#windows.delete(address);
    if (this.#focusedWindowAddress === address) this.setFocusedWindow(null);
    this.#emitWindow("closed", current);
  }

  hasWindow(address: string): boolean {
    return this.#windows.has(address);
  }

  /** The IPC link is gone: clear state rather than presenting it as current. */
  markDisconnected(health: HyprlandHealth): DesktopStateSnapshot {
    this.#health = HyprlandHealthSchema.parse(health);
    this.#workspaces.clear();
    this.#windows.clear();
    this.#monitors.clear();
    this.#activeWorkspaceId = null;
    this.#activeWorkspaceName = null;
    this.#focusedWindowAddress = null;
    this.#updatedAtEpochMs = this.#now();
    this.#revision += 1;
    return this.snapshot();
  }

  /** An event could not be interpreted safely: clients resync from a snapshot. */
  invalidate(reason: string): void {
    const bounded = reason.replace(/[\r\n]+/g, " ").slice(0, 512);
    this.#health = { ...this.#health, lastError: bounded };
    this.#emit({ type: "invalidated", reason: bounded });
  }

  #emitWorkspace(change: "created" | "updated" | "removed", workspace: HyprlandWorkspace): void {
    this.#emit({ type: "workspace", change, workspace });
  }

  #emitWindow(change: "opened" | "updated" | "closed", window: HyprlandWindow): void {
    this.#emit({ type: "window", change, window });
  }

  #emitMonitor(change: "added" | "updated" | "removed", monitor: HyprlandMonitor): void {
    this.#emit({ type: "monitor", change, monitor });
  }

  #emit(delta: DeltaPayload): void {
    this.#revision += 1;
    this.#updatedAtEpochMs = this.#now();
    if (this.#onDelta === undefined) return;
    this.#onDelta({ ...delta, revision: this.#revision } as DesktopDelta);
  }
}
