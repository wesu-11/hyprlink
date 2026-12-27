import { describe, expect, test } from "bun:test";
import {
  DesktopStateSnapshotSchema,
  type DesktopDelta,
  type DesktopStateSnapshot,
} from "@hyprlink/protocol";
import { applyDelta, applySnapshot, windowsByWorkspace } from "./store.ts";

function snapshot(revision = 1): DesktopStateSnapshot {
  return DesktopStateSnapshotSchema.parse({
    revision,
    health: {
      state: "connected",
      socketDir: "/run/user/1000/hypr/sig",
      compositorVersion: "0.57.2",
      lastError: null,
      lastConnectedAt: 1,
      reconnectAttempt: 0,
    },
    activeWorkspaceId: 1,
    activeWorkspaceName: "1",
    focusedWindowAddress: null,
    workspaces: [
      {
        id: 1,
        address: "1",
        type: "normal",
        name: "1",
        monitor: "eDP-1",
        windows: 1,
        hasFullscreen: false,
        lastWindowAddress: null,
        lastWindowTitle: "",
        isSpecial: false,
        isPersistent: false,
      },
    ],
    windows: [
      {
        address: "0xabc",
        workspaceId: 1,
        workspaceAddress: "1",
        workspaceType: "normal",
        workspaceName: "1",
        monitor: "0",
        class: "kitty",
        initialClass: "kitty",
        title: "shell",
        pid: 1,
        x: 0,
        y: 0,
        width: 100,
        height: 100,
        floating: false,
        fullscreen: 0,
        pinned: false,
        mapped: true,
        hidden: false,
        focusHistoryId: 0,
      },
    ],
    monitors: [],
    updatedAtEpochMs: 1,
  });
}

describe("desktop store", () => {
  test("applies a snapshot", () => {
    const store = applySnapshot(snapshot(4));
    expect(store.snapshot?.revision).toBe(4);
  });

  test("applies contiguous deltas", () => {
    let store = applySnapshot(snapshot(1));
    const workspace = { ...snapshot().workspaces[0]!, id: 2, name: "2" };
    const delta: DesktopDelta = {
      revision: 2,
      type: "workspace",
      change: "created",
      workspace,
    };
    const first = applyDelta(store, delta);
    expect(first.resync).toBe(false);
    store = first.store;
    expect(store.snapshot?.workspaces.map((entry) => entry.name)).toEqual(["1", "2"]);
  });

  test("ignores stale revisions and detects gaps", () => {
    const store = applySnapshot(snapshot(5));
    expect(applyDelta(store, {
      revision: 4,
      type: "focusedWindow",
      address: null,
    })).toEqual({ store, resync: false });
    expect(applyDelta(store, {
      revision: 9,
      type: "focusedWindow",
      address: null,
    })).toEqual({ store, resync: true });
  });

  test("requests a resync when there is no snapshot or state was invalidated", () => {
    expect(
      applyDelta(
        { snapshot: null },
        { revision: 1, type: "focusedWindow", address: null },
      ).resync,
    ).toBe(true);
    expect(
      applyDelta(applySnapshot(snapshot(1)), {
        revision: 2,
        type: "invalidated",
        reason: "bad event",
      }).resync,
    ).toBe(true);
  });

  test("removes closed windows and updates focus", () => {
    let store = applySnapshot(snapshot(1));
    const focused = applyDelta(store, {
      revision: 2,
      type: "focusedWindow",
      address: "0xabc",
    });
    expect(focused.store.snapshot?.focusedWindowAddress).toBe("0xabc");
    store = focused.store;
    const closed = applyDelta(store, {
      revision: 3,
      type: "window",
      change: "closed",
      window: snapshot().windows[0]!,
    });
    expect(closed.store.snapshot?.windows).toEqual([]);
  });

  test("groups windows by workspace in focus order", () => {
    const base = snapshot();
    const grouped = windowsByWorkspace({
      ...base,
      windows: [
        { ...base.windows[0]!, address: "0x2", focusHistoryId: 2 },
        { ...base.windows[0]!, address: "0x1", focusHistoryId: 1 },
      ],
    });
    expect(grouped.get("1")?.map((window) => window.address)).toEqual(["0x1", "0x2"]);
  });

  test("special-workspace windows group by address (no numeric id)", () => {
    const base = snapshot();
    const specialWindow = {
      ...base.windows[0]!,
      address: "0xdef",
      workspaceId: null,
      workspaceAddress: "special:communication",
      workspaceType: "special" as const,
      workspaceName: "special:communication",
    };
    const grouped = windowsByWorkspace({ ...base, windows: [base.windows[0]!, specialWindow] });
    expect(grouped.get("1")?.map((w) => w.address)).toEqual(["0xabc"]);
    expect(grouped.get("special:communication")?.map((w) => w.address)).toEqual(["0xdef"]);
  });
});
