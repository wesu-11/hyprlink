import { describe, expect, test } from "bun:test";
import type {
  DesktopDelta,
  HyprlandHealth,
  HyprlandMonitor,
  HyprlandWindow,
  HyprlandWorkspace,
} from "@hyprlink/protocol";
import { DesktopState } from "./state.ts";

function health(state: HyprlandHealth["state"] = "connected"): HyprlandHealth {
  return {
    state,
    socketDir: "/run/user/1000/hypr/sig",
    compositorVersion: "0.57.2",
    lastError: null,
    lastConnectedAt: 1000,
    reconnectAttempt: 0,
  };
}

function workspace(overrides: Partial<HyprlandWorkspace> = {}): HyprlandWorkspace {
  return {
    id: 1,
    address: "1",
    type: "normal",
    name: "1",
    monitor: "eDP-1",
    windows: 1,
    hasFullscreen: false,
    lastWindowAddress: "0xabc",
    lastWindowTitle: "terminal",
    isSpecial: false,
    isPersistent: false,
    ...overrides,
  };
}

function window(overrides: Partial<HyprlandWindow> = {}): HyprlandWindow {
  return {
    address: "0xabc",
    workspaceId: 1,
    workspaceAddress: "1",
    workspaceType: "normal",
    workspaceName: "1",
    monitor: "0",
    class: "kitty",
    initialClass: "kitty",
    title: "shell",
    pid: 42,
    x: 0,
    y: 0,
    width: 800,
    height: 600,
    floating: false,
    fullscreen: 0,
    pinned: false,
    mapped: true,
    hidden: false,
    focusHistoryId: 0,
    ...overrides,
  };
}

function monitor(overrides: Partial<HyprlandMonitor> = {}): HyprlandMonitor {
  return {
    id: 0,
    name: "eDP-1",
    description: "built-in",
    width: 1920,
    height: 1200,
    refreshRate: 60,
    x: 0,
    y: 0,
    scale: 1,
    focused: true,
    activeWorkspaceId: 1,
    activeWorkspaceName: "1",
    specialWorkspaceAddress: "",
    specialWorkspaceType: "",
    specialWorkspaceName: "",
    disabled: false,
    dpmsStatus: true,
    ...overrides,
  };
}

function makeState(): { state: DesktopState; deltas: DesktopDelta[] } {
  const deltas: DesktopDelta[] = [];
  const state = new DesktopState(health("disconnected"), {
    onDelta: (delta) => deltas.push(delta),
    now: () => 5000,
  });
  return { state, deltas };
}

describe("DesktopState", () => {
  test("applies a full snapshot atomically", () => {
    const { state } = makeState();
    const snapshot = state.applySnapshot(
      {
        workspaces: [workspace()],
        windows: [window()],
        monitors: [monitor()],
        activeWorkspace: { id: 1, name: "1" },
        focusedWindowAddress: "0xabc",
      },
      health(),
    );
    expect(snapshot.revision).toBe(1);
    expect(snapshot.workspaces).toHaveLength(1);
    expect(snapshot.windows).toHaveLength(1);
    expect(snapshot.monitors).toHaveLength(1);
    expect(snapshot.activeWorkspaceId).toBe(1);
    expect(snapshot.focusedWindowAddress).toBe("0xabc");
    expect(snapshot.health.state).toBe("connected");
  });

  test("diffs workspace replacements into typed deltas", () => {
    const { state, deltas } = makeState();
    state.applySnapshot(
      {
        workspaces: [workspace(), workspace({ id: 2, name: "2" })],
        windows: [],
        monitors: [],
        activeWorkspace: { id: 1, name: "1" },
        focusedWindowAddress: null,
      },
      health(),
    );
    deltas.length = 0;

    state.replaceWorkspaces([workspace({ windows: 3 }), workspace({ id: 3, name: "3" })]);
    expect(deltas.map((delta) => (delta.type === "workspace" ? delta.change : ""))).toEqual([
      "removed",
      "updated",
      "created",
    ]);
    expect(deltas.map((delta) => delta.revision)).toEqual([2, 3, 4]);
  });

  test("diffs windows and clears the focused address when it closes", () => {
    const { state, deltas } = makeState();
    state.applySnapshot(
      {
        workspaces: [workspace()],
        windows: [window(), window({ address: "0xdef", focusHistoryId: 1 })],
        monitors: [],
        activeWorkspace: { id: 1, name: "1" },
        focusedWindowAddress: "0xdef",
      },
      health(),
    );
    deltas.length = 0;

    state.removeWindow("0xdef");
    expect(deltas.filter((delta) => delta.type === "window")).toHaveLength(1);
    expect(deltas.filter((delta) => delta.type === "focusedWindow")).toMatchObject([
      { type: "focusedWindow", address: null },
    ]);
    expect(state.snapshot().focusedWindowAddress).toBeNull();
    expect(state.hasWindow("0xdef")).toBe(false);
  });

  test("emits active-workspace and focus deltas only when they change", () => {
    const { state, deltas } = makeState();
    state.applySnapshot(
      {
        workspaces: [workspace(), workspace({ id: 2, name: "2" })],
        windows: [window()],
        monitors: [],
        activeWorkspace: { id: 1, name: "1" },
        focusedWindowAddress: null,
      },
      health(),
    );
    deltas.length = 0;
    state.setActiveWorkspace(2, "2");
    state.setActiveWorkspace(2, "2");
    state.setFocusedWindow("0xabc");
    state.setFocusedWindow("0xabc");
    expect(deltas).toHaveLength(2);
    expect(deltas[0]).toMatchObject({ type: "activeWorkspace", workspaceId: 2, workspaceName: "2" });
    expect(deltas[1]).toMatchObject({ type: "focusedWindow", address: "0xabc" });
  });

  test("markDisconnected clears everything and never presents stale state", () => {
    const { state } = makeState();
    state.applySnapshot(
      {
        workspaces: [workspace()],
        windows: [window()],
        monitors: [monitor()],
        activeWorkspace: { id: 1, name: "1" },
        focusedWindowAddress: "0xabc",
      },
      health(),
    );
    const revision = state.revision;
    const snapshot = state.markDisconnected(health("disconnected"));
    expect(snapshot.revision).toBeGreaterThan(revision);
    expect(snapshot.workspaces).toEqual([]);
    expect(snapshot.windows).toEqual([]);
    expect(snapshot.monitors).toEqual([]);
    expect(snapshot.activeWorkspaceId).toBeNull();
    expect(snapshot.focusedWindowAddress).toBeNull();
    expect(snapshot.health.state).toBe("disconnected");
  });

  test("invalidate records a bounded reason and emits a delta", () => {
    const { state, deltas } = makeState();
    state.invalidate("bad event\nwith newline");
    expect(deltas.at(-1)).toMatchObject({
      type: "invalidated",
      reason: "bad event with newline",
    });
    expect(state.health.lastError).toBe("bad event with newline");
  });

  test("setHealth only bumps the revision on change", () => {
    const { state } = makeState();
    expect(state.setHealth(health())).toBe(true);
    const revision = state.revision;
    expect(state.setHealth(health())).toBe(false);
    expect(state.revision).toBe(revision);
  });

  test("applies a delta monotonically for replay", () => {
    const { state } = makeState();
    state.applyDelta({
      revision: 10,
      type: "activeWorkspace",
      workspaceId: 3,
      workspaceName: "3",
    });
    expect(state.revision).toBe(10);
    expect(state.snapshot().activeWorkspaceId).toBe(3);
    state.applyDelta({
      revision: 4,
      type: "focusedWindow",
      address: null,
    });
    expect(state.revision).toBe(10);
  });
});
