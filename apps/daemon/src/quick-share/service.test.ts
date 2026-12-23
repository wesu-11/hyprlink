import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeviceView, PairedDevicesResult } from "@hyprlink/protocol";
import { DaemonConfigSchema, type DaemonConfig } from "../config/schema.ts";
import type { PathLayout } from "../util/paths.ts";
import { ArtifactRegistry } from "./artifacts.ts";
import type { ClipboardRunner } from "./clipboard.ts";
import { QuickShareService, type QuickShareSender } from "./service.ts";
import { deviceView, FP_A, FP_B } from "../testing/localsend-fixtures.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-quickshare-service-test-"));
  tempDirs.push(dir);
  return dir;
}

function pathsFor(dir: string): PathLayout {
  return {
    runtimeRoot: join(dir, "run"),
    runtimeDir: join(dir, "run", "hyprlink"),
    daemonSocket: join(dir, "run", "hyprlink", "daemon.sock"),
    engineSocket: join(dir, "run", "hyprlink", "localsend.sock"),
    configDir: join(dir, "config", "hyprlink"),
    configFile: join(dir, "config", "hyprlink", "config.toml"),
    dataDir: join(dir, "data", "hyprlink"),
    cacheDir: join(dir, "cache", "hyprlink"),
    shareDir: join(dir, "cache", "hyprlink", "share"),
    stateDir: join(dir, "state", "hyprlink"),
    localsendStateDir: join(dir, "state", "hyprlink", "localsend"),
  };
}

function config(
  options: {
    enabled?: boolean;
    defaultPeer?: string;
    screenshotDir?: string;
    downloadsDir?: string;
  } = {},
): DaemonConfig {
  return DaemonConfigSchema.parse({
    share: {
      screenshot_directory: options.screenshotDir ?? "",
      downloads_directory: options.downloadsDir ?? "",
      default_recipient_fingerprint: options.defaultPeer ?? FP_A,
      quick_share: { local_shortcuts_enabled: options.enabled ?? true },
    },
  });
}

class FakeSender implements QuickShareSender {
  devices: DeviceView[] = [deviceView()];
  paired: string[] = [FP_A];
  readonly sends: Array<{ kind: string; params: Record<string, unknown>; requestId: string }> = [];
  readonly state = {
    deviceByFingerprint: (fingerprint: string): DeviceView | null =>
      this.devices.find((device) => device.fingerprint === fingerprint) ?? null,
  };

  async listPaired(): Promise<PairedDevicesResult> {
    return {
      devices: this.paired.map((fingerprint) => ({
        fingerprint,
        alias: "Phone",
        channels: [],
      })),
    };
  }

  async sendArtifact(
    params: { artifactId: string; path: string; fingerprint: string },
    requestId: string,
  ): Promise<{ transferId: string }> {
    this.sends.push({ kind: "artifact", params, requestId });
    return { transferId: `t-${this.sends.length}` };
  }

  async sendClipboardFiles(
    params: { paths: string[]; fingerprint: string },
    requestId: string,
  ): Promise<{ transferId: string }> {
    this.sends.push({ kind: "files", params, requestId });
    return { transferId: `t-${this.sends.length}` };
  }
}

function fakeClipboard(types: string[], data: Record<string, Buffer>): ClipboardRunner {
  return {
    async listTypes() {
      return types;
    },
    async read(type: string) {
      return data[type] ?? Buffer.alloc(0);
    },
  };
}

function makeService(
  options: {
    config?: DaemonConfig;
    sender?: FakeSender;
    clipboard?: ClipboardRunner;
  } = {},
) {
  const dir = tempDir();
  const paths = pathsFor(dir);
  mkdirSync(paths.shareDir, { recursive: true });
  const sender = options.sender ?? new FakeSender();
  const artifacts = ArtifactRegistry.open(join(dir, "hyprlink.sqlite"), {
    ownedRoot: paths.shareDir,
  });
  const notifications: string[] = [];
  const service = new QuickShareService({
    config: () => options.config ?? config(),
    paths,
    artifacts,
    localsend: sender,
    clipboardRunner: () => options.clipboard ?? fakeClipboard([], {}),
    notify: (title, body) => notifications.push(`${title}: ${body}`),
    env: { HOME: dir },
  });
  return { service, sender, artifacts, paths, dir, notifications };
}

describe("QuickShareService", () => {
  test("refuses when local shortcuts are disabled, without sending", async () => {
    const { service, sender, notifications } = makeService({ config: config({ enabled: false }) });
    await expect(service.clipboard("req-1")).rejects.toMatchObject({ code: "QUICK_SHARE_DISABLED" });
    expect(sender.sends).toHaveLength(0);
    expect(notifications).toHaveLength(1);
  });

  test("refuses without a default peer", async () => {
    const { service } = makeService({ config: config({ defaultPeer: "" }) });
    await expect(service.clipboard("req-1")).rejects.toMatchObject({ code: "NO_DEFAULT_PEER" });
  });

  test("fails closed when the default peer is missing, unverified or unpaired", async () => {
    const missing = makeService();
    missing.sender.devices = [];
    await expect(missing.service.clipboard("req-1")).rejects.toMatchObject({
      code: "PEER_UNAVAILABLE",
    });

    const unverified = makeService();
    unverified.sender.devices = [deviceView({ verified: false })];
    await expect(unverified.service.clipboard("req-1")).rejects.toMatchObject({
      code: "PEER_UNVERIFIED",
    });

    const unpaired = makeService();
    unpaired.sender.paired = [];
    // Another device is paired: it must never be chosen instead.
    unpaired.sender.devices = [deviceView(), deviceView({ fingerprint: FP_B, alias: "Other" })];
    await expect(unpaired.service.clipboard("req-1")).rejects.toMatchObject({
      code: "PEER_UNAVAILABLE",
    });
    expect(unpaired.sender.sends).toHaveLength(0);
  });

  test("the latest screenshot from the configured folder is sent as an artifact", async () => {
    const dir = tempDir();
    const shots = join(dir, "shots");
    mkdirSync(shots);
    const old = join(shots, "old.png");
    const fresh = join(shots, "fresh.png");
    writeFileSync(old, "old");
    writeFileSync(fresh, "fresh!");
    utimesSync(old, new Date(1000), new Date(1000));
    utimesSync(fresh, new Date(2000), new Date(2000));

    const { service, sender } = makeService({
      config: config({ screenshotDir: shots }),
    });
    const result = await service.recent("screenshot", "req-shot");
    expect(result.artifact?.source).toBe("screenshot");
    expect(result.artifact?.name).toBe("fresh.png");
    expect(sender.sends).toHaveLength(1);
    expect(sender.sends[0]!.params["path"]).toBe(fresh);
  });

  test("an unconfigured screenshot folder is reported, not crawled", async () => {
    const { service } = makeService();
    await expect(service.recent("screenshot", "req-shot")).rejects.toMatchObject({
      code: "NOTHING_TO_SHARE",
    });
  });

  test("the newest download in the Downloads root is sent", async () => {
    const dir = tempDir();
    const downloads = join(dir, "Downloads");
    mkdirSync(downloads);
    const old = join(downloads, "old.pdf");
    const fresh = join(downloads, "fresh.pdf");
    writeFileSync(old, "old");
    writeFileSync(fresh, "fresh");
    utimesSync(old, new Date(1000), new Date(1000));
    utimesSync(fresh, new Date(3000), new Date(3000));

    const { service, sender } = makeService({ config: config({ downloadsDir: downloads }) });
    const result = await service.recent("recent-download", "req-dl");
    expect(result.artifact?.source).toBe("download");
    expect(result.artifact?.name).toBe("fresh.pdf");
    expect(sender.sends[0]!.params["path"]).toBe(fresh);
  });

  test("clipboard text is materialized and sent", async () => {
    const { service, sender, paths } = makeService({
      clipboard: fakeClipboard(["text/plain"], { "text/plain": Buffer.from("hello") }),
    });
    const result = await service.clipboard("req-clip");
    expect(result.artifact?.source).toBe("clipboard");
    expect(sender.sends).toHaveLength(1);
    const sentPath = sender.sends[0]!.params["path"] as string;
    expect(sentPath.startsWith(paths.shareDir)).toBe(true);
    expect(statSync(sentPath).mode & 0o777).toBe(0o600);
  });

  test("sensitive clipboard content is refused and nothing is sent", async () => {
    const { service, sender, notifications } = makeService({
      clipboard: fakeClipboard(["text/plain", "x-kde-passwordManagerHint"], {
        "text/plain": Buffer.from("secret"),
      }),
    });
    await expect(service.clipboard("req-1")).rejects.toMatchObject({
      code: "CLIPBOARD_SENSITIVE",
    });
    expect(sender.sends).toHaveLength(0);
    expect(notifications[0]).toContain("sensitive");
  });

  test("copied files go through the clipboard-file path, not the artifact path", async () => {
    const dir = tempDir();
    const file = join(dir, "note.txt");
    writeFileSync(file, "note");
    const { service, sender } = makeService({
      clipboard: fakeClipboard(["text/uri-list"], {
        "text/uri-list": Buffer.from(`file://${file}\n`),
      }),
    });
    const result = await service.clipboard("req-files");
    expect(result.artifact).toBeNull();
    expect(sender.sends[0]!.kind).toBe("files");
    expect(sender.sends[0]!.params["paths"]).toEqual([file]);
  });

  test("expired artifact ids are refused", async () => {
    const { service } = makeService();
    await expect(service.artifact(`qs_${"0".repeat(32)}`, "req-a")).rejects.toMatchObject({
      code: "ARTIFACT_EXPIRED",
    });
  });

  test("terminal transfer events clean up owned clipboard artifacts early", async () => {
    const { service, artifacts } = makeService({
      clipboard: fakeClipboard(["text/plain"], { "text/plain": Buffer.from("hello") }),
    });
    const result = await service.clipboard("req-clip");
    const id = result.artifact!.id;
    const record = artifacts.get(id);
    expect(record).not.toBeNull();
    service.onTransferTerminal(result.transferId);
    expect(artifacts.get(id)).toBeNull();
    expect(() => statSync(record!.path)).toThrow();
  });
});
