import {
  QuickShareArtifactsResultSchema,
  type DeviceView,
  type PairedDevicesResult,
  type QuickShareArtifact,
  type QuickShareArtifactsResult,
  type QuickShareResult,
} from "@hyprlink/protocol";
import type { DaemonConfig } from "../config/schema.ts";
import { RequestError } from "../ipc/errors.ts";
import type { PathLayout } from "../util/paths.ts";
import { ArtifactRegistry, type ArtifactRecord } from "./artifacts.ts";
import {
  ClipboardError,
  materializeClipboard,
  type ClipboardRunner,
} from "./clipboard.ts";
import { latestImageFile, latestRegularFile } from "./files.ts";
import {
  approvedRoots,
  isInsideRoot,
  resolveQuickShareRoots,
  type QuickShareRoots,
} from "./roots.ts";

export interface QuickShareServiceOptions {
  config: () => DaemonConfig;
  paths: PathLayout;
  artifacts: ArtifactRegistry;
  localsend: QuickShareSender;
  clipboardRunner: () => ClipboardRunner;
  notify?: (title: string, body: string) => void;
  env?: Record<string, string | undefined>;
}

/** The LocalSend bridge operations quick-share needs (test seam). */
export interface QuickShareSender {
  readonly state: { deviceByFingerprint(fingerprint: string): DeviceView | null };
  listPaired(): Promise<PairedDevicesResult>;
  sendArtifact(
    params: { artifactId: string; path: string; fingerprint: string },
    clientRequestId: string,
  ): Promise<{ transferId: string }>;
  sendClipboardFiles(
    params: { paths: string[]; fingerprint: string },
    clientRequestId: string,
  ): Promise<{ transferId: string }>;
}

interface Peer {
  fingerprint: string;
  alias: string;
}

/**
 * Local quick-share: clipboard, latest screenshot and recent download.
 *
 * This is the no-second-confirmation local path, so it refuses unless local
 * shortcuts are explicitly enabled and a verified, paired default recipient
 * is currently available. It never falls back to another device.
 */
export class QuickShareService {
  readonly #config: () => DaemonConfig;
  readonly #paths: PathLayout;
  readonly #artifacts: ArtifactRegistry;
  readonly #localsend: QuickShareSender;
  readonly #clipboardRunner: () => ClipboardRunner;
  readonly #notify: (title: string, body: string) => void;
  readonly #env: Record<string, string | undefined>;
  /** transferId -> artifactId of owned artifacts to clean up at completion. */
  readonly #pendingArtifacts = new Map<string, string>();

  constructor(options: QuickShareServiceOptions) {
    this.#config = options.config;
    this.#paths = options.paths;
    this.#artifacts = options.artifacts;
    this.#localsend = options.localsend;
    this.#clipboardRunner = options.clipboardRunner;
    this.#notify = options.notify ?? defaultNotify;
    this.#env = options.env ?? process.env;
  }

  roots(): QuickShareRoots {
    const config = this.#config();
    return resolveQuickShareRoots({
      shareDir: this.#paths.shareDir,
      screenshotDirectory: config.share.screenshot_directory,
      downloadsDirectory: config.share.downloads_directory,
      env: this.#env,
    });
  }

  approvedRoots(): string[] {
    return approvedRoots(this.roots());
  }

  listArtifacts(): QuickShareArtifactsResult {
    return QuickShareArtifactsResultSchema.parse({ artifacts: this.#artifacts.list() });
  }

  /** Called for terminal transfer events to remove completed artifacts early. */
  onTransferTerminal(transferId: string): void {
    const artifactId = this.#pendingArtifacts.get(transferId);
    if (artifactId === undefined) return;
    this.#pendingArtifacts.delete(transferId);
    this.#artifacts.expire(artifactId);
  }

  async clipboard(clientRequestId: string): Promise<QuickShareResult> {
    return await this.#guard("clipboard", async () => {
      this.#requireEnabled();
      const peer = await this.#defaultPeer();
      const content = await materializeClipboard({
        runner: this.#clipboardRunner(),
        shareDir: this.#paths.shareDir,
      });
      if (content.kind === "files") {
        const result = await this.#localsend.sendClipboardFiles(
          { paths: content.paths, fingerprint: peer.fingerprint },
          clientRequestId,
        );
        return {
          sent: true as const,
          transferId: result.transferId,
          peer,
          artifact: null,
          files: content.paths.length,
        };
      }
      const artifact = this.#artifacts.create({
        source: "clipboard",
        path: content.path,
        name: content.name,
        size: content.size,
        owned: true,
      });
      return await this.#sendArtifact(artifact, peer, clientRequestId);
    });
  }

  async recent(
    source: "screenshot" | "recent-download",
    clientRequestId: string,
  ): Promise<QuickShareResult> {
    return await this.#guard(source, async () => {
      this.#requireEnabled();
      const peer = await this.#defaultPeer();
      const config = this.#config();
      let artifact: ArtifactRecord;
      if (source === "screenshot") {
        const dirs = [this.#paths.shareDir];
        if (config.share.screenshot_directory !== "") {
          dirs.unshift(config.share.screenshot_directory);
        }
        const file = latestImageFile(dirs);
        if (file === null) {
          throw new RequestError(
            "NOTHING_TO_SHARE",
            config.share.screenshot_directory === ""
              ? "no screenshot folder is configured and the HyprLink cache has no screenshot"
              : `no screenshot found in ${config.share.screenshot_directory}`,
          );
        }
        artifact = this.#artifacts.create({
          source: "screenshot",
          path: file.path,
          name: file.name,
          size: file.size,
          owned: false,
        });
      } else {
        const roots = this.roots();
        if (roots.downloadsDir === null) {
          throw new RequestError(
            "NOTHING_TO_SHARE",
            roots.downloadsReason ?? "the Downloads directory is unavailable",
          );
        }
        const file = latestRegularFile(roots.downloadsDir);
        if (file === null) {
          throw new RequestError("NOTHING_TO_SHARE", `no recent download in ${roots.downloadsDir}`);
        }
        artifact = this.#artifacts.create({
          source: "download",
          path: file.path,
          name: file.name,
          size: file.size,
          owned: false,
        });
      }
      return await this.#sendArtifact(artifact, peer, clientRequestId);
    });
  }

  async artifact(artifactId: string, clientRequestId: string): Promise<QuickShareResult> {
    return await this.#guard("artifact", async () => {
      this.#requireEnabled();
      const record = this.#artifacts.get(artifactId);
      if (record === null) {
        throw new RequestError("ARTIFACT_EXPIRED", "the artifact has expired; create a new one");
      }
      const peer = await this.#defaultPeer();
      return await this.#sendArtifact(record, peer, clientRequestId);
    });
  }

  async #sendArtifact(
    artifact: ArtifactRecord,
    peer: Peer,
    clientRequestId: string,
  ): Promise<QuickShareResult> {
    this.#assertApproved(artifact.path);
    const result = await this.#localsend.sendArtifact(
      { artifactId: artifact.id, path: artifact.path, fingerprint: peer.fingerprint },
      clientRequestId,
    );
    if (artifact.owned) this.#pendingArtifacts.set(result.transferId, artifact.id);
    return {
      sent: true,
      transferId: result.transferId,
      peer,
      artifact: viewOf(artifact),
      files: 1,
    };
  }

  #assertApproved(path: string): void {
    for (const root of this.approvedRoots()) {
      try {
        if (isInsideRoot(path, root)) return;
      } catch {
        // Missing or unreadable path: keep checking other roots.
      }
    }
    throw new RequestError(
      "ARTIFACT_INVALID",
      "the file is not inside an approved share directory",
    );
  }

  #requireEnabled(): void {
    if (!this.#config().share.quick_share.local_shortcuts_enabled) {
      throw new RequestError(
        "QUICK_SHARE_DISABLED",
        "local quick-share is disabled in the desktop settings",
      );
    }
  }

  async #defaultPeer(): Promise<Peer> {
    const fingerprint = this.#config().share.default_recipient_fingerprint;
    if (fingerprint === "") {
      throw new RequestError(
        "NO_DEFAULT_PEER",
        "no default LocalSend recipient is selected",
      );
    }
    const device = this.#localsend.state.deviceByFingerprint(fingerprint);
    if (device === null) {
      throw new RequestError(
        "PEER_UNAVAILABLE",
        `the default recipient ${fingerprint} is not currently discovered`,
      );
    }
    if (!device.verified) {
      throw new RequestError(
        "PEER_UNVERIFIED",
        "the default recipient is not TLS-verified; refusing to send",
      );
    }
    if (!device.transferable) {
      throw new RequestError(
        "PEER_UNAVAILABLE",
        "the default recipient has no HTTPS channel",
      );
    }
    const paired = await this.#localsend.listPaired();
    const record = paired.devices.find(
      (entry) => entry.fingerprint.toUpperCase() === fingerprint.toUpperCase(),
    );
    if (record === undefined) {
      throw new RequestError(
        "PEER_UNAVAILABLE",
        "the default recipient is no longer paired; refusing to send",
      );
    }
    return { fingerprint: record.fingerprint, alias: record.alias };
  }

  async #guard<T>(action: string, run: () => Promise<T>): Promise<T> {
    try {
      return await run();
    } catch (error) {
      const message =
        error instanceof ClipboardError || error instanceof RequestError
          ? error.message
          : error instanceof Error
            ? error.message
            : String(error);
      this.#notify("HyprLink quick-share", `${action}: ${message}`);
      throw error;
    }
  }
}

function viewOf(record: ArtifactRecord): QuickShareArtifact {
  return {
    id: record.id,
    source: record.source,
    name: record.name,
    size: record.size,
    createdAtEpochMs: record.createdAtMs,
    expiresAtEpochMs: record.expiresAtMs,
  };
}

/** Desktop notification; silently skipped when notify-send is unavailable. */
function defaultNotify(title: string, body: string): void {
  if (Bun.which("notify-send") === null) return;
  try {
    Bun.spawn({
      cmd: ["notify-send", "--app-name=HyprLink", title, body.slice(0, 512)],
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    }).unref();
  } catch {
    // Notifications are best effort.
  }
}
