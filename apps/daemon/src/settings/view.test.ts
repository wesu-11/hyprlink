import { describe, expect, test } from "bun:test";
import { DaemonConfigSchema } from "../config/schema.ts";
import { localSendStatus } from "../testing/localsend-fixtures.ts";
import { applySettingsUpdate, setDefaultPeerInConfig, settingsView } from "./view.ts";

describe("settings projection", () => {
  test("the receive directory falls back to the engine's actual folder", () => {
    const config = DaemonConfigSchema.parse({});
    expect(settingsView(config, localSendStatus({ receiveDir: "/engine/dir" })).localsend.receiveDir)
      .toBe("/engine/dir");
    // Unknown while disconnected: reported as empty, never invented.
    expect(settingsView(config, null).localsend.receiveDir).toBe("");
    const configured = DaemonConfigSchema.parse({
      localsend: { receive_directory: "/configured" },
    });
    expect(
      settingsView(configured, localSendStatus({ receiveDir: "/engine/dir" })).localsend.receiveDir,
    ).toBe("/configured");
  });

  test("updates merge nested values and keep everything else", () => {
    const config = DaemonConfigSchema.parse({
      share: { screenshot_directory: "/shots", quick_share: { local_shortcuts_enabled: false } },
    });
    const next = applySettingsUpdate(config, {
      share: { localShortcutsEnabled: true },
      localsend: { autoAcceptPaired: true },
    });
    expect(next.share.screenshot_directory).toBe("/shots");
    expect(next.share.quick_share.local_shortcuts_enabled).toBe(true);
    expect(next.localsend.auto_accept_paired).toBe(true);
    expect(next.localsend.offer_timeout_seconds).toBe(60);
  });

  test("an update never resets unrelated sections", () => {
    const config = DaemonConfigSchema.parse({
      phone: { enabled: true, port: 8443 },
      hyprland: { actions_enabled: true, dispatch_mode: "lua" },
    });
    const next = applySettingsUpdate(config, {
      localsend: { autoAcceptPaired: true },
    });
    expect(next.phone.enabled).toBe(true);
    expect(next.phone.port).toBe(8443);
    expect(next.hyprland.actions_enabled).toBe(true);
    expect(next.hyprland.dispatch_mode).toBe("lua");
    expect(next.localsend.auto_accept_paired).toBe(true);
  });

  test("the default peer is only set through the dedicated path", () => {
    const config = DaemonConfigSchema.parse({});
    const next = setDefaultPeerInConfig(config, "b".repeat(64));
    expect(next.share.default_recipient_fingerprint).toBe("B".repeat(64));
    expect(setDefaultPeerInConfig(next, "").share.default_recipient_fingerprint).toBe("");
    // The generic settings update ignores a recipient field entirely; only
    // the dedicated validated path can change it.
    const unchanged = applySettingsUpdate(config, {
      share: { defaultRecipientFingerprint: "x" },
    } as never);
    expect(unchanged.share.default_recipient_fingerprint).toBe("");
  });

  test("an update can never produce an invalid configuration", () => {
    const config = DaemonConfigSchema.parse({});
    expect(() =>
      applySettingsUpdate(config, { localsend: { offerTimeoutSecs: 0 } }),
    ).toThrow();
    expect(() =>
      applySettingsUpdate(config, { share: { screenshotDirectory: "relative" } }),
    ).toThrow();
  });
});
