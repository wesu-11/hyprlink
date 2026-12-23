import { describe, expect, test } from "bun:test";
import { ConfigError, DaemonConfigSchema, defaultDaemonConfig, loadConfig } from "../../src/config/index.ts";

const VALID = `
[share]
screenshot_directory = "/home/user/Pictures/Screenshots"
downloads_directory = ""
default_recipient_fingerprint = "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899"

[share.quick_share]
local_shortcuts_enabled = true
`;

function load(text: string) {
  return loadConfig("/tmp/config.toml", {
    readFile: () => text,
    parseToml: (value) => Bun.TOML.parse(value),
  });
}

describe("daemon config", () => {
  test("missing file yields documented defaults", () => {
    const loaded = loadConfig("/tmp/config.toml", { readFile: () => undefined });
    expect(loaded.source).toBe("defaults");
    expect(loaded.config.share.screenshot_directory).toBe("");
    expect(loaded.config.share.default_recipient_fingerprint).toBe("");
    expect(loaded.config.share.quick_share.local_shortcuts_enabled).toBe(false);
    expect(defaultDaemonConfig()).toEqual(loaded.config);
  });

  test("parses a valid file and normalizes the fingerprint to uppercase", () => {
    const loaded = load(VALID);
    expect(loaded.source).toBe("file");
    expect(loaded.config.share.screenshot_directory).toBe("/home/user/Pictures/Screenshots");
    expect(loaded.config.share.default_recipient_fingerprint).toBe(
      "AABBCCDDEEFF00112233445566778899AABBCCDDEEFF00112233445566778899",
    );
    expect(loaded.config.share.quick_share.local_shortcuts_enabled).toBe(true);
  });

  test("rejects a relative directory", () => {
    expect(() => load('[share]\nscreenshot_directory = "Pictures"\n')).toThrow(ConfigError);
  });

  test("rejects a malformed fingerprint", () => {
    expect(() => load('[share]\ndefault_recipient_fingerprint = "not-a-fingerprint"\n')).toThrow(
      ConfigError,
    );
  });

  test("rejects unknown keys", () => {
    expect(() => load('[share]\nscreenshot_directoy = "/tmp"\n')).toThrow(ConfigError);
  });

  test("rejects invalid TOML", () => {
    expect(() => load("[share\n")).toThrow(ConfigError);
  });

  test("rejects NUL bytes in paths", () => {
    expect(() =>
      DaemonConfigSchema.parse({ share: { screenshot_directory: "/tmp/\0evil" } }),
    ).toThrow();
  });

  test("phone and Hyprland defaults are safe: no listener, no actions", () => {
    const config = defaultDaemonConfig();
    expect(config.phone.enabled).toBe(false);
    expect(config.phone.bind_address).toBe("0.0.0.0");
    expect(config.phone.port).toBe(4443);
    expect(config.phone.public_host).toBe("");
    expect(config.hyprland.actions_enabled).toBe(false);
    expect(config.hyprland.dispatch_mode).toBe("auto");
  });

  test("parses explicit phone and Hyprland settings", () => {
    const loaded = load(`
[phone]
enabled = true
bind_address = "192.168.1.5"
port = 8443
public_host = "hyprlink.local"

[hyprland]
actions_enabled = true
dispatch_mode = "lua"
`);
    expect(loaded.config.phone).toMatchObject({
      enabled: true,
      bind_address: "192.168.1.5",
      port: 8443,
      public_host: "hyprlink.local",
    });
    expect(loaded.config.hyprland.actions_enabled).toBe(true);
    expect(loaded.config.hyprland.dispatch_mode).toBe("lua");
  });

  test("rejects unsafe phone settings", () => {
    expect(() => load('[phone]\nstatic_dir = "relative/dist"\n')).toThrow(ConfigError);
    expect(() => load("[phone]\nport = 0\n")).toThrow(ConfigError);
    expect(() => load("[phone]\nport = 70000\n")).toThrow(ConfigError);
    expect(() => load('[phone]\nbind_address = "/tmp/socket"\n')).toThrow(ConfigError);
    expect(() => load('[phone]\nunknown_key = true\n')).toThrow(ConfigError);
    expect(() => load('[hyprland]\ndispatch_mode = "magic"\n')).toThrow(ConfigError);
  });
});
