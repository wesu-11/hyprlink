import { describe, expect, test } from "bun:test";
import {
  HyprlandParseError,
  normalizeActiveWindow,
  normalizeActiveWorkspace,
  normalizeMonitors,
  normalizeWindows,
  normalizeWorkspaces,
} from "./raw.ts";

const WORKSPACE = {
  address: "1",
  id: 1,
  type: "normal",
  name: "1",
  monitor: "eDP-1",
  monitorID: 0,
  windows: 2,
  hasfullscreen: false,
  lastwindow: "0x5575db6e1ee0",
  lastwindowtitle: "Build Quickshell Remote — Mozilla Firefox",
  ispersistent: false,
  tiledLayout: "dwindle",
};

const CLIENT = {
  address: "0x5575db6e1ee0",
  mapped: true,
  hidden: false,
  at: [10, 20],
  size: [800, 600],
  workspace: { address: "1", id: 1, type: "normal", name: "1" },
  floating: false,
  pseudo: false,
  monitor: 0,
  class: "firefox",
  title: "Build Quickshell Remote",
  initialClass: "firefox",
  initialTitle: "Firefox",
  pid: 1234,
  xwayland: false,
  pinned: false,
  fullscreen: 0,
  fullscreenClient: 0,
  grouped: [],
  tags: [],
  swallowing: "0x0",
  focusHistoryID: 0,
  inhibitingIdle: false,
};

const MONITOR = {
  id: 0,
  name: "eDP-1",
  description: "Samsung Display Corp. 0x4208",
  make: "Samsung Display Corp.",
  model: "0x4208",
  serial: "",
  width: 1920,
  height: 1200,
  physicalWidth: 300,
  physicalHeight: 190,
  refreshRate: 60.003,
  x: 0,
  y: 0,
  activeWorkspace: { address: "1", id: 1, type: "normal", name: "1" },
  specialWorkspace: { address: "", type: "", name: "" },
  reserved: [60, 10, 10, 10],
  scale: 1,
  transform: 0,
  focused: true,
  dpmsStatus: true,
  vrr: false,
  solitary: "0",
  disabled: false,
  currentFormat: "XRGB8888",
  mirrorOf: "none",
};

describe("raw Hyprland normalization", () => {
  // Exact Hyprland 0.57.2 shape for a special workspace: address/type/name,
  // and NO numeric id. Normal workspaces carry id + type "normal".
  const SPECIAL_WORKSPACE = {
    address: "special:communication",
    type: "special",
    name: "special:communication",
    monitor: "eDP-1",
    monitorID: 0,
    windows: 1,
    hasfullscreen: false,
    lastwindow: "0x55c6091693c0",
    lastwindowtitle: "(305) Discord | @crod",
    ispersistent: false,
    tiledLayout: "dwindle",
  };

  const SPECIAL_CLIENT = {
    address: "0x55c6091693c0",
    mapped: true,
    hidden: false,
    at: [71, 21],
    size: [1828, 1158],
    workspace: { address: "special:communication", type: "special", name: "special:communication" },
    floating: false,
    monitor: 0,
    class: "vesktop",
    title: "(305) Discord | @crod",
    initialClass: "vesktop",
    pid: 8566,
    pinned: false,
    fullscreen: 0,
    focusHistoryID: 2,
  };

  test("projects workspaces onto the HyprLink model", () => {
    const [workspace] = normalizeWorkspaces([WORKSPACE]);
    expect(workspace).toEqual({
      id: 1,
      address: "1",
      type: "normal",
      name: "1",
      monitor: "eDP-1",
      windows: 2,
      hasFullscreen: false,
      lastWindowAddress: "0x5575db6e1ee0",
      lastWindowTitle: "Build Quickshell Remote — Mozilla Firefox",
      isSpecial: false,
      isPersistent: false,
    });
  });

  test("special workspaces without numeric id project with address/type preserved (Hyprland 0.57.2)", () => {
    const [special] = normalizeWorkspaces([SPECIAL_WORKSPACE]);
    expect(special).toEqual({
      id: null,
      address: "special:communication",
      type: "special",
      name: "special:communication",
      monitor: "eDP-1",
      windows: 1,
      hasFullscreen: false,
      lastWindowAddress: "0x55c6091693c0",
      lastWindowTitle: "(305) Discord | @crod",
      isSpecial: true,
      isPersistent: false,
    });

    // A mixed list must not invalidate the whole snapshot.
    const all = normalizeWorkspaces([WORKSPACE, SPECIAL_WORKSPACE]);
    expect(all.map((w) => w.name)).toEqual(["1", "special:communication"]);
  });

  test("clients on special workspaces stay visible with null workspaceId", () => {
    const windows = normalizeWindows([CLIENT, SPECIAL_CLIENT]);
    expect(windows).toHaveLength(2);
    expect(windows[1]).toMatchObject({
      address: "0x55c6091693c0",
      workspaceId: null,
      workspaceAddress: "special:communication",
      workspaceType: "special",
      workspaceName: "special:communication",
      class: "vesktop",
    });
    expect(windows[0]).toMatchObject({
      workspaceId: 1,
      workspaceAddress: "1",
      workspaceType: "normal",
    });
  });

  test("normal workspaces/clients still require a numeric id", () => {
    const noIdWorkspace = { ...WORKSPACE };
    delete (noIdWorkspace as Record<string, unknown>)["id"];
    expect(() => normalizeWorkspaces([noIdWorkspace])).toThrow(HyprlandParseError);

    const noIdClient = {
      ...CLIENT,
      workspace: { address: "1", type: "normal", name: "1" },
    };
    expect(() => normalizeWindows([noIdClient])).toThrow(HyprlandParseError);
  });

  test("legacy negative-id specials keep their id and project as special", () => {
    const [legacy] = normalizeWorkspaces([{ ...WORKSPACE, id: -99, name: "special:magic" }]);
    expect(legacy).toMatchObject({
      id: -99,
      address: "special:magic",
      type: "special",
      isSpecial: true,
    });
  });

  test("treats an empty last window as none", () => {
    const [workspace] = normalizeWorkspaces([{ ...WORKSPACE, lastwindow: "", lastwindowtitle: "" }]);
    expect(workspace?.lastWindowAddress).toBeNull();
    expect(workspace?.lastWindowTitle).toBe("");
  });

  test("marks special workspaces by name or negative id", () => {
    expect(
      normalizeWorkspaces([{ ...WORKSPACE, id: -99, name: "special:magic" }])[0]?.isSpecial,
    ).toBe(true);
    expect(normalizeWorkspaces([{ ...WORKSPACE, id: -98, name: "scratch" }])[0]?.isSpecial).toBe(
      true,
    );
  });

  test("projects clients with geometry and focus order", () => {
    const [window] = normalizeWindows([CLIENT]);
    expect(window).toMatchObject({
      address: "0x5575db6e1ee0",
      workspaceId: 1,
      workspaceAddress: "1",
      workspaceType: "normal",
      workspaceName: "1",
      class: "firefox",
      title: "Build Quickshell Remote",
      pid: 1234,
      x: 10,
      y: 20,
      width: 800,
      height: 600,
      floating: false,
      fullscreen: 0,
      focusHistoryId: 0,
    });
  });

  test("rejects malformed payloads instead of guessing", () => {
    expect(() => normalizeWorkspaces({})).toThrow(HyprlandParseError);
    expect(() => normalizeWorkspaces([{ ...WORKSPACE, id: "1" }])).toThrow(HyprlandParseError);
    expect(() => normalizeWindows([{ ...CLIENT, address: "not-an-address" }])).toThrow(
      HyprlandParseError,
    );
    expect(() => normalizeMonitors([{ ...MONITOR, width: -1 }])).toThrow(HyprlandParseError);
    expect(() => normalizeActiveWorkspace(null)).toThrow(HyprlandParseError);
    expect(() => normalizeActiveWindow(null)).toThrow(HyprlandParseError);
    expect(() => normalizeActiveWindow({ address: "0xzz" })).toThrow(HyprlandParseError);
  });

  test("bounds lists to the public limits", () => {
    const many = Array.from({ length: 129 }, (_, index) => ({
      ...WORKSPACE,
      id: index + 1,
      name: String(index + 1),
    }));
    expect(() => normalizeWorkspaces(many)).toThrow(/exceed/);
  });

  test("projects monitors including special workspaces", () => {
    const [monitor] = normalizeMonitors([
      {
        ...MONITOR,
        specialWorkspace: { address: "-99", id: -99, name: "special:magic" },
        disabled: false,
      },
    ]);
    expect(monitor).toMatchObject({
      id: 0,
      name: "eDP-1",
      width: 1920,
      height: 1200,
      focused: true,
      activeWorkspaceId: 1,
      activeWorkspaceName: "1",
      specialWorkspaceAddress: "-99",
      specialWorkspaceType: "special",
      specialWorkspaceName: "special:magic",
      dpmsStatus: true,
    });

    // Hyprland 0.57 shown-special shape: address/type/name, no id.
    const [shownSpecial] = normalizeMonitors([
      {
        ...MONITOR,
        specialWorkspace: {
          address: "special:communication",
          type: "special",
          name: "special:communication",
        },
      },
    ]);
    expect(shownSpecial).toMatchObject({
      specialWorkspaceAddress: "special:communication",
      specialWorkspaceType: "special",
      specialWorkspaceName: "special:communication",
    });
  });

  test("normalizes active workspace and window", () => {
    expect(normalizeActiveWorkspace(WORKSPACE)).toEqual({
      id: 1,
      address: "1",
      type: "normal",
      name: "1",
    });
    expect(normalizeActiveWindow({})).toBeNull();
    expect(normalizeActiveWindow(CLIENT)).toBe("0x5575db6e1ee0");
  });
});
