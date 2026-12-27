import { describe, expect, test } from "bun:test";
import {
  DesktopActionRequestSchema,
  DesktopActionResultSchema,
  DevicePermissionSchema,
  PhoneCapabilitiesSchema,
  isValidCombo,
  isValidKeyName,
} from "@hyprlink/protocol";

describe("phase 4 desktop action requests", () => {
  test("accepts bounded phase 4 actions", () => {
    expect(
      DesktopActionRequestSchema.safeParse({ action: "audio.setVolume", args: { value: 40 } }).success,
    ).toBe(true);
    expect(
      DesktopActionRequestSchema.safeParse({ action: "input.pointerMove", args: { dx: -500, dy: 500 } })
        .success,
    ).toBe(true);
    expect(
      DesktopActionRequestSchema.safeParse({
        action: "power.action",
        args: { action: "restart", confirm: true },
      }).success,
    ).toBe(true);
    expect(
      DesktopActionRequestSchema.safeParse({
        action: "display.setMonitorBrightness",
        args: { monitorId: "DDC-2", level: 0 },
      }).success,
    ).toBe(true);
  });

  test("rejects out-of-bounds and injection-shaped payloads", () => {
    const bad: unknown[] = [
      { action: "system.exec", args: { command: "id" } },
      { action: "audio.setVolume", args: { value: 101 } },
      { action: "audio.setVolume", args: { value: -1 } },
      { action: "input.pointerMove", args: { dx: 501, dy: 0 } },
      { action: "input.pointerMove", args: { dx: 0 } },
      { action: "input.pointerClick", args: { button: "middle" } },
      { action: "input.scroll", args: { direction: "diagonal", amount: 1 } },
      { action: "input.scroll", args: { direction: "up", amount: 0 } },
      { action: "input.keyboardType", args: { text: "x".repeat(513) } },
      { action: "input.keyboardType", args: { text: "" } },
      { action: "power.action", args: { action: "reboot" } },
      { action: "power.action", args: { action: "restart", confirm: true, extra: 1 } },
      { action: "display.setMonitorBrightness", args: { monitorId: "../../etc", level: 5 } },
      { action: "window.close", args: { address: '0x1" }) hl.dsp.exit() --' } },
    ];
    for (const payload of bad) {
      expect(DesktopActionRequestSchema.safeParse(payload).success).toBe(false);
    }
  });

  test("key names and combos use fixed allowlists", () => {
    expect(isValidKeyName("a")).toBe(true);
    expect(isValidKeyName("F5")).toBe(false); // case-sensitive allowlist
    expect(isValidKeyName("f5")).toBe(true);
    expect(isValidKeyName("enter")).toBe(true);
    expect(isValidKeyName("a;id")).toBe(false);
    expect(isValidKeyName("$(id)")).toBe(false);

    expect(isValidCombo("ctrl+alt+t")).toBe(true);
    expect(isValidCombo("alt+f4")).toBe(true);
    expect(isValidCombo("ctrl+alt+t+x+y")).toBe(false);
    expect(isValidCombo("ctrl++t")).toBe(false);
  });

  test("power and input are separate device permissions", () => {
    expect(DevicePermissionSchema.safeParse("power").success).toBe(true);
    expect(DevicePermissionSchema.safeParse("input").success).toBe(true);
    expect(DevicePermissionSchema.safeParse("root").success).toBe(false);
  });

  test("results may carry confirmation state; capabilities list phase 4 actions", () => {
    expect(
      DesktopActionResultSchema.safeParse({
        action: "power.action",
        dispatched: false,
        confirmRequired: true,
        warning: "Restarting will terminate the connection.",
      }).success,
    ).toBe(true);

    const caps = PhoneCapabilitiesSchema.safeParse({
      apiVersion: 1,
      desktopState: true,
      websocket: true,
      desktopActions: ["workspace.focus", "audio.setVolume", "power.action", "input.pointerMove"],
      permissions: ["state.read", "desktop.actions", "power", "input"],
    });
    expect(caps.success).toBe(true);
  });
});
