import { describe, expect, test } from "bun:test";
import type { DesktopActionRequest, HyprlandHealth } from "@hyprlink/protocol";
import {
  HyprlandActionService,
  buildDispatchSequence,
  detectDispatchMode,
  type ActionIpc,
} from "./actions.ts";
import { RequestError } from "../ipc/errors.ts";
import { Logger } from "../util/log.ts";

function health(state: "connected" | "disconnected" = "connected"): HyprlandHealth {
  return {
    state,
    socketDir: state === "connected" ? "/run/user/1000/hypr/sig" : null,
    compositorVersion: "0.57.2",
    lastError: null,
    lastConnectedAt: state === "connected" ? 1000 : null,
    reconnectAttempt: 0,
  };
}

function fakeIpc(
  state: "connected" | "disconnected" = "connected",
  response = "ok",
  responses: Record<string, string> = {},
): { ipc: ActionIpc; commands: string[] } {
  const commands: string[] = [];
  return {
    commands,
    ipc: {
      health: health(state),
      request: async (command: string) => {
        commands.push(command);
        return responses[command] ?? response;
      },
    },
  };
}

function makeService(
  ipc: ActionIpc,
  options: { mode?: "lua" | "legacy"; enabled?: boolean; windowExists?: boolean } = {},
): HyprlandActionService {
  return new HyprlandActionService({
    ipc,
    logger: new Logger({ level: "error", sink: () => {} }),
    mode: options.mode ?? "lua",
    enabled: () => options.enabled ?? true,
  });
}

const context = {
  actor: { kind: "desktop" as const },
  windowExists: () => true,
};

describe("dispatch mode detection", () => {
  test("auto detects a Lua configuration", () => {
    expect(detectDispatchMode("auto", "/home/user/.config/hypr", (path) => path.endsWith("hyprland.lua"))).toBe(
      "lua",
    );
    expect(detectDispatchMode("auto", "/home/user/.config/hypr", () => false)).toBe("legacy");
  });

  test("an explicit mode always wins", () => {
    expect(detectDispatchMode("legacy", "/whatever", () => true)).toBe("legacy");
    expect(detectDispatchMode("lua", "/whatever", () => false)).toBe("lua");
  });
});

describe("dispatch templates", () => {
  const requests: DesktopActionRequest[] = [
    { action: "workspace.focus", args: { workspaceId: 3 } },
    { action: "window.focus", args: { address: "0xabc" } },
    { action: "window.close", args: { address: "0xabc" } },
    { action: "window.moveToWorkspace", args: { address: "0xabc", workspaceId: 4 } },
    { action: "window.toggleFloating", args: { address: "0xabc" } },
    { action: "window.toggleFullscreen", args: { address: "0xabc" } },
  ];

  test("lua templates are fixed expressions", () => {
    expect(requests.map((request) => buildDispatchSequence("lua", request))).toEqual([
      ["hl.dsp.focus({ workspace = 3 })"],
      ['hl.dsp.focus({ window = "address:0xabc" })'],
      ['hl.dsp.window.close({ window = "address:0xabc" })'],
      [
        'hl.dsp.focus({ window = "address:0xabc" })',
        "hl.dsp.window.move({ workspace = 4 })",
      ],
      ['hl.dsp.window.float({ action = "toggle", window = "address:0xabc" })'],
      ['hl.dsp.window.fullscreen({ mode = "fullscreen", window = "address:0xabc" })'],
    ]);
  });

  test("legacy templates are fixed dispatcher strings", () => {
    expect(requests.map((request) => buildDispatchSequence("legacy", request))).toEqual([
      ["workspace 3"],
      ["focuswindow address:0xabc"],
      ["closewindow address:0xabc"],
      ["movetoworkspace 4,address:0xabc"],
      ["togglefloating address:0xabc"],
      ["fullscreen 0,address:0xabc"],
    ]);
  });

  test("never interpolates unvalidated text", () => {
    const inject = (address: string): DesktopActionRequest =>
      ({ action: "window.close", args: { address } }) as DesktopActionRequest;
    for (const address of [
      '0x1" }) hl.dsp.exit() --',
      "0x1\nhl.dsp.exit()",
      "0x1, workspace 9",
      "$(touch /tmp/pwned)",
      "0xABC",
    ]) {
      expect(() => buildDispatchSequence("lua", inject(address))).toThrow(RequestError);
      expect(() => buildDispatchSequence("legacy", inject(address))).toThrow(RequestError);
    }
    expect(() =>
      buildDispatchSequence("lua", { action: "workspace.focus", args: { workspaceId: 0 } }),
    ).toThrow(RequestError);
    expect(() =>
      buildDispatchSequence("legacy", { action: "workspace.focus", args: { workspaceId: 1001 } }),
    ).toThrow(RequestError);
    expect(() =>
      buildDispatchSequence("legacy", {
        action: "workspace.focus",
        args: { workspaceId: 1.5 },
      } as unknown as DesktopActionRequest),
    ).toThrow(RequestError);
  });
});

describe("HyprlandActionService", () => {
  const closeRequest: DesktopActionRequest = { action: "window.close", args: { address: "0xabc" } };

  test("dispatches a permitted action and returns a structured result", async () => {
    const { ipc, commands } = fakeIpc();
    const service = makeService(ipc);
    const result = await service.execute(closeRequest, context);
    expect(result).toEqual({ action: "window.close", dispatched: true });
    expect(commands).toEqual(["dispatch hl.dsp.window.close({ window = \"address:0xabc\" })"]);
  });

  test("targeted moves verify focus before moving", async () => {
    const move: DesktopActionRequest = {
      action: "window.moveToWorkspace",
      args: { address: "0xabc", workspaceId: 4 },
    };
    const { ipc, commands } = fakeIpc("connected", "ok", {
      "j/activewindow": JSON.stringify({ address: "0xabc" }),
    });
    const service = makeService(ipc);
    expect(await service.execute(move, context)).toEqual({
      action: "window.moveToWorkspace",
      dispatched: true,
    });
    expect(commands).toEqual([
      'dispatch hl.dsp.focus({ window = "address:0xabc" })',
      "j/activewindow",
      "dispatch hl.dsp.window.move({ workspace = 4 })",
    ]);
  });

  test("refuses to move another window when focus did not land", async () => {
    const move: DesktopActionRequest = {
      action: "window.moveToWorkspace",
      args: { address: "0xabc", workspaceId: 4 },
    };
    const { ipc, commands } = fakeIpc("connected", "ok", {
      "j/activewindow": JSON.stringify({ address: "0xdef" }),
    });
    const service = makeService(ipc);
    await expect(service.execute(move, context)).rejects.toMatchObject({
      code: "DISPATCH_FAILED",
    });
    expect(commands).toEqual([
      'dispatch hl.dsp.focus({ window = "address:0xabc" })',
      "j/activewindow",
    ]);
  });

  test("legacy moves dispatch the window selector directly", async () => {
    const { ipc, commands } = fakeIpc();
    const service = makeService(ipc, { mode: "legacy" });
    await service.execute(
      { action: "window.moveToWorkspace", args: { address: "0xabc", workspaceId: 4 } },
      context,
    );
    expect(commands).toEqual(["dispatch movetoworkspace 4,address:0xabc"]);
  });

  test("phones need the desktop.actions grant", async () => {
    const { ipc, commands } = fakeIpc();
    const service = makeService(ipc);
    await expect(
      service.execute(closeRequest, {
        actor: { kind: "phone", deviceId: "dev_0000000000000001", permissions: ["state.read"] },
        windowExists: () => true,
      }),
    ).rejects.toMatchObject({ code: "PERMISSION_DENIED" });
    expect(commands).toEqual([]);

    const granted = await service.execute(closeRequest, {
      actor: {
        kind: "phone",
        deviceId: "dev_0000000000000001",
        permissions: ["state.read", "desktop.actions"],
      },
      windowExists: () => true,
    });
    expect(granted.dispatched).toBe(true);
  });

  test("fails closed when actions are disabled or Hyprland is unavailable", async () => {
    const disabled = makeService(fakeIpc().ipc, { enabled: false });
    await expect(disabled.execute(closeRequest, context)).rejects.toMatchObject({
      code: "ACTIONS_DISABLED",
    });
    const offline = makeService(fakeIpc("disconnected").ipc);
    await expect(offline.execute(closeRequest, context)).rejects.toMatchObject({
      code: "HYPRLAND_UNAVAILABLE",
    });
  });

  test("rejects actions targeting windows that no longer exist", async () => {
    const service = makeService(fakeIpc().ipc);
    await expect(
      service.execute(closeRequest, { ...context, windowExists: () => false }),
    ).rejects.toMatchObject({ code: "WINDOW_NOT_FOUND" });
  });

  test("surfaces a Hyprland rejection with a bounded reason", async () => {
    const service = makeService(fakeIpc("connected", "error: no such window\nsecond line").ipc);
    await expect(service.execute(closeRequest, context)).rejects.toMatchObject({
      code: "DISPATCH_FAILED",
    });
  });

  test("rejects unknown actions and unexpected arguments", async () => {
    const service = makeService(fakeIpc().ipc);
    await expect(
      service.execute({ action: "system.exec", args: { command: "id" } }, context),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      service.execute({ action: "window.close", args: { address: "0xabc", force: true } }, context),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
    await expect(
      service.execute({ action: "window.close", args: { address: "0xabc" }, extra: 1 }, context),
    ).rejects.toMatchObject({ code: "BAD_REQUEST" });
  });
});
