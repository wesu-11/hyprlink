import { describe, expect, test } from "bun:test";
import { AudioAdapter } from "./audio.ts";
import { DisplayAdapter } from "./display.ts";
import { PowerAdapter } from "./power.ts";
import { InputAdapter } from "./input.ts";
import { PresenterAdapter } from "./presenter.ts";
import type { CommandResult, ToolExecutor } from "./tools.ts";

/** Records every argv and answers from a prefix-matched fixture table. */
class FakeExecutor implements ToolExecutor {
  readonly commands: string[][] = [];
  readonly detached: string[][] = [];
  readonly #tools: Set<string>;
  readonly #fixtures: Array<{ prefix: string[]; result: Partial<CommandResult> }>;

  constructor(
    tools: string[],
    fixtures: Array<{ prefix: string[]; result: Partial<CommandResult> }> = [],
  ) {
    this.#tools = new Set(tools);
    this.#fixtures = fixtures;
  }

  available(name: string): boolean {
    return this.#tools.has(name);
  }

  async execute(command: string[]): Promise<CommandResult> {
    this.commands.push([...command]);
    for (const fixture of this.#fixtures) {
      if (fixture.prefix.every((part, i) => command[i] === part)) {
        return {
          ok: fixture.result.ok ?? true,
          exitCode: fixture.result.exitCode ?? 0,
          stdout: fixture.result.stdout ?? "",
          stderr: fixture.result.stderr ?? "",
        };
      }
    }
    return { ok: true, exitCode: 0, stdout: "", stderr: "" };
  }

  spawnDetached(command: string[]): boolean {
    if (!this.#tools.has(command[0]!)) return false;
    this.detached.push([...command]);
    return true;
  }
}

const WPCTL_STATUS = `PipeWire 'pipewire-0' [1.6.12]
Audio
 ├─ Devices:
 │      44. Radeon High Definition Audio Controller [alsa]
 │      45. Ryzen HD Audio Controller           [alsa]
 │
 ├─ Sinks:
 │  *   59. Ryzen HD Audio Controller Speaker   [vol: 0.70]
 │
 ├─ Sources:
 │      58. Ryzen HD Audio Controller Stereo Microphone [vol: 0.71]
 │  *  108. Ryzen HD Audio Controller Digital Microphone [vol: 0.75]
 │
 ├─ Filters:
 │
 └─ Streams:

Video
 ├─ Sources:
 │  *   68. Integrated RGB Camera (V4L2)
`;

describe("AudioAdapter (wpctl)", () => {
  test("parses sinks/sources/defaults from wpctl status", async () => {
    const exec = new FakeExecutor(["wpctl"], [
      { prefix: ["wpctl", "status"], result: { stdout: WPCTL_STATUS } },
    ]);
    const adapter = new AudioAdapter(exec);
    const state = await adapter.getState();
    expect(exec.commands).toEqual([["wpctl", "status"]]);
    expect(state.sinks).toEqual([
      { index: 59, name: "Ryzen HD Audio Controller Speaker", isDefault: true, volume: 70 },
    ]);
    expect(state.defaultSinkIndex).toBe(59);
    expect(state.defaultMicIndex).toBe(108);
    expect(state.sources).toHaveLength(2);
  });

  test("getVolume parses pct and MUTED; setVolume uses fixed argv", async () => {
    const exec = new FakeExecutor(["wpctl"], [
      { prefix: ["wpctl", "get-volume"], result: { stdout: "Volume: 0.42 [MUTED]\n" } },
    ]);
    const adapter = new AudioAdapter(exec);
    expect(await adapter.getVolume(59)).toBe(42);
    expect(await adapter.getMicrophone(108)).toEqual({ muted: true });

    await adapter.setVolume(59, 25);
    expect(exec.commands.at(-1)).toEqual(["wpctl", "set-volume", "59", "0.25"]);
    await expect(adapter.setVolume(59, 101)).rejects.toThrow("0..100");
  });

  test("setDefaultSink and setMicrophoneMuted use fixed argv and surface failures", async () => {
    const ok = new FakeExecutor(["wpctl"]);
    const adapter = new AudioAdapter(ok);
    await adapter.setDefaultSink(59);
    await adapter.setMicrophoneMuted(108, true);
    expect(ok.commands).toEqual([
      ["wpctl", "set-default", "59"],
      ["wpctl", "set-mute", "108", "1"],
    ]);

    const failing = new FakeExecutor(["wpctl"], [
      { prefix: ["wpctl", "set-volume"], result: { ok: false, exitCode: 1, stderr: "nope" } },
    ]);
    await expect(new AudioAdapter(failing).setVolume(59, 10)).rejects.toThrow("failed");
  });
});

describe("DisplayAdapter (brightnessctl/ddcutil/hyprsunset)", () => {
  test("parses built-in brightness percent from backlight info", async () => {
    const exec = new FakeExecutor(["brightnessctl"], [
      {
        prefix: ["brightnessctl", "-c", "backlight", "info"],
        result: {
          stdout:
            "Device 'amdgpu_bl1' of class 'backlight':\n\tCurrent brightness: 160000 (40%)\n\tMax brightness: 400000\n",
        },
      },
    ]);
    const adapter = new DisplayAdapter(exec);
    expect(await adapter.getState()).toMatchObject({ builtinBrightness: 40, builtinMax: 400000 });
    expect(exec.commands[0]).toEqual(["brightnessctl", "-c", "backlight", "info"]);
  });

  test("setBrightness and setMonitorBrightness use fixed argv", async () => {
    const exec = new FakeExecutor(["brightnessctl", "ddcutil"]);
    const adapter = new DisplayAdapter(exec);
    await adapter.setBrightness(55);
    await expect(adapter.setBrightness(101)).rejects.toThrow("0..100");
    await adapter.setMonitorBrightness("DDC-1", 30);
    expect(exec.commands).toEqual([
      ["brightnessctl", "-c", "backlight", "set", "55%"],
      ["ddcutil", "--display", "1", "setvcp", "10", "30"],
    ]);
  });

  test("night light is honest when hyprsunset is missing and spawns detached when present", async () => {
    const missing = new DisplayAdapter(new FakeExecutor(["brightnessctl"]));
    expect(missing.nightLightAvailable()).toBe(false);
    await expect(missing.setNightLight(true)).rejects.toThrow("not installed");

    const exec = new FakeExecutor(["brightnessctl", "hyprsunset"]);
    const present = new DisplayAdapter(exec);
    await present.setNightLight(true);
    expect(exec.detached).toEqual([["hyprsunset"]]);
    await present.setNightLight(false);
    expect(exec.commands.at(-1)).toEqual(["pkill", "-x", "hyprsunset"]);
  });

  test("external monitors: laptop panel reports no DDC support", async () => {
    const exec = new FakeExecutor(["brightnessctl", "ddcutil"], [
      {
        prefix: ["brightnessctl", "-c", "backlight", "info"],
        result: { stdout: "Current brightness: 1 (50%)\nMax brightness: 2\n" },
      },
      {
        prefix: ["ddcutil", "detect"],
        result: {
          stdout:
            "Invalid display\n   I2C bus:  /dev/i2c-3\n   DRM_connector: card1-eDP-1\n   This is a laptop display.  Laptop displays do not support DDC/CI.\n",
        },
      },
    ]);
    const adapter = new DisplayAdapter(exec);
    const state = await adapter.getState();
    expect(state.externalMonitors).toEqual([
      { id: "DDC-1", displayNumber: 1, brightness: null, supportsDdc: false },
    ]);
  });
});

describe("PowerAdapter (fixed enum)", () => {
  test("lock and suspend execute fixed argv", async () => {
    const exec = new FakeExecutor(["loginctl", "systemctl"]);
    const power = new PowerAdapter(exec);
    expect(await power.execute("lock")).toMatchObject({ executed: true, confirmRequired: false });
    expect(await power.execute("suspend")).toMatchObject({ executed: true });
    expect(exec.commands).toEqual([
      ["loginctl", "lock-session"],
      ["systemctl", "suspend"],
    ]);
  });

  test("restart/shutdown require confirm and warn before executing", async () => {
    const exec = new FakeExecutor(["loginctl", "systemctl"]);
    const power = new PowerAdapter(exec);

    const restart = await power.execute("restart");
    expect(restart).toMatchObject({ executed: false, confirmRequired: true });
    expect(restart.warning).toContain("terminate");
    const shutdown = await power.execute("shutdown");
    expect(shutdown).toMatchObject({ executed: false, confirmRequired: true });
    expect(exec.commands).toEqual([]); // nothing ran without confirmation

    expect(await power.execute("restart", true)).toMatchObject({ executed: true });
    expect(await power.execute("shutdown", true)).toMatchObject({ executed: true });
    expect(exec.commands).toEqual([
      ["systemctl", "reboot"],
      ["systemctl", "poweroff"],
    ]);
  });
});

function inputAdapter(exec: FakeExecutor, socket = true): InputAdapter {
  return new InputAdapter(exec, { socketExists: () => socket });
}

describe("InputAdapter (ydotool/wtype)", () => {
  test("binary without ydotoold socket is honestly unavailable", async () => {
    const exec = new FakeExecutor(["ydotool", "wtype"]);
    const adapter = inputAdapter(exec, false);
    // wtype present: keyboard still available, pointer is not.
    expect(adapter.pointerAvailable()).toBe(false);
    expect(adapter.keyboardAvailable()).toBe(true);
    expect(adapter.detectBackends().pointer).toEqual({ name: "none", available: false });
    await expect(adapter.pointerMove(1, 1)).rejects.toThrow("ydotoold not available");
  });

  test("pointer move/click/down/up/drag use ydotool 1.x argv", async () => {
    const exec = new FakeExecutor(["ydotool"]);
    const adapter = inputAdapter(exec);
    await adapter.pointerMove(10, -5);
    await adapter.pointerClick("left");
    await adapter.pointerClick("right");
    await adapter.pointerDown("left");
    await adapter.pointerUp("left");
    await adapter.dragStart("right");
    await adapter.dragMove(3, 4);
    await adapter.dragEnd("right");
    expect(exec.commands).toEqual([
      ["ydotool", "mousemove", "-x", "10", "-y", "-5"],
      ["ydotool", "click", "0xC0"],
      ["ydotool", "click", "0xC1"],
      ["ydotool", "click", "0x40"],
      ["ydotool", "click", "0x80"],
      ["ydotool", "click", "0x41"],
      ["ydotool", "mousemove", "-x", "3", "-y", "4"],
      ["ydotool", "click", "0x81"],
    ]);
  });

  test("scroll uses wheel mousemove with direction signs", async () => {
    const exec = new FakeExecutor(["ydotool"]);
    const adapter = inputAdapter(exec);
    await adapter.scroll("up", 3);
    await adapter.scroll("right", 2);
    expect(exec.commands).toEqual([
      ["ydotool", "mousemove", "-w", "-x", "0", "-y", "-3"],
      ["ydotool", "mousemove", "-w", "-x", "2", "-y", "0"],
    ]);
  });

  test("keyboard: key names map to numeric keycode sequences; injection rejected", async () => {
    const exec = new FakeExecutor(["ydotool"]);
    const adapter = inputAdapter(exec);
    await adapter.keyboardKey("enter");
    await adapter.keyboardKey("A");
    await adapter.keyboardCombo("ctrl+alt+t");
    expect(exec.commands).toEqual([
      ["ydotool", "key", "28:1", "28:0"],
      ["ydotool", "key", "42:1", "30:1", "30:0", "42:0"],
      ["ydotool", "key", "29:1", "56:1", "20:1", "20:0", "56:0", "29:0"],
    ]);
    await expect(adapter.keyboardKey("a; rm -rf /")).rejects.toThrow("invalid key");
    await expect(adapter.keyboardKey("$(id)")).rejects.toThrow("invalid key");
    await expect(adapter.keyboardCombo("a+b")).rejects.toThrow("invalid key combination");
    await expect(adapter.keyboardCombo("ctrl+alt+t;id")).rejects.toThrow("invalid key combination");
  });

  test("keyboardType prefers wtype, falls back to ydotool type, rejects control chars", async () => {
    const withWtype = new FakeExecutor(["ydotool", "wtype"]);
    await inputAdapter(withWtype).keyboardType("hello");
    expect(withWtype.commands).toEqual([["wtype", "--", "hello"]]);

    const ydoOnly = new FakeExecutor(["ydotool"]);
    await inputAdapter(ydoOnly).keyboardType("hello");
    expect(ydoOnly.commands).toEqual([["ydotool", "type", "hello"]]);

    await expect(inputAdapter(ydoOnly).keyboardType("bad\u0007text")).rejects.toThrow(
      "control characters",
    );
    await expect(inputAdapter(ydoOnly).keyboardType("x".repeat(513))).rejects.toThrow("512");
  });

  test("emergency disable releases held buttons and blocks further input", async () => {
    const exec = new FakeExecutor(["ydotool"]);
    const adapter = inputAdapter(exec);
    await adapter.dragStart("left");
    adapter.emergencyDisable();
    await adapter.pointerMove(1, 1).catch(() => {});
    // The release (0x80) was issued at disable time, before the blocked move.
    expect(exec.commands).toEqual([
      ["ydotool", "click", "0x40"],
      ["ydotool", "click", "0x80"],
    ]);
    await expect(adapter.pointerMove(1, 1)).rejects.toThrow("emergency-disabled");
    adapter.reenable();
    await adapter.pointerMove(1, 1);
    expect(exec.commands.at(-1)).toEqual(["ydotool", "mousemove", "-x", "1", "-y", "1"]);
  });
});

describe("PresenterAdapter", () => {
  test("start/pause/reset maintain elapsed time and notify subscribers", () => {
    let now = 1000;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const presenter = new PresenterAdapter();
      const seen: string[] = [];
      const unsubscribe = presenter.subscribe((t) => seen.push(t.state));

      expect(presenter.start()).toMatchObject({ state: "running", elapsedMs: 0 });
      now = 4000;
      expect(presenter.pause()).toMatchObject({ state: "paused", elapsedMs: 3000 });
      now = 9000;
      // Paused: elapsed does not advance.
      expect(presenter.getState().elapsedMs).toBe(3000);
      presenter.start();
      now = 10000;
      expect(presenter.getState()).toMatchObject({ state: "running", elapsedMs: 4000 });
      expect(presenter.reset()).toMatchObject({ state: "stopped", elapsedMs: 0 });
      expect(seen).toEqual(["running", "paused", "running", "stopped"]);

      unsubscribe();
      presenter.start();
      expect(seen).toHaveLength(4);
    } finally {
      Date.now = realNow;
    }
  });
});
