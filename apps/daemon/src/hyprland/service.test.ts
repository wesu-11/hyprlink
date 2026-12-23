import { describe, expect, test } from "bun:test";
import type {
  DesktopDelta,
  DesktopStateSnapshot,
  HyprlandHealth,
} from "@hyprlink/protocol";
import type {
  HyprlandConnectionListener,
  HyprlandEvent,
  HyprlandEventListener,
} from "./ipc.ts";
import { HyprlandService, type HyprlandIpcLink } from "./service.ts";
import { Logger } from "../util/log.ts";

function connectedHealth(): HyprlandHealth {
  return {
    state: "connected",
    socketDir: "/run/user/1000/hypr/sig",
    compositorVersion: "0.57.2",
    lastError: null,
    lastConnectedAt: 1,
    reconnectAttempt: 0,
  };
}

function disconnectedHealth(): HyprlandHealth {
  return {
    state: "disconnected",
    socketDir: "/run/user/1000/hypr/sig",
    compositorVersion: null,
    lastError: "socket closed",
    lastConnectedAt: null,
    reconnectAttempt: 1,
  };
}

const WORKSPACES = [
  {
    id: 1,
    name: "1",
    monitor: "eDP-1",
    windows: 1,
    hasfullscreen: false,
    lastwindow: "0xabc",
    lastwindowtitle: "shell",
    ispersistent: false,
  },
  {
    id: 2,
    name: "2",
    monitor: "eDP-1",
    windows: 0,
    hasfullscreen: false,
    lastwindow: "",
    lastwindowtitle: "",
    ispersistent: false,
  },
];

const CLIENTS = [
  {
    address: "0xabc",
    workspace: { id: 1, name: "1" },
    monitor: 0,
    class: "kitty",
    initialClass: "kitty",
    title: "shell",
    pid: 10,
    at: [0, 0],
    size: [800, 600],
    floating: false,
    fullscreen: 0,
    pinned: false,
    mapped: true,
    hidden: false,
    focusHistoryID: 0,
  },
];

const MONITORS = [
  {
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
    activeWorkspace: { id: 1, name: "1" },
    specialWorkspace: { address: "", type: "", name: "" },
    disabled: false,
    dpmsStatus: true,
  },
];

const ACTIVE_WORKSPACE = { id: 1, name: "1", monitor: "eDP-1" };
const ACTIVE_WINDOW = { address: "0xabc", workspace: { id: 1, name: "1" } };

class FakeIpc implements HyprlandIpcLink {
  health: HyprlandHealth = connectedHealth();
  commands: string[] = [];
  started = 0;
  responses = new Map<string, string | (() => string)>();
  #deferred = new Map<string, Promise<string>>();
  #events = new Set<HyprlandEventListener>();
  #connections = new Set<HyprlandConnectionListener>();

  constructor() {
    this.responses.set("j/workspaces", JSON.stringify(WORKSPACES));
    this.responses.set("j/clients", JSON.stringify(CLIENTS));
    this.responses.set("j/monitors", JSON.stringify(MONITORS));
    this.responses.set("j/activeworkspace", JSON.stringify(ACTIVE_WORKSPACE));
    this.responses.set("j/activewindow", JSON.stringify(ACTIVE_WINDOW));
    this.responses.set("version", "Hyprland 0.57.2 built from branch v0.57.2");
  }

  onEvent(listener: HyprlandEventListener): () => void {
    this.#events.add(listener);
    return () => this.#events.delete(listener);
  }

  onConnectionChange(listener: HyprlandConnectionListener): () => void {
    this.#connections.add(listener);
    return () => this.#connections.delete(listener);
  }

  start(): void {
    this.started += 1;
    for (const listener of this.#connections) listener(this.health);
  }

  stop(): void {
    this.health = disconnectedHealth();
    for (const listener of this.#connections) listener(this.health);
  }

  request(command: string): Promise<string> {
    this.commands.push(command);
    const deferred = this.#deferred.get(command);
    if (deferred !== undefined) {
      this.#deferred.delete(command);
      return deferred;
    }
    const response = this.responses.get(command);
    if (response === undefined) return Promise.reject(new Error(`no response for ${command}`));
    return Promise.resolve(typeof response === "function" ? response() : response);
  }

  /** Makes the next request for `command` hang until the returned fn is called. */
  deferNext(command: string): (value: string) => void {
    let resolve!: (value: string) => void;
    const promise = new Promise<string>((done) => {
      resolve = done;
    });
    this.#deferred.set(command, promise);
    return resolve;
  }

  emit(event: HyprlandEvent): void {
    for (const listener of this.#events) listener(event);
  }

  setHealth(health: HyprlandHealth): void {
    this.health = health;
    for (const listener of this.#connections) listener(health);
  }

  count(command: string): number {
    return this.commands.filter((entry) => entry === command).length;
  }
}

function makeService(ipc: FakeIpc) {
  const snapshots: DesktopStateSnapshot[] = [];
  const deltas: DesktopDelta[] = [];
  const service = new HyprlandService({
    env: {},
    logger: new Logger({ level: "error", sink: () => {} }),
    hyprlandConfigDir: "/tmp/hypr",
    dispatchMode: "auto",
    actionsEnabled: () => false,
    onSnapshot: (snapshot) => snapshots.push(snapshot),
    onDelta: (delta) => deltas.push(delta),
    ipc,
    refreshDelayMs: 5,
  });
  return { service, snapshots, deltas };
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 2000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await Bun.sleep(5);
  }
}

describe("HyprlandService", () => {
  test("takes one initial snapshot and does not duplicate subscriptions", async () => {
    const ipc = new FakeIpc();
    const { service, snapshots } = makeService(ipc);
    service.start();
    service.start();
    await waitFor(() => (snapshots.at(-1)?.windows.length === 1 ? true : undefined));
    expect(ipc.started).toBe(1);
    expect(ipc.count("j/workspaces")).toBe(1);
    const snapshot = snapshots.at(-1)!;
    expect(snapshot.health.state).toBe("connected");
    expect(snapshot.health.compositorVersion).toBe("0.57.2");
    expect(snapshot.activeWorkspaceId).toBe(1);
    expect(snapshot.focusedWindowAddress).toBe("0xabc");
    expect(snapshot.monitors).toHaveLength(1);
    service.stop();
  });

  test("refreshes only the affected part on structural events", async () => {
    const ipc = new FakeIpc();
    const { service, snapshots, deltas } = makeService(ipc);
    service.start();
    await waitFor(() => (snapshots.at(-1)?.windows.length === 1 ? true : undefined));
    const before = ipc.count("j/workspaces");

    ipc.responses.set(
      "j/workspaces",
      JSON.stringify([...WORKSPACES, { id: 3, name: "3", monitor: "eDP-1", windows: 0 }]),
    );
    ipc.emit({ name: "createworkspace", data: "3" });
    await waitFor(() =>
      deltas.some((delta) => delta.type === "workspace" && delta.change === "created")
        ? true
        : undefined,
    );
    expect(ipc.count("j/workspaces")).toBe(before + 1);
    expect(deltas.at(-1)).toMatchObject({ type: "workspace", change: "created" });
    service.stop();
  });

  test("applies local window events without a round trip", async () => {
    const ipc = new FakeIpc();
    const { service, snapshots, deltas } = makeService(ipc);
    service.start();
    await waitFor(() => (snapshots.at(-1)?.windows.length === 1 ? true : undefined));
    const requests = ipc.commands.length;

    ipc.emit({ name: "changefloatingmode", data: "abc,1" });
    expect(deltas.at(-1)).toMatchObject({
      type: "window",
      change: "updated",
      window: { address: "0xabc", floating: true },
    });
    ipc.emit({ name: "closewindow", data: "abc" });
    expect(deltas.at(-1)).toMatchObject({ type: "window", change: "closed" });
    expect(ipc.commands.length).toBe(requests);
    expect(snapshots.at(-1)?.windows).toHaveLength(1); // snapshots only change on refresh
    service.stop();
  });

  test("normalizes the bare-hex addresses the real event socket sends", async () => {
    const ipc = new FakeIpc();
    const { service, snapshots, deltas } = makeService(ipc);
    service.start();
    await waitFor(() => (snapshots.at(-1)?.windows.length === 1 ? true : undefined));

    ipc.emit({ name: "activewindowv2", data: "def" });
    expect(deltas.at(-1)).toMatchObject({ type: "focusedWindow", address: "0xdef" });

    ipc.emit({ name: "changefloatingmode", data: "abc,1" });
    expect(deltas.at(-1)).toMatchObject({
      type: "window",
      change: "updated",
      window: { address: "0xabc", floating: true },
    });

    ipc.emit({ name: "pin", data: "abc,1" });
    expect(deltas.at(-1)).toMatchObject({
      type: "window",
      window: { address: "0xabc", pinned: true },
    });

    ipc.emit({ name: "closewindow", data: "abc" });
    expect(deltas.at(-1)).toMatchObject({
      type: "window",
      change: "closed",
      window: { address: "0xabc" },
    });
    service.stop();
  });

  test("ignores unknown events but invalidates malformed known events", async () => {
    const ipc = new FakeIpc();
    const { service, deltas } = makeService(ipc);
    service.start();
    await Bun.sleep(30);

    ipc.emit({ name: "submap", data: "resize" });
    expect(deltas.some((delta) => delta.type === "invalidated")).toBe(false);

    ipc.emit({ name: "closewindow", data: "not-an-address" });
    const invalidated = deltas.find((delta) => delta.type === "invalidated");
    expect(invalidated).toMatchObject({ type: "invalidated" });
    // A resync follows.
    await waitFor(() => (ipc.count("j/clients") >= 2 ? true : undefined));
    service.stop();
  });

  test("clears state on disconnect and never publishes a stale snapshot after reconnect", async () => {
    const ipc = new FakeIpc();
    const { service, snapshots } = makeService(ipc);
    service.start();
    await waitFor(() => (snapshots.at(-1)?.windows.length === 1 ? true : undefined));

    // A clients refresh is in flight when the compositor restarts.
    const resolveClients = ipc.deferNext("j/clients");
    ipc.emit({ name: "openwindow", data: "0xabc,1,kitty,shell" });
    await waitFor(() => (ipc.count("j/clients") >= 2 ? true : undefined));

    ipc.setHealth(disconnectedHealth());
    const cleared = snapshots.at(-1)!;
    expect(cleared.health.state).toBe("disconnected");
    expect(cleared.windows).toEqual([]);
    expect(cleared.workspaces).toEqual([]);

    // The late response from the old generation must not repopulate state.
    resolveClients(JSON.stringify(CLIENTS));
    await Bun.sleep(20);
    expect(snapshots.at(-1)!.windows).toEqual([]);

    ipc.health = connectedHealth();
    ipc.responses.set("j/clients", JSON.stringify([]));
    ipc.setHealth(connectedHealth());
    await waitFor(() => (snapshots.at(-1)?.health.state === "connected" ? true : undefined));
    expect(snapshots.at(-1)!.windows).toEqual([]); // the new snapshot, not the old state
    service.stop();
  });
});
