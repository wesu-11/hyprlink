import { createToolExecutor, type ToolExecutor } from "./tools.ts";

/**
 * Audio adapter using wpctl (WirePlumber Control CLI).
 *
 * Fixed executable + argv table only. Phone input never influences argv.
 * Volume values are 0..100 integers. Sink/source indices are non-negative integers.
 */

export interface AudioSink {
  index: number;
  name: string;
  isDefault: boolean;
  volume: number | null; // 0..100, null if unknown
}

export interface AudioSource {
  index: number;
  name: string;
  isDefault: boolean;
  volume: number | null;
  muted: boolean | null;
}

export interface AudioState {
  sinks: AudioSink[];
  sources: AudioSource[];
  defaultSinkIndex: number | null;
  defaultMicIndex: number | null;
}

export class AudioAdapter {
  readonly #executor: ToolExecutor;

  constructor(executor?: ToolExecutor) {
    this.#executor = executor ?? createToolExecutor();
  }

  /** Whether wpctl is available on this system. */
  available(): boolean {
    return this.#executor.available("wpctl");
  }

  /** Get full audio state: sinks, sources, defaults. */
  async getState(): Promise<AudioState> {
    // `wpctl status` prints the tree with display names, volumes and the
    // default marker; `wpctl list` only prints raw node names.
    const result = await this.#executor.execute(["wpctl", "status"]);
    return this.#parseList(result.stdout);
  }

  /** Get volume for a specific sink index. Returns 0..100 or null. */
  async getVolume(sinkIndex: number): Promise<number | null> {
    const result = await this.#executor.execute([
      "wpctl",
      "get-volume",
      sinkIndex.toString(),
    ]);
    const match = result.stdout.match(/Volume: ([0-9.]+)/);
    if (!match) return null;
    return Math.round(parseFloat(match[1]!) * 100);
  }

  /** Set volume for a specific sink. Value 0..100. */
  async setVolume(sinkIndex: number, value: number): Promise<void> {
    if (value < 0 || value > 100) {
      throw new Error("volume must be 0..100");
    }
    await this.#mustRun([
      "wpctl",
      "set-volume",
      sinkIndex.toString(),
      `${(value / 100).toFixed(2)}`,
    ]);
  }

  /** Set default sink by index. */
  async setDefaultSink(sinkIndex: number): Promise<void> {
    await this.#mustRun(["wpctl", "set-default", sinkIndex.toString()]);
  }

  /** Get microphone state: muted/unmuted for a source index. */
  async getMicrophone(sourceIndex: number): Promise<{ muted: boolean | null }> {
    const result = await this.#executor.execute([
      "wpctl",
      "get-volume",
      sourceIndex.toString(),
    ]);
    const mutedMatch = result.stdout.match(/\[MUTED\]/);
    return { muted: mutedMatch !== null };
  }

  /** Set microphone mute state. */
  async setMicrophoneMuted(sourceIndex: number, muted: boolean): Promise<void> {
    await this.#mustRun([
      "wpctl",
      "set-mute",
      sourceIndex.toString(),
      muted ? "1" : "0",
    ]);
  }

  #parseList(stdout: string): AudioState {
    const sinks: AudioSink[] = [];
    const sources: AudioSource[] = [];
    let defaultSinkIndex: number | null = null;
    let defaultMicIndex: number | null = null;

    let section: "sinks" | "sources" | null = null;
    for (const line of stdout.split("\n")) {
      // Strip the tree prefix ("│  *   59. ...", "├─ Sinks:").
      const trimmed = line.trim().replace(/^[│├└─]+\s*/, "");
      if (trimmed === "Sinks:") {
        section = "sinks";
        continue;
      }
      if (trimmed === "Sources:") {
        section = "sources";
        continue;
      }
      if (trimmed === "Filters:" || trimmed === "Streams:") {
        section = null;
        continue;
      }
      // `wpctl status` continues with a Video tree that also has Sources: —
      // never let camera sources leak into the audio source list.
      if (trimmed === "Video" || trimmed === "Settings") {
        break;
      }

      // Match lines like:  *   56. Ryzen HD Audio Controller Speaker   [vol: 0.40]
      // or:            57. alsa_input... Stereo Microphone
      const match = trimmed.match(/^(\*?)\s*(\d+)\.\s+(.+?)(?:\s{2,}|$)/);
      if (!match || !section) continue;

      const index = parseInt(match[2]!, 10);
      // Names may carry a trailing " [vol: 0.71]" with single-space separation.
      const name = match[3]!.replace(/\s*\[(vol:|MUTED).*/i, "").trim();
      const isDefault = match[1] === "*";

      // Extract volume from [vol: X.XX] if present
      const volMatch = trimmed.match(/\[vol:\s*([0-9.]+)\]/);
      const volume = volMatch ? Math.round(parseFloat(volMatch[1]!) * 100) : null;

      const entry = { index, name, isDefault, volume: volume ?? null };
      if (section === "sinks") {
        sinks.push(entry as AudioSink);
        if (isDefault) defaultSinkIndex = index;
      } else {
        const mutedMatch = trimmed.match(/\[MUTED\]/);
        sources.push({ ...entry, muted: mutedMatch !== null } as AudioSource);
        if (isDefault) defaultMicIndex = index;
      }
    }

    return { sinks, sources, defaultSinkIndex, defaultMicIndex };
  }

  async #mustRun(command: string[], options?: { timeoutMs?: number }): Promise<void> {
    const result = await this.#executor.execute(command, options);
    if (!result.ok) {
      throw new Error(
        `${command[0]} ${command[1] ?? ""} failed (exit ${result.exitCode ?? "unknown"}): ${result.stderr.trim().slice(0, 200)}`,
      );
    }
  }
}
