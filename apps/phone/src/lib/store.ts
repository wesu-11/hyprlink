import type { DesktopDelta, DesktopStateSnapshot } from "@hyprlink/protocol";

/**
 * Pure desktop-state reducer for the PWA.
 *
 * The daemon is the source of truth; this only mirrors its revisioned deltas.
 * A revision gap (a missed message, a reconnect) is never guessed at: the
 * caller must resynchronize from a fresh snapshot.
 */

export interface DesktopStore {
  snapshot: DesktopStateSnapshot | null;
}

export interface DeltaResult {
  store: DesktopStore;
  /** True when the client must request a fresh snapshot. */
  resync: boolean;
}

export function applySnapshot(snapshot: DesktopStateSnapshot): DesktopStore {
  return { snapshot };
}

export function applyDelta(store: DesktopStore, delta: DesktopDelta): DeltaResult {
  const current = store.snapshot;
  if (current === null) return { store, resync: true };
  if (delta.revision <= current.revision) return { store, resync: false };
  if (delta.revision !== current.revision + 1) return { store, resync: true };
  if (delta.type === "invalidated") return { store, resync: true };

  const next: DesktopStateSnapshot = { ...current, revision: delta.revision };
  switch (delta.type) {
    case "workspace":
      next.workspaces =
        delta.change === "removed"
          ? current.workspaces.filter((workspace) => workspace.name !== delta.workspace.name)
          : [
              ...current.workspaces.filter(
                (workspace) => workspace.name !== delta.workspace.name,
              ),
              delta.workspace,
            ];
      break;
    case "window":
      next.windows =
        delta.change === "closed"
          ? current.windows.filter((window) => window.address !== delta.window.address)
          : [
              ...current.windows.filter((window) => window.address !== delta.window.address),
              delta.window,
            ];
      break;
    case "monitor":
      next.monitors =
        delta.change === "removed"
          ? current.monitors.filter((monitor) => monitor.name !== delta.monitor.name)
          : [
              ...current.monitors.filter((monitor) => monitor.name !== delta.monitor.name),
              delta.monitor,
            ];
      break;
    case "activeWorkspace":
      next.activeWorkspaceId = delta.workspaceId;
      next.activeWorkspaceName = delta.workspaceName;
      break;
    case "focusedWindow":
      next.focusedWindowAddress = delta.address;
      break;
  }
  return { store: { snapshot: next }, resync: false };
}

/**
 * Windows grouped by workspace address, focus order first. Address (not the
 * numeric id) is the key because special workspaces have no numeric id on
 * Hyprland 0.57 — their clients must still group under their workspace.
 */
export function windowsByWorkspace(
  snapshot: DesktopStateSnapshot,
): Map<string, DesktopStateSnapshot["windows"]> {
  const groups = new Map<string, DesktopStateSnapshot["windows"]>();
  for (const window of snapshot.windows) {
    const list = groups.get(window.workspaceAddress) ?? [];
    list.push(window);
    groups.set(window.workspaceAddress, list);
  }
  for (const list of groups.values()) list.sort((a, b) => a.focusHistoryId - b.focusHistoryId);
  return groups;
}
