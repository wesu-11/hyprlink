import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import {
  DaemonCapabilitiesSchema,
  DaemonMethods,
  DaemonStatusResultSchema,
  EngineGetStatusResultSchema,
  LineFramer,
  ProtocolError,
  decodeEnvelope,
  encodeEnvelope,
  makeError,
  makeResult,
  type DaemonCapabilities,
  type DaemonStatusResult,
  type EngineGetStatusResult,
  type RequestEnvelope,
  type ResponseEnvelope,
} from "@hyprlink/protocol";
import type { Logger } from "../util/log.ts";

export interface DaemonIpcServerOptions {
  socketPath: string;
  logger: Logger;
  status: () => DaemonStatusResult;
  capabilities: () => DaemonCapabilities;
  engineStatus: () => EngineGetStatusResult;
}

interface ClientData {
  framer: LineFramer;
  decoder: TextDecoder;
}

const CONNECT_PROBE_TIMEOUT_MS = 500;

/**
 * Unix-domain socket server for local HyprLink clients (CLI now, Quickshell in
 * a later phase). Newline-delimited JSON, versioned envelopes, one request at a
 * time per connection, bounded frames.
 */
export class DaemonIpcServer {
  readonly #options: DaemonIpcServerOptions;
  #server: Bun.UnixSocketListener<ClientData> | undefined;
  /** True only when this instance successfully bound the socket path. */
  #ownsSocket = false;

  constructor(options: DaemonIpcServerOptions) {
    this.#options = options;
  }

  get socketPath(): string {
    return this.#options.socketPath;
  }

  async start(): Promise<void> {
    if (this.#server !== undefined) return;
    if (!isAbsolute(this.#options.socketPath)) {
      throw new Error(`socket path must be absolute: ${this.#options.socketPath}`);
    }
    // Only create a missing parent with owner-only permissions. An existing
    // directory may be shared (e.g. /tmp via a --socket override): never chmod it.
    const parent = dirname(this.#options.socketPath);
    if (!existsSync(parent)) {
      mkdirSync(parent, { recursive: true, mode: 0o700 });
    }
    if (!lstatSync(parent).isDirectory()) {
      throw new Error(`${parent} exists but is not a directory`);
    }
    await this.#prepareSocketPath();
    const logger = this.#options.logger;
    this.#server = Bun.listen<ClientData>({
      unix: this.#options.socketPath,
      socket: {
        open: (socket) => {
          socket.data = { framer: new LineFramer(), decoder: new TextDecoder() };
        },
        data: (socket, data) => {
          this.#onData(socket, data);
        },
        close: () => {},
        error: (_socket, error) => {
          logger.warn("client socket error", { error: error.message });
        },
      },
    });
    try {
      chmodSync(this.#options.socketPath, 0o600);
    } catch (error) {
      // Do not leave a half-started listener behind.
      this.#server.stop(true);
      this.#server = undefined;
      try {
        unlinkSync(this.#options.socketPath);
      } catch {
        // already gone
      }
      throw error;
    }
    logger.info("daemon IPC listening", { socketPath: this.#options.socketPath });
    this.#ownsSocket = true;
  }

  async stop(): Promise<void> {
    const server = this.#server;
    this.#server = undefined;
    if (server !== undefined) server.stop(true);
    // Never unlink a socket this instance did not bind (e.g. another
    // hyprlinkd owns it, or start() was never called).
    if (!this.#ownsSocket) return;
    this.#ownsSocket = false;
    try {
      unlinkSync(this.#options.socketPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  #onData(socket: Bun.Socket<ClientData>, data: Buffer): void {
    let frames: string[];
    try {
      const text = socket.data.decoder.decode(data, { stream: true });
      frames = socket.data.framer.push(text);
    } catch (error) {
      if (error instanceof ProtocolError) {
        this.#send(socket, makeError("unknown", error.code, error.message));
        socket.terminate();
        return;
      }
      this.#options.logger.error("failed to decode client data", { error: String(error) });
      socket.terminate();
      return;
    }

    for (const frame of frames) {
      let response: ResponseEnvelope;
      try {
        const envelope = decodeEnvelope(frame);
        if ("method" in envelope) {
          response = this.#handleRequest(envelope);
        } else {
          response = makeError(
            "id" in envelope ? envelope.id : "unknown",
            "BAD_REQUEST",
            "clients may only send request envelopes",
          );
        }
      } catch (error) {
        if (error instanceof ProtocolError) {
          response = makeError(error.requestId ?? "unknown", error.code, error.message);
        } else {
          this.#options.logger.error("client request failed", { error: String(error) });
          response = makeError("unknown", "INTERNAL", "internal error");
        }
      }
      this.#send(socket, response);
    }
  }

  #send(socket: Bun.Socket<ClientData>, response: ResponseEnvelope): void {
    try {
      socket.write(encodeEnvelope(response));
    } catch (error) {
      this.#options.logger.error("failed to write client response", { error: String(error) });
    }
  }

  #handleRequest(request: RequestEnvelope): ResponseEnvelope {
    const { id, method } = request;
    if (Object.keys(request.params).length > 0) {
      return makeError(id, "BAD_REQUEST", `${method} takes no parameters`);
    }
    switch (method) {
      case DaemonMethods.SystemGetStatus: {
        const parsed = DaemonStatusResultSchema.safeParse(this.#options.status());
        return parsed.success
          ? makeResult(id, parsed.data)
          : makeError(id, "INTERNAL", "invalid daemon status payload");
      }
      case DaemonMethods.SystemGetCapabilities: {
        const parsed = DaemonCapabilitiesSchema.safeParse(this.#options.capabilities());
        return parsed.success
          ? makeResult(id, parsed.data)
          : makeError(id, "INTERNAL", "invalid capabilities payload");
      }
      case DaemonMethods.EngineGetStatus: {
        const parsed = EngineGetStatusResultSchema.safeParse(this.#options.engineStatus());
        return parsed.success
          ? makeResult(id, parsed.data)
          : makeError(id, "INTERNAL", "invalid engine status payload");
      }
      default:
        return makeError(id, "METHOD_NOT_FOUND", `unknown method: ${method}`);
    }
  }

  /**
   * Refuses to steal a live socket. A leftover socket file from a crashed
   * daemon is removed; a socket that still accepts connections is an error.
   */
  async #prepareSocketPath(): Promise<void> {
    const path = this.#options.socketPath;
    if (!existsSync(path)) return;
    const stat = lstatSync(path);
    if (!stat.isSocket()) {
      throw new Error(`${path} exists but is not a Unix socket`);
    }
    if (await this.#socketInUse(path)) {
      throw new Error(`another hyprlinkd is already listening at ${path}`);
    }
    unlinkSync(path);
    this.#options.logger.warn("removed stale daemon socket", { socketPath: path });
  }

  async #socketInUse(path: string): Promise<boolean> {
    const probe = (async (): Promise<boolean> => {
      try {
        const socket = await Bun.connect({
          unix: path,
          socket: {
            data: () => {},
            error: () => {},
          },
        });
        socket.end();
        return true;
      } catch {
        return false;
      }
    })();
    const timeout = Bun.sleep(CONNECT_PROBE_TIMEOUT_MS).then(() => "timeout" as const);
    const result = await Promise.race([probe, timeout]);
    if (result === "timeout") {
      // Do not unlink a socket that might belong to a live process.
      throw new Error(`${path} did not answer within ${CONNECT_PROBE_TIMEOUT_MS}ms`);
    }
    return result;
  }
}
