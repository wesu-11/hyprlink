import { createToolExecutor, type ToolExecutor } from "./tools.ts";

/**
 * Display adapter using brightnessctl (built-in), ddcutil (external monitors),
 * and hyprsunset (night light).
 *
 * Fixed executable + argv table only. Phone input never influences argv.
 * Brightness values are 0..100 integers.
 */

export interface DisplayState {
  builtinBrightness: number | null;
  builtinMax: number | null;
  externalMonitors: ExternalMonitor[];
  nightLight: NightLightState;
  scenes: string[];
  preferences: Record<string, unknown>;
}

export interface ExternalMonitor {
  id: string; // "DDC-1", "DDC-2", ...
  displayNumber: number;
  brightness: number | null;
  supportsDdc: boolean;
}

export interface NightLightState {
  enabled: boolean;
  temperature: number | null; // Kelvin, null if unknown
}

export class DisplayAdapter {
  readonly #executor: ToolExecutor;
  /** ddcutil detect is slow (seconds); cache it briefly. */
  #externalCache: { atMs: number; monitors: ExternalMonitor[] } | null = null;

  constructor(executor?: ToolExecutor) {
    this.#executor = executor ?? createToolExecutor();
  }

  /** Whether brightnessctl is available (required for built-in brightness). */
  available(): boolean {
    return this.#executor.available("brightnessctl");
  }

  /** Whether ddcutil is available (for external monitors). */
  externalMonitorAvailable(): boolean {
    return this.#executor.available("ddcutil");
  }

  /** Whether hyprsunset is available (for night light). */
  nightLightAvailable(): boolean {
    return this.#executor.available("hyprsunset");
  }

  /** Get full display state. */
  async getState(): Promise<DisplayState> {
    const [builtin, external, nightLight] = await Promise.all([
      this.#getBuiltinBrightness(),
      this.#getExternalMonitors(),
      this.#getNightLight(),
    ]);
    return {
      builtinBrightness: builtin.level,
      builtinMax: builtin.max,
      externalMonitors: external,
      nightLight,
      scenes: [],
      preferences: {},
    };
  }

  /** Get built-in brightness level (0..100). */
  async setBrightness(level: number): Promise<void> {
    if (level < 0 || level > 100) {
      throw new Error("brightness must be 0..100");
    }
    await this.#mustRun(["brightnessctl", "-c", "backlight", "set", `${level}%`]);
  }

  /** Set external monitor brightness via ddcutil. */
  async setMonitorBrightness(monitorId: string, level: number): Promise<void> {
    if (!this.externalMonitorAvailable()) {
      throw new Error("ddcutil is not installed; external monitor brightness unavailable");
    }
    if (level < 0 || level > 100) {
      throw new Error("brightness must be 0..100");
    }
    const displayNum = parseInt(monitorId.replace(/^DDC-/, ""), 10);
    if (isNaN(displayNum)) {
      throw new Error(`invalid monitor id: ${monitorId}`);
    }
    await this.#mustRun(
      ["ddcutil", "--display", displayNum.toString(), "setvcp", "10", level.toString()],
      { timeoutMs: 15000 },
    );
  }

  /** Enable/disable night light via hyprsunset. */
  async setNightLight(enabled: boolean): Promise<void> {
    if (!this.nightLightAvailable()) {
      throw new Error("hyprsunset is not installed; night light unavailable");
    }
    if (enabled) {
      // hyprsunset runs in the foreground; start it detached so it outlives
      // this request instead of blocking until the executor timeout.
      if (!this.#executor.spawnDetached(["hyprsunset"])) {
        throw new Error("failed to start hyprsunset");
      }
    } else {
      // hyprsunset doesn't have a direct disable; stop the process we manage.
      await this.#executor.execute(["pkill", "-x", "hyprsunset"]).catch(() => {
        // pkill returns non-zero if no process matched; that's fine
      });
    }
  }

  #getBuiltinBrightness(): Promise<{ level: number | null; max: number | null }> {
    return (async () => {
      // Restrict to the backlight class so LED devices are never picked.
      const info = await this.#executor.execute(["brightnessctl", "-c", "backlight", "info"]);

      let max: number | null = null;
      let level: number | null = null;

      const maxMatch = info.stdout.match(/Max brightness:\s*(\d+)/);
      if (maxMatch) max = parseInt(maxMatch[1]!, 10);

      // brightnessctl prints "Current brightness: N (P%)" in info output.
      const pctMatch = info.stdout.match(/Current brightness:\s*\d+\s*\((\d+)%\)/);
      if (pctMatch) {
        level = parseInt(pctMatch[1]!, 10);
      } else {
        const current = await this.#executor.execute(["brightnessctl", "-c", "backlight", "get"]);
        const currentMatch = current.stdout.match(/(\d+)/);
        if (currentMatch && max) {
          level = Math.round((parseInt(currentMatch[1]!, 10) / max) * 100);
        }
      }

      return { level, max };
    })();
  }

  async #getExternalMonitors(): Promise<ExternalMonitor[]> {
    if (!this.externalMonitorAvailable()) return [];
    if (this.#externalCache !== null && Date.now() - this.#externalCache.atMs < 60_000) {
      return this.#externalCache.monitors;
    }

    const detect = await this.#executor.execute(["ddcutil", "detect"], { timeoutMs: 20000 });
    const monitors: ExternalMonitor[] = [];

    // Parse display blocks from ddcutil detect output. Valid displays have
    // a "Display N" header; invalid ones (e.g. laptop panels) print just
    // "Invalid display" with no number — number those sequentially.
    const blocks = detect.stdout
      .split(/^(?=Display \d+$|Invalid display$)/m)
      .filter((b) => b.trim() !== "");
    let sequential = 0;
    for (const block of blocks) {
      sequential += 1;
      const header = block.match(/^Display (\d+)/);
      const displayNum = header ? parseInt(header[1]!, 10) : sequential;

      const supportsDdc = /I2C bus:/.test(block);
      const isLaptop = /laptop display/i.test(block);

      let brightness: number | null = null;
      if (supportsDdc && !isLaptop) {
        const getvcp = await this.#executor.execute(
          ["ddcutil", "--display", displayNum.toString(), "getvcp", "10"],
          { timeoutMs: 15000 },
        );
        const valMatch = getvcp.stdout.match(/current value = (\d+)/);
        if (valMatch) brightness = parseInt(valMatch[1]!, 10);
      }

      monitors.push({
        id: `DDC-${displayNum}`,
        displayNumber: displayNum,
        brightness,
        supportsDdc: supportsDdc && !isLaptop,
      });
    }
    this.#externalCache = { atMs: Date.now(), monitors };
    return monitors;
  }

  async #getNightLight(): Promise<NightLightState> {
    if (!this.nightLightAvailable()) {
      return { enabled: false, temperature: null };
    }
    // Check if hyprsunset process is running
    try {
      const pgrep = await this.#executor.execute(["pgrep", "hyprsunset"]);
      return { enabled: pgrep.exitCode === 0, temperature: null };
    } catch {
      return { enabled: false, temperature: null };
    }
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
