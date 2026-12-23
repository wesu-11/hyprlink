import {
  EngineEvents,
  EngineHealthSchema,
  EngineHelloEventSchema,
  EngineMethods,
  EngineStatusResultSchema,
  LineFramer,
  PROTOCOL_VERSION,
  decodeEnvelope,
  disconnectedHealth,
  encodeEnvelope,
  makeRequest,
  type EngineHealth,
  type EngineStatusResult,
} from "@hyprlink/protocol";
import { DEFAULT_BACKOFF, backoffDelay, type BackoffOptions } from "../util/backoff.ts";
import type { Logger } from "../util/log.ts";

export class EngineUnavailableError extends Error {
  constructor(message = "LocalSend engine is not connected") {
    super(message);
    this.name = "EngineUnavailableError";
  }
}

export interface EngineClientOptions {
  socketPath: string;
  logger: Logger;
  backoff?: BackoffOptions;
  requestTimeoutMs?: number;
  /** Bound on the version/status handshake before the link is rejected. */
  handshakeTimeoutMs?: number;
  random?: () => number;
  now?: () => number;
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/**
 * Supervises the daemon's connection to the LocalSend engine socket.
 *
 * The daemon never starts the engine (systemd owns it): it connects,
 * completes a versioned handshake and reconnects with bounded backoff,
 * exposing health to the status API. The link is reported as `connected`
 * only after the handshake succeeded; commands are accepted only then.
 */
export class EngineClient {
  readonly #socketPath: string;
  readonly #logger: Logger;
  readonly #backoff: BackoffOptions;
  readonly #requestTimeoutMs: number;
  readonly #handshakeTimeoutMs: number;
  readonly #random: () => number;
  readonly #now: () => number;

  readonly #pending = new Map<string, PendingRequest>();

  #health: EngineHealth;
  #lastStatus: EngineStatusResult | null = null;
  #socket: Bun.Socket<undefined> | undefined;
  #framer = new LineFramer();
  #decoder = new TextDecoder();
  #reconnectTimer: ReturnType<typeof setTimeout> | undefined;
  #stopped = true;
  #attempt = 0;
  #generation = 0;
  #requestCounter = 0;

  constructor(options: EngineClientOptions) {
    this.#socketPath = options.socketPath;
    this.#logger = options.logger;
    this.#backoff = options.backoff ?? DEFAULT_BACKOFF;
    this.#requestTimeoutMs = options.requestTimeoutMs ?? 5000;
    this.#handshakeTimeoutMs = options.handshakeTimeoutMs ?? 3000;
    this.#random = options.random ?? Math.random;
    this.#now = options.now ?? Date.now;
    this.#health = disconnectedHealth(options.socketPath);
  }

  get health(): EngineHealth {
    return { ...this.#health };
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
    this.#lastStatus = null;
    this.#rejectPending(new EngineUnavailableError("engine client stopped"));
    this.#setHealth(() => disconnectedHealth(this.#socketPath));
  }

  /**
   * Sends one request to the engine. Rejects instead of queueing when the
   * engine is unavailable: callers must see the failure.
   */
  request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    if (this.#health.state !== "connected") {
      return Promise.reject(new EngineUnavailableError());
    }
    return this.#dispatch(method, params, this.#requestTimeoutMs) as Promise<T>;
  }

  /** Last known engine status, or null while unavailable. */
  get status(): EngineStatusResult | null {
    return this.#lastStatus;
  }

  async #connect(): Promise<void> {
    if (this.#stopped) return;
    const generation = ++this.#generation;
    this.#setHealth((current) => ({
      ...current,
      state: "connecting",
      engineVersion: null,
      protocolVersion: null,
      lastError: null,
    }));
    try {
      const socket = await Bun.connect({
        unix: this.#socketPath,
        socket: {
          data: (_socket, data) => this.#onData(generation, data),
          close: (_socket, error) => this.#onClose(generation, error),
          error: (_socket, error) => this.#onError(generation, error),
        },
      });
      if (this.#stopped || generation !== this.#generation) {
        socket.end();
        return;
      }
      this.#socket = socket;
      this.#framer = new LineFramer();
      this.#decoder = new TextDecoder();
      await this.#handshake(generation);
    } catch (error) {
      if (this.#stopped || generation !== this.#generation) return;
      const message = error instanceof Error ? error.message : String(error);
      this.#logger.warn("LocalSend engine unavailable", { error: message });
      this.#setHealth((current) => ({
        ...current,
        state: "disconnected",
        // A protocol error recorded during this attempt is more actionable
        // than the generic "connection closed" that follows it.
        lastError: current.lastError ?? message,
      }));
      this.#socket?.terminate();
      this.#socket = undefined;
      this.#scheduleReconnect();
    }
  }

  /**
   * Completes the version handshake before the link counts as connected:
   * the engine must answer `engine.status` with a valid payload speaking the
   * daemon's IPC protocol version.
   */
  async #handshake(generation: number): Promise<void> {
    const status = await this.#dispatch(EngineMethods.Status, {}, this.#handshakeTimeoutMs);
    if (generation !== this.#generation || this.#socket === undefined) return;
    const parsed = EngineStatusResultSchema.safeParse(status);
    if (!parsed.success) {
      throw new EngineUnavailableError("engine status payload failed validation");
    }
    if (parsed.data.protocolVersion !== PROTOCOL_VERSION) {
      throw new EngineUnavailableError(
        `engine speaks IPC protocol v${parsed.data.protocolVersion}, daemon requires v${PROTOCOL_VERSION}`,
      );
    }
    this.#lastStatus = parsed.data;
    this.#attempt = 0;
    this.#setHealth((current) => ({
      ...current,
      state: "connected",
      reconnectAttempt: 0,
      lastError: null,
      lastConnectedAt: this.#now(),
      engineVersion: parsed.data.engineVersion,
      protocolVersion: parsed.data.protocolVersion,
    }));
    this.#logger.info("connected to LocalSend engine", { socketPath: this.#socketPath });
  }

  #dispatch(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    const socket = this.#socket;
    if (socket === undefined) {
      return Promise.reject(new EngineUnavailableError());
    }
    const id = `daemon-${process.pid}-${++this.#requestCounter}`;
    const frame = encodeEnvelope(makeRequest(id, method, params));
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new EngineUnavailableError(`engine request timed out: ${method}`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      if (socket.write(frame) < 0) {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(new EngineUnavailableError("engine socket is closed"));
      }
    });
  }

  #onData(generation: number, data: Buffer): void {
    // A late frame from a previous connection must not touch the current
    // connection's framer or health state.
    if (generation !== this.#generation) return;
    let frames: string[];
    try {
      frames = this.#framer.push(this.#decoder.decode(data, { stream: true }));
    } catch (error) {
      this.#logger.error("invalid frame from engine", { error: String(error) });
      this.#recordProtocolError(error);
      return;
    }
    for (const frame of frames) {
      let envelope;
      try {
        envelope = decodeEnvelope(frame);
      } catch (error) {
        this.#logger.error("invalid envelope from engine", { error: String(error) });
        this.#recordProtocolError(error);
        return;
      }
      if ("event" in envelope) {
        this.#onEvent(envelope.event, envelope.data);
      } else if ("ok" in envelope) {
        this.#onResponse(envelope.id, envelope.ok, envelope.ok ? envelope.result : envelope.error);
      } else {
        this.#logger.error("engine sent a request envelope; closing link");
        this.#socket?.terminate();
        return;
      }
    }
  }

  #recordProtocolError(error: unknown): void {
    this.#setHealth((current) => ({
      ...current,
      lastError: error instanceof Error ? error.message : String(error),
    }));
    this.#socket?.terminate();
  }

  #onEvent(event: string, data: Record<string, unknown>): void {
    if (event !== EngineEvents.Hello) return;
    const parsed = EngineHelloEventSchema.safeParse(data);
    if (!parsed.success) {
      this.#recordProtocolError(new EngineUnavailableError("invalid engine.hello event"));
      return;
    }
    if (parsed.data.protocolVersion !== PROTOCOL_VERSION) {
      this.#recordProtocolError(
        new EngineUnavailableError(
          `engine speaks IPC protocol v${parsed.data.protocolVersion}, daemon requires v${PROTOCOL_VERSION}`,
        ),
      );
      return;
    }
    this.#setHealth((current) => ({
      ...current,
      engineVersion: parsed.data.engineVersion,
      protocolVersion: parsed.data.protocolVersion,
    }));
  }

  #onResponse(id: string, ok: boolean, payload: unknown): void {
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    this.#pending.delete(id);
    clearTimeout(pending.timer);
    if (ok) {
      pending.resolve(payload);
    } else {
      const error = payload as { code?: unknown; message?: unknown };
      pending.reject(
        new Error(
          `engine error ${typeof error.code === "string" ? error.code : "UNKNOWN"}: ${
            typeof error.message === "string" ? error.message : "request failed"
          }`,
        ),
      );
    }
  }

  #onClose(generation: number, error?: Error): void {
    if (generation !== this.#generation) return;
    this.#socket = undefined;
    this.#lastStatus = null;
    this.#rejectPending(new EngineUnavailableError("engine connection closed"));
    if (this.#stopped) {
      this.#setHealth(() => disconnectedHealth(this.#socketPath));
      return;
    }
    const message = error?.message;
    this.#logger.warn("LocalSend engine connection closed", {
      error: message ?? "connection closed",
    });
    this.#setHealth((current) => ({
      ...disconnectedHealth(this.#socketPath),
      lastError: message ?? current.lastError,
    }));
    this.#scheduleReconnect();
  }

  #onError(generation: number, error: Error): void {
    if (generation !== this.#generation) return;
    this.#logger.warn("LocalSend engine socket error", { error: error.message });
    this.#setHealth((current) => ({ ...current, lastError: error.message }));
  }

  #scheduleReconnect(): void {
    if (this.#stopped || this.#reconnectTimer !== undefined) return;
    this.#attempt += 1;
    const delay = backoffDelay(this.#attempt, this.#backoff, this.#random);
    this.#setHealth((current) => ({ ...current, reconnectAttempt: this.#attempt }));
    this.#logger.debug("scheduling engine reconnect", { attempt: this.#attempt, delayMs: delay });
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = undefined;
      void this.#connect();
    }, delay);
  }

  #rejectPending(error: Error): void {
    for (const [id, pending] of this.#pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
      this.#pending.delete(id);
    }
  }

  #setHealth(updater: (current: EngineHealth) => EngineHealth): void {
    this.#health = EngineHealthSchema.parse(updater(this.#health));
  }
}
