import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DaemonMethods,
  LineFramer,
  PROTOCOL_VERSION,
  decodeEnvelope,
  encodeEnvelope,
  makeRequest,
  type DaemonCapabilities,
  type DaemonStatusResult,
  type EngineGetStatusResult,
} from "@hyprlink/protocol";
import { DaemonIpcServer } from "./daemon-server.ts";
import { Logger } from "../util/log.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-ipc-test-"));
  tempDirs.push(dir);
  return dir;
}

/** Sends one raw frame and resolves with the first response frame. */
function exchange(socketPath: string, frame: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const framer = new LineFramer();
    const decoder = new TextDecoder();
    let client: Bun.Socket<undefined> | undefined;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: Error, value?: string): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      client?.end();
      if (error !== undefined) reject(error);
      else resolve(value ?? "");
    };
    timer = setTimeout(() => finish(new Error("timed out")), 2000);
    Bun.connect({
      unix: socketPath,
      socket: {
        open: (socket) => {
          client = socket;
          socket.write(frame);
        },
        data: (_socket, data) => {
          const frames = framer.push(decoder.decode(data, { stream: true }));
          const first = frames[0];
          if (first !== undefined) finish(undefined, first);
        },
        close: () => finish(new Error("connection closed")),
        error: (_socket, error) => finish(error),
      },
    }).catch((error: unknown) => finish(error instanceof Error ? error : new Error(String(error))));
  });
}

function makeServer(socketPath: string): DaemonIpcServer {
  const logger = new Logger({ level: "error", sink: () => {} });
  const status = (): DaemonStatusResult => ({
    daemonVersion: "0.1.0",
    protocolVersion: PROTOCOL_VERSION,
    pid: process.pid,
    uptimeMs: 5,
    socketPath,
    session: { runtimeDir: join(socketPath, "..", ".."), wayland: false, hyprland: false },
    engine: {
      state: "disconnected",
      socketPath: join(socketPath, "..", "localsend.sock"),
      engineVersion: null,
      protocolVersion: null,
      lastError: null,
      lastConnectedAt: null,
      reconnectAttempt: 0,
    },
  });
  const capabilities = (): DaemonCapabilities => ({
    phoneApi: false,
    hyprland: false,
    localsend: false,
    quickshellIpc: true,
    input: false,
    clipboard: false,
    screenshot: false,
  });
  const engineStatus = (): EngineGetStatusResult => ({ health: status().engine, status: null });
  return new DaemonIpcServer({ socketPath, logger, status, capabilities, engineStatus });
}

async function startServer(options: { parentMode?: number } = {}): Promise<{
  server: DaemonIpcServer;
  socketPath: string;
}> {
  const dir = tempDir();
  const runtimeDir = join(dir, "hyprlink");
  const socketPath = join(runtimeDir, "daemon.sock");
  if (options.parentMode !== undefined) {
    mkdirSync(runtimeDir, { recursive: true });
    chmodSync(runtimeDir, options.parentMode);
  }
  const server = makeServer(socketPath);
  await server.start();
  return { server, socketPath };
}

describe("DaemonIpcServer", () => {
  test("answers system.getStatus and enforces socket permissions", async () => {
    const { server, socketPath } = await startServer();
    try {
      const mode = statSync(socketPath).mode & 0o777;
      expect(mode).toBe(0o600);
      const dirMode = statSync(join(socketPath, "..")).mode & 0o777;
      expect(dirMode).toBe(0o700);

      const request = makeRequest("req-1", DaemonMethods.SystemGetStatus);
      const envelope = decodeEnvelope(await exchange(socketPath, encodeEnvelope(request)));
      expect("ok" in envelope && envelope.ok).toBe(true);
      if ("ok" in envelope && envelope.ok) {
        const result = envelope.result as DaemonStatusResult;
        expect(result.daemonVersion).toBe("0.1.0");
        expect(result.socketPath).toBe(socketPath);
      }
    } finally {
      await server.stop();
    }
  });

  test("answers system.getCapabilities and engine.getStatus", async () => {
    const { server, socketPath } = await startServer();
    try {
      for (const method of [DaemonMethods.SystemGetCapabilities, DaemonMethods.EngineGetStatus]) {
        const envelope = decodeEnvelope(
          await exchange(socketPath, encodeEnvelope(makeRequest("req-x", method))),
        );
        expect("ok" in envelope && envelope.ok).toBe(true);
      }
    } finally {
      await server.stop();
    }
  });

  test("rejects unknown methods and unexpected parameters", async () => {
    const { server, socketPath } = await startServer();
    try {
      const unknown = decodeEnvelope(
        await exchange(socketPath, encodeEnvelope(makeRequest("req-2", "system.noSuchMethod"))),
      );
      expect("ok" in unknown && unknown.ok).toBe(false);
      if ("ok" in unknown && !unknown.ok) expect(unknown.error.code).toBe("METHOD_NOT_FOUND");

      const withParams = decodeEnvelope(
        await exchange(
          socketPath,
          encodeEnvelope(makeRequest("req-3", DaemonMethods.SystemGetStatus, { extra: true })),
        ),
      );
      expect("ok" in withParams && withParams.ok).toBe(false);
      if ("ok" in withParams && !withParams.ok) expect(withParams.error.code).toBe("BAD_REQUEST");
    } finally {
      await server.stop();
    }
  });

  test("rejects unsupported protocol versions and malformed frames", async () => {
    const { server, socketPath } = await startServer();
    try {
      const versionMismatch = decodeEnvelope(
        await exchange(socketPath, '{"v":2,"id":"req-4","method":"system.getStatus","params":{}}\n'),
      );
      expect("ok" in versionMismatch && versionMismatch.ok).toBe(false);
      if ("ok" in versionMismatch && !versionMismatch.ok) {
        expect(versionMismatch.error.code).toBe("VERSION_MISMATCH");
        expect(versionMismatch.id).toBe("req-4");
      }

      const malformed = decodeEnvelope(await exchange(socketPath, "not json\n"));
      expect("ok" in malformed && malformed.ok).toBe(false);
      if ("ok" in malformed && !malformed.ok) expect(malformed.error.code).toBe("BAD_REQUEST");
    } finally {
      await server.stop();
    }
  });

  test("creates a missing socket directory with owner-only permissions", async () => {
    const { server, socketPath } = await startServer();
    try {
      expect(statSync(join(socketPath, "..")).mode & 0o777).toBe(0o700);
    } finally {
      await server.stop();
    }
  });

  test("never chmods an existing shared parent directory", async () => {
    const { server, socketPath } = await startServer({ parentMode: 0o755 });
    try {
      expect(statSync(join(socketPath, "..")).mode & 0o777).toBe(0o755);
      expect(statSync(socketPath).mode & 0o777).toBe(0o600);
    } finally {
      await server.stop();
    }
  });

  test("stop() after a failed start leaves the owner's socket in place", async () => {
    const { server: owner, socketPath } = await startServer();
    const intruder = makeServer(socketPath);
    try {
      await expect(intruder.start()).rejects.toThrow(/already listening/);
      await intruder.stop();
      expect(statSync(socketPath).isSocket()).toBe(true);
      const envelope = decodeEnvelope(
        await exchange(socketPath, encodeEnvelope(makeRequest("req-owner", DaemonMethods.SystemGetStatus))),
      );
      expect("ok" in envelope && envelope.ok).toBe(true);
    } finally {
      await owner.stop();
    }
  });

  test("stop() without start() is a no-op", async () => {
    const { server: owner, socketPath } = await startServer();
    const idle = makeServer(socketPath);
    try {
      await idle.stop();
      expect(statSync(socketPath).isSocket()).toBe(true);
    } finally {
      await owner.stop();
    }
  });

  test("removes its socket on stop", async () => {
    const { server, socketPath } = await startServer();
    await server.stop();
    expect(() => statSync(socketPath)).toThrow();
  });
});
