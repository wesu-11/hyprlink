import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DaemonConfigSchema } from "./schema.ts";
import { loadConfig } from "./load.ts";
import { saveConfig, serializeConfig } from "./save.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-config-test-"));
  tempDirs.push(dir);
  return dir;
}

const CONFIG = DaemonConfigSchema.parse({
  share: {
    screenshot_directory: "/home/user/Pictures/Screenshots",
    downloads_directory: "",
    default_recipient_fingerprint: "a".repeat(64),
    quick_share: { local_shortcuts_enabled: true },
  },
  localsend: {
    receive_directory: "/srv/hyprlink/inbox",
    auto_accept_paired: true,
    offer_timeout_seconds: 30,
  },
});

describe("config serialization", () => {
  test("round-trips through TOML and normalizes the fingerprint", () => {
    const text = serializeConfig(CONFIG);
    const parsed = DaemonConfigSchema.parse(Bun.TOML.parse(text));
    expect(parsed).toEqual(CONFIG);
    expect(parsed.share.default_recipient_fingerprint).toBe("A".repeat(64));
  });

  test("strings are escaped so the output always parses", () => {
    const tricky = DaemonConfigSchema.parse({
      share: { screenshot_directory: '/tmp/we"ird\\path' },
    });
    const parsed = DaemonConfigSchema.parse(Bun.TOML.parse(serializeConfig(tricky)));
    expect(parsed.share.screenshot_directory).toBe('/tmp/we"ird\\path');
  });

  test("saveConfig writes owner-only, atomically and reloadably", () => {
    const dir = tempDir();
    const path = join(dir, "hyprlink", "config.toml");
    saveConfig(path, CONFIG);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    // No temporary file is left behind.
    expect(readdirSync(join(dir, "hyprlink"))).toEqual(["config.toml"]);
    const loaded = loadConfig(path);
    expect(loaded.source).toBe("file");
    expect(loaded.config).toEqual(CONFIG);
  });

  test("a pre-existing temporary path is never followed as a symlink", () => {
    const dir = tempDir();
    const path = join(dir, "hyprlink", "config.toml");
    const victim = join(dir, "victim.txt");
    writeFileSync(victim, "do not touch");
    mkdirSync(join(dir, "hyprlink"), { recursive: true });
    // The attacker predicts the first temporary name and plants a symlink.
    const planted = join(dir, "hyprlink", `.config.toml.${process.pid}.planted.tmp`);
    symlinkSync(victim, planted);

    const suffixes = ["planted", "fresh"];
    saveConfig(path, CONFIG, { randomSuffix: () => suffixes.shift() ?? "fresh" });

    // The symlink target was not written, and the config was saved via the
    // next exclusive temporary name.
    expect(readFileSync(victim, "utf8")).toBe("do not touch");
    expect(loadConfig(path).config).toEqual(CONFIG);
    expect(existsSync(planted)).toBe(true); // still the attacker's symlink
  });
});
