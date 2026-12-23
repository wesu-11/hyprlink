import { join } from "node:path";
import { HyprlandHealthSchema, LineFramer, type HyprlandHealth } from "@hyprlink/protocol";
import { DEFAULT_BACKOFF, backoffDelay, type BackoffOptions } from "../util/backoff.ts";
import type { Logger } from "../util/log.ts";

/**
 * Hyprland IPC transport.
 *
 * Two sockets: the request socket (one command per connection, used for
 * snapshots and dispatches) and the event socket (persistent subscription).
 * The daemon reconnects the event socket with bounded backoff; a compositor
 * restart looks like a close followed by a new connection.
 */

export const MAX_REQUEST_RESPONSE_BYTES = 16 * 1024 * 1024;
export const MAX_EVENT_LINE_BYTES = 64 * 1024;

export interface HyprlandSocketPaths {
  socketDir: string;
  requestSocket: string;
  eventSocket: string;
}

/**
 * Resolves the per-instance socket directory from the session environment.
 *
 * `HYPRLAND_INSTANCE_SIGNATURE` is treated as an opaque but single path
 * component: it must never contain separators that could escape the hypr dir.
 */
export function resolveHyprlandSocketPaths(
  env: Record<string, string | undefined>,
): HyprlandSocketPaths | null {
  const runtimeDir = env["XDG_RUNTIME_DIR"];
  const signature = env["HYPRLAND_INSTANCE_SIGNATURE"];
  if (runtimeDir === undefined || runtimeDir === "" || !runtimeDir.startsWith("/")) return null;
  if (signature === undefined || signature === "") return null;
  if (!/^[A-Za-z0-9._-]+$/.test(signature) || signature === "." || signature === "..") return null;
  const socketDir = join(runtimeDir, "hypr", signature);
  return {
    socketDir,
    requestSocket: join(socketDir, ".socket.sock"),
    eventSocket: join(socketDir, ".socket2.sock"),
  };
}

export interface HyprlandEvent {
  name: string;
  data: string;
}

/** Parses one `EVENT>>DATA` line; null for malformed lines. */
export function parseHyprlandEvent(line: string): HyprlandEvent | null {
  const index = line.indexOf(">>");
  if (index <= 0) return null;
  const name = line.slice(0, index);
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(name)) return null;
  return { name, data: line.slice(index + 2).slice(0, MAX_EVENT_LINE_BYTES) };
}

export class HyprlandRequestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HyprlandRequestError";
  }
}

export type HyprlandEventListener = (event: HyprlandEvent) => void;
export type HyprlandConnectionListener = (health: HyprlandHealth) => void;

export interface HyprlandIpcOptions {
  paths: HyprlandSocketPaths;
  logger: Logger;
  backoff?: BackoffOptions;
  requestTimeoutMs?: number;
  random?: () => number;
  now?: () => number;
}

function disconnectedHealth(paths: HyprlandSocketPaths | null, lastError: string | null = null): HyprlandHealth {
  return {
    state: "disconnected",
    socketDir: paths?.socketDir ?? null,
    compositorVersion: null,
    lastError,
    lastConnectedAt: null,
    reconnectAttempt: 0,
  };
}

export class HyprlandIpc {
  readonly #paths: HyprlandSocketPaths;
  readonly #logger: Logger;
  readonly #backoff: BackoffOptions;
  readonly #requestTimeoutMs: number;
  readonly #random: () => number;
  readonly #now: () => number;

  readonly #eventListeners = new Set<HyprlandEventListener>();
  readonly #connectionListeners = new Set<HyprlandConnectionListener>();

  #health: HyprlandHealth;
  #socket: Bun.Socket<undefined> | undefined;
  #framer = new LineFramer(MAX_EVENT_LINE_BYTES);
  #decoder = new TextDecoder();
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #stopped = true;
  #attempt = 0;
  #generation = 0;

  constructor(options: HyprlandIpcOptions) {
    this.#paths = options.paths;
    this.#logger = options.logger;
    this.#backoff = options.backoff ?? DEFAULT_BACKOFF;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 2000;
    this.#random = options.random ?? Math.random;
    this.#now = options.now ?? Date.now;
    this.#health = disconnectedHealth(options.paths);
  }

  get health(): HyprlandHealth {
    return { ...this.#health };
  }

  get paths(): HyprlandSocketPaths {
    return this.#paths;
  }

  onEvent(listener: HyprlandEventListener): () => void {
    this.#eventListeners.add(listener);
    return () => this.#eventListeners.delete(listener);
  }

  onConnectionChange(listener: HyprlandConnectionListener): () => void {
    this.#connectionListeners.add(listener);
    return () => this.#connectionListeners.delete(listener);
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#attempt = 0;
    void this.#connect();
  }

  stop(): void {
    this.#stopped = true;
    this.#generation += 1;
    if (this.#reconnectTimer !== undefined) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = undefined;
    }
    this.#socket?.end();
    this.#socket = undefined;
    this.#setHealth(() => disconnectedHealth(this.#paths));
  }

  /** One request on a fresh connection; the server closes when it answered. */
  async request(command: string): Promise<string> {
    if (command.length === 0 || command.length > 8192 || command.includes("\0")) {
      throw new HyprlandRequestError("invalid request command");
    }
    return await new Promise<string>((resolve, reject) => {
      let buffer = "";
      let bytes = 0;
      let settled = false;
      let socket: Bun.Socket<undefined> | undefined;
      const decoder = new TextDecoder();
      const timer = setTimeout(() => {
        finish(new HyprlandRequestError(`request timed out after ${this.#requestTimeoutMs}ms`));
        socket?.terminate();
      }, this.#requestTimeoutMs);
      const finish = (error: Error | null, value?: string): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error !== null) reject(error);
        else resolve(value ?? buffer);
      };
      Bun.connect({
        unix: this.#paths.requestSocket,
        socket: {
          open: (connected) => {
            socket = connected;
            if (settled) {
              connected.terminate();
              return;
            }
            try {
              connected.write(command);
            } catch (error) {
              finish(
                new HyprlandRequestError(
                  `failed to write to Hyprland IPC: ${error instanceof Error ? error.message : String(error)}`,
                ),
              );
            }
          },
          data: (_socket, data) => {
            bytes += data.byteLength;
            if (bytes > MAX_REQUEST_RESPONSE_BYTES) {
              finish(new HyprlandRequestError("request response exceeded the size limit"));
              _socket.terminate();
              return;
            }
            buffer += decoder.decode(data, { stream: true });
          },
          close: () => finish(null),
          error: (_socket, error) => finish(new HyprlandRequestError(error.message)),
        },
      }).catch((error: unknown) => {
        finish(
          new HyprlandRequestError(
            `cannot connect to Hyprland IPC: ${error instanceof Error ? error.message : String(error)}`,
          ),
        );
      });
    });
  }

  async #connect(): Promise<void> {
    if (this.#stopped) return;
    const generation = ++this.#generation;
    this.#setHealth((current) => ({
      ...current,
      state: "connecting",
      lastError: null,
    }));
    try {
      const socket = await Bun.connect({
        unix: this.#paths.eventSocket,
        socket: {
          open: (connected) => {
            if (this.#stopped || generation !== this.#generation) {
              connected.end();
              return;
            }
            this.#socket = connected;
            this.#framer = new LineFramer(MAX_EVENT_LINE_BYTES);
            this.#decoder = new TextDecoder();
            this.#attempt = 0;
            this.#setHealth((current) => ({
              ...current,
              state: "connected",
              reconnectAttempt: 0,
              lastError: null,
              lastConnectedAt: this.#now(),
            }));
            this.#logger.info("subscribed to Hyprland events", {
              eventSocket: this.#paths.eventSocket,
            });
          },
          data: (_socket, data) => this.#onData(generation, data),
          close: () => this.#onClose(generation),
          error: (_socket, error) => this.#onError(generation, error),
        },
      });
      if (this.#stopped || generation !== this.#generation) socket.end();
    } catch (error) {
      if (this.#stopped || generation !== this.#generation) return;
      const message = error instanceof Error ? error.message : String(error);
      this.#logger.warn("Hyprland IPC unavailable", { error: message });
      this.#setHealth((current) => ({
        ...disconnectedHealth(this.#paths),
        lastError: message,
        reconnectAttempt: this.#attempt,
      }));
      this.#scheduleReconnect();
    }
  }

  #onData(generation: number, data: Buffer): void {
    if (generation !== this.#generation) return;
    let lines: string[];
    try {
      lines = this.#framer.push(this.#decoder.decode(data, { stream: true }));
    } catch (error) {
      this.#logger.error("invalid Hyprland event stream", {
        error: error instanceof Error ? error.message : String(error),
      });
      this.#socket?.terminate();
      return;
    }
    for (const line of lines) {
      const event = parseHyprlandEvent(line);
      if (event === null) {
        this.#logger.debug("ignoring malformed Hyprland event line");
        continue;
      }
      for (const listener of this.#eventListeners) {
        try {
          listener(event);
        } catch (error) {
          this.#logger.error("Hyprland event listener failed", {
            event: event.name,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }

  #onClose(generation: number): void {
    if (generation !== this.#generation) return;
    this.#socket = undefined;
    if (this.#stopped) {
      this.#setHealth(() => disconnectedHealth(this.#paths));
      return;
    }
    this.#logger.warn("Hyprland event socket closed");
    this.#setHealth((current) => ({
      ...disconnectedHealth(this.#paths),
      lastError: "Hyprland event socket closed",
      reconnectAttempt: this.#attempt,
      compositorVersion: current.compositorVersion,
    }));
    this.#scheduleReconnect();
  }

  #onError(generation: number, error: Error): void {
    if (generation !== this.#generation) return;
    this.#logger.warn("Hyprland event socket error", { error: error.message });
    this.#setHealth((current) => ({ ...current, lastError: error.message }));
  }

  #scheduleReconnect(): void {
    if (this.#stopped || this.#reconnectTimer !== undefined) return;
    this.#attempt += 1;
    const delay = backoffDelay(this.#attempt, this.#backoff, this.#random);
    this.#setHealth((current) => ({ ...current, reconnectAttempt: this.#attempt }));
    this.#logger.debug("scheduling Hyprland IPC reconnect", {
      attempt: this.#attempt,
      delayMs: delay,
    });
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      void this.#connect();
    }, delay);
  }

  #setHealth(updater: (current: HyprlandHealth) => HyprlandHealth): void {
    const previous = this.#health.state;
    this.#health = HyprlandHealthSchema.parse(updater(this.#health));
    if (this.#health.state !== previous) {
      for (const listener of this.#connectionListeners) {
        try {
          listener({ ...this.#health });
        } catch (error) {
          this.#logger.error("Hyprland connection listener failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
  }
}
