import { backoffDelay, DEFAULT_BACKOFF, type BackoffOptions } from "../util/backoff.ts";
import type { Logger } from "../util/log.ts";

export type SupervisorState = "stopped" | "starting" | "running" | "backoff" | "failed";

export interface SupervisorOptions {
  name: string;
  command: string[];
  logger: Logger;
  cwd?: string;
  env?: Record<string, string>;
  /** Restart policy; set `maxRestarts: 0` to never restart. */
  restart?: Partial<BackoffOptions> & { maxRestarts?: number };
  stopTimeoutMs?: number;
  random?: () => number;
  onStateChange?: (state: SupervisorState) => void;
}

const DEFAULT_MAX_RESTARTS = Number.POSITIVE_INFINITY;

/**
 * Development-time process supervision for the engine binary.
 *
 * In production systemd owns restart/backoff (`hyprlink-engine.service`);
 * this class exists for local development and tests only. It never runs a
 * shell: the command is an argv array.
 */
export class ProcessSupervisor {
  readonly #options: SupervisorOptions;
  readonly #policy: BackoffOptions & { maxRestarts: number };
  readonly #stopTimeoutMs: number;
  readonly #random: () => number;

  #state: SupervisorState = "stopped";
  #process: ReturnType<typeof Bun.spawn> | undefined;
  #restartTimer: ReturnType<typeof setTimeout> | undefined;
  #restarts = 0;
  #generation = 0;
  #stopped = true;

  constructor(options: SupervisorOptions) {
    this.#options = options;
    this.#policy = {
      ...DEFAULT_BACKOFF,
      ...options.restart,
      maxRestarts: options.restart?.maxRestarts ?? DEFAULT_MAX_RESTARTS,
    };
    this.#stopTimeoutMs = options.stopTimeoutMs ?? 5000;
    this.#random = options.random ?? Math.random;
  }

  get state(): SupervisorState {
    return this.#state;
  }

  get restarts(): number {
    return this.#restarts;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#restarts = 0;
    this.#spawn();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    this.#generation += 1;
    if (this.#restartTimer !== undefined) {
      clearTimeout(this.#restartTimer);
      this.#restartTimer = undefined;
    }
    const proc = this.#process;
    if (proc === undefined) {
      this.#setState("stopped");
      return;
    }
    proc.kill("SIGTERM");
    const timeout = Symbol("timeout");
    const result = await Promise.race([proc.exited, Bun.sleep(this.#stopTimeoutMs).then(() => timeout)]);
    if (result === timeout) {
      this.#options.logger.warn("supervised process did not exit; killing", {
        process: this.#options.name,
      });
      proc.kill("SIGKILL");
    }
    await proc.exited;
    this.#process = undefined;
    this.#setState("stopped");
  }

  #spawn(): void {
    if (this.#stopped) return;
    this.#setState("starting");
    const generation = this.#generation;
    const proc = Bun.spawn({
      cmd: this.#options.command,
      ...(this.#options.cwd === undefined ? {} : { cwd: this.#options.cwd }),
      env: { ...process.env, ...this.#options.env },
      stdout: "inherit",
      stderr: "inherit",
    });
    this.#process = proc;
    this.#setState("running");
    this.#options.logger.info("supervised process started", {
      process: this.#options.name,
      pid: proc.pid,
    });

    void proc.exited.then((exitCode) => {
      if (generation !== this.#generation) return;
      this.#process = undefined;
      if (this.#stopped) {
        this.#setState("stopped");
        return;
      }
      this.#restarts += 1;
      if (this.#restarts > this.#policy.maxRestarts) {
        this.#options.logger.error("supervised process exhausted restarts", {
          process: this.#options.name,
          exitCode,
          restarts: this.#restarts,
        });
        this.#setState("failed");
        return;
      }
      const delay = backoffDelay(this.#restarts, this.#policy, this.#random);
      this.#options.logger.warn("supervised process exited; restarting", {
        process: this.#options.name,
        exitCode,
        restartInMs: delay,
        restarts: this.#restarts,
      });
      this.#setState("backoff");
      this.#restartTimer = setTimeout(() => {
        this.#restartTimer = undefined;
        this.#spawn();
      }, delay);
    });
  }

  #setState(state: SupervisorState): void {
    if (this.#state === state) return;
    this.#state = state;
    this.#options.onStateChange?.(state);
  }
}
