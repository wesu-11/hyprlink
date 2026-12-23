import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Logger } from "../util/log.ts";
import {
  HyprlandIpc,
  parseHyprlandEvent,
  resolveHyprlandSocketPaths,
} from "./ipc.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-hypr-ipc-"));
  tempDirs.push(dir);
  return dir;
}

interface FakeHyprland {
  requestPath: string;
  eventPath: string;
  commands: string[];
  eventConnections: () => number;
  emit: (line: string) => void;
  closeEvents: () => void;
  stop: () => void;
}

function startFakeHyprland(dir: string): FakeHyprland {
  const requestPath = join(dir, ".socket.sock");
  const eventPath = join(dir, ".socket2.sock");
  const commands: string[] = [];
  let connections = 0;
  const eventSockets = new Set<Bun.Socket<undefined>>();

  const requestServer = Bun.listen({
    unix: requestPath,
    socket: {
      data: (socket, data) => {
        const command = data.toString();
        commands.push(command);
        if (command === "version") socket.write("Hyprland 0.57.2 built from branch v0.57.2");
        else if (command === "j/workspaces") socket.write("[]");
        else if (command === "j/activewindow") socket.write("{}");
        else socket.write("ok");
        socket.end();
      },
    },
  });

  const eventServer = Bun.listen({
    unix: eventPath,
    socket: {
      open: (socket) => {
        connections += 1;
        eventSockets.add(socket);
      },
      close: (socket) => {
        eventSockets.delete(socket);
      },
      data: () => {},
    },
  });

  return {
    requestPath,
    eventPath,
    commands,
    eventConnections: () => connections,
    emit: (line) => {
      for (const socket of eventSockets) socket.write(line);
    },
    closeEvents: () => {
      for (const socket of eventSockets) socket.end();
    },
    stop: () => {
      requestServer.stop(true);
      eventServer.stop(true);
    },
  };
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 2000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() - start > timeoutMs) throw new Error("timed out waiting for condition");
    await Bun.sleep(5);
  }
}

function makeIpc(fake: FakeHyprland): HyprlandIpc {
  return new HyprlandIpc({
    paths: {
      socketDir: join(fake.eventPath, ".."),
      requestSocket: fake.requestPath,
      eventSocket: fake.eventPath,
    },
    logger: new Logger({ level: "error", sink: () => {} }),
    backoff: { initialMs: 5, maxMs: 20, factor: 2, jitterRatio: 0 },
    requestTimeoutMs: 1000,
  });
}

describe("Hyprland socket path resolution", () => {
  test("builds paths from the session environment", () => {
    expect(
      resolveHyprlandSocketPaths({
        XDG_RUNTIME_DIR: "/run/user/1000",
        HYPRLAND_INSTANCE_SIGNATURE: "abc_123_456",
      }),
    ).toEqual({
      socketDir: "/run/user/1000/hypr/abc_123_456",
      requestSocket: "/run/user/1000/hypr/abc_123_456/.socket.sock",
      eventSocket: "/run/user/1000/hypr/abc_123_456/.socket2.sock",
    });
  });

  test("refuses missing values, relative runtime dirs and path traversal", () => {
    expect(resolveHyprlandSocketPaths({})).toBeNull();
    expect(
      resolveHyprlandSocketPaths({ XDG_RUNTIME_DIR: "relative", HYPRLAND_INSTANCE_SIGNATURE: "a" }),
    ).toBeNull();
    expect(
      resolveHyprlandSocketPaths({ XDG_RUNTIME_DIR: "/run/user/1000", HYPRLAND_INSTANCE_SIGNATURE: "" }),
    ).toBeNull();
    expect(
      resolveHyprlandSocketPaths({
        XDG_RUNTIME_DIR: "/run/user/1000",
        HYPRLAND_INSTANCE_SIGNATURE: "../../etc",
      }),
    ).toBeNull();
  });
});

describe("Hyprland event parsing", () => {
  test("splits only the first separator", () => {
    expect(parseHyprlandEvent("workspace>>2")).toEqual({ name: "workspace", data: "2" });
    expect(parseHyprlandEvent("activewindow>>kitty,shell>>extra")).toEqual({
      name: "activewindow",
      data: "kitty,shell>>extra",
    });
  });

  test("rejects malformed lines", () => {
    expect(parseHyprlandEvent("no-separator")).toBeNull();
    expect(parseHyprlandEvent(">>data")).toBeNull();
    expect(parseHyprlandEvent("bad name>>data")).toBeNull();
  });
});

describe("HyprlandIpc", () => {
  test("performs request-socket commands", async () => {
    const fake = startFakeHyprland(tempDir());
    try {
      const ipc = makeIpc(fake);
      expect(await ipc.request("version")).toContain("Hyprland 0.57.2");
      expect(await ipc.request("j/workspaces")).toBe("[]");
      expect(fake.commands).toEqual(["version", "j/workspaces"]);
      ipc.stop();
    } finally {
      fake.stop();
    }
  });

  test("subscribes once and forwards complete event lines", async () => {
    const fake = startFakeHyprland(tempDir());
    try {
      const ipc = makeIpc(fake);
      const events: { name: string; data: string }[] = [];
      ipc.onEvent((event) => events.push(event));
      ipc.start();
      ipc.start(); // idempotent: no duplicate subscription
      await waitFor(() => (ipc.health.state === "connected" ? true : undefined));
      fake.emit("workspace>>2\nactivewindow>>kitty,shell\nnot-an-event\n");
      await waitFor(() => (events.length >= 2 ? true : undefined));
      expect(events).toEqual([
        { name: "workspace", data: "2" },
        { name: "activewindow", data: "kitty,shell" },
      ]);
      expect(fake.eventConnections()).toBe(1);
      ipc.stop();
    } finally {
      fake.stop();
    }
  });

  test("reconnects after the compositor restarts", async () => {
    const fake = startFakeHyprland(tempDir());
    try {
      const ipc = makeIpc(fake);
      const events: string[] = [];
      ipc.onEvent((event) => events.push(event.name));
      ipc.start();
      await waitFor(() => (ipc.health.state === "connected" ? true : undefined));
      fake.closeEvents();
      await waitFor(() => (fake.eventConnections() >= 2 ? true : undefined));
      await waitFor(() => (ipc.health.state === "connected" ? true : undefined));
      fake.emit("workspace>>3\n");
      await waitFor(() => (events.includes("workspace") ? true : undefined));
      expect(fake.eventConnections()).toBe(2);
      ipc.stop();
      await waitFor(() => (ipc.health.state === "disconnected" ? true : undefined));
      // No reconnect after an explicit stop.
      await Bun.sleep(30);
      expect(fake.eventConnections()).toBe(2);
    } finally {
      fake.stop();
    }
  });
});
