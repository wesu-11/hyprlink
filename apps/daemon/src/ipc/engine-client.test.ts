import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LineFramer,
  PROTOCOL_VERSION,
  decodeEnvelope,
  encodeEnvelope,
  makeEvent,
  makeResult,
  type EngineStatusResult,
} from "@hyprlink/protocol";
import { EngineClient } from "./engine-client.ts";
import { Logger } from "../util/log.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-engine-client-test-"));
  tempDirs.push(dir);
  return dir;
}

async function waitFor(predicate: () => boolean, timeoutMs = 3000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(10);
  }
  throw new Error("condition was not met in time");
}

interface ConnectionData {
  framer: LineFramer;
  decoder: TextDecoder;
}

function startFakeEngine(
  socketPath: string,
  status: EngineStatusResult,
  helloProtocolVersion: number = PROTOCOL_VERSION,
) {
  return Bun.listen<ConnectionData>({
    unix: socketPath,
    socket: {
      open: (socket) => {
        socket.data = { framer: new LineFramer(), decoder: new TextDecoder() };
        socket.write(
          encodeEnvelope(
            makeEvent("engine.hello", {
              protocolVersion: helloProtocolVersion,
              engineVersion: status.engineVersion,
              pid: process.pid,
            }),
          ),
        );
      },
      data: (socket, data) => {
        const frames = socket.data.framer.push(socket.data.decoder.decode(data, { stream: true }));
        for (const frame of frames) {
          const envelope = decodeEnvelope(frame);
          if ("method" in envelope && envelope.method === "engine.status") {
            socket.write(encodeEnvelope(makeResult(envelope.id, status)));
          }
        }
      },
      close: () => {},
      error: () => {},
    },
  });
}

function statusFor(socketPath: string): EngineStatusResult {
  return {
    running: true,
    uptimeMs: 10,
    socketPath,
    engineVersion: "0.1.0",
    protocolVersion: PROTOCOL_VERSION,
    localsend: { protocolVersion: "2.2" },
  };
}

function silentLogger(): Logger {
  return new Logger({ level: "error", sink: () => {} });
}

function fastClient(socketPath: string): EngineClient {
  return new EngineClient({
    socketPath,
    logger: silentLogger(),
    backoff: { initialMs: 10, maxMs: 20, factor: 2, jitterRatio: 0 },
    requestTimeoutMs: 500,
    handshakeTimeoutMs: 500,
  });
}

/** Keeps the failure state visible long enough to assert on it. */
function failingClient(socketPath: string): EngineClient {
  return new EngineClient({
    socketPath,
    logger: silentLogger(),
    backoff: { initialMs: 1000, maxMs: 1000, factor: 2, jitterRatio: 0 },
    requestTimeoutMs: 500,
    handshakeTimeoutMs: 500,
  });
}

describe("EngineClient", () => {
  test("rejects requests before it is connected", async () => {
    const client = new EngineClient({
      socketPath: join(tempDir(), "missing.sock"),
      logger: silentLogger(),
    });
    await expect(client.request("engine.status")).rejects.toThrow(/not connected/);
  });

  test("connects, handshakes and proxies requests", async () => {
    const socketPath = join(tempDir(), "localsend.sock");
    const server = startFakeEngine(socketPath, statusFor(socketPath));
    const client = fastClient(socketPath);
    try {
      client.start();
      await waitFor(() => client.health.state === "connected");
      expect(client.health.lastError).toBeNull();
      expect(client.health.engineVersion).toBe("0.1.0");
      const result = await client.request<EngineStatusResult>("engine.status");
      expect(result.localsend.protocolVersion).toBe("2.2");
      expect(client.status?.engineVersion).toBe("0.1.0");
    } finally {
      client.stop();
      server.stop(true);
    }
  });

  test("does not report connected until the handshake completes", async () => {
    const socketPath = join(tempDir(), "silent.sock");
    // Accepts the connection (and sends hello) but never answers engine.status.
    const server = Bun.listen<ConnectionData>({
      unix: socketPath,
      socket: {
        open: (socket) => {
          socket.data = { framer: new LineFramer(), decoder: new TextDecoder() };
          socket.write(
            encodeEnvelope(
              makeEvent("engine.hello", {
                protocolVersion: PROTOCOL_VERSION,
                engineVersion: "0.1.0",
                pid: process.pid,
              }),
            ),
          );
        },
        data: () => {},
        close: () => {},
        error: () => {},
      },
    });
    const client = failingClient(socketPath);
    try {
      client.start();
      await waitFor(() => (client.health.lastError ?? "").includes("timed out"));
      expect(client.health.state).not.toBe("connected");
      expect(client.status).toBeNull();
    } finally {
      client.stop();
      server.stop(true);
    }
  });

  test("rejects an incompatible engine protocol version", async () => {
    const socketPath = join(tempDir(), "localsend.sock");
    const status = { ...statusFor(socketPath), protocolVersion: 2 };
    const server = startFakeEngine(socketPath, status, 2);
    const client = failingClient(socketPath);
    try {
      client.start();
      await waitFor(() => (client.health.lastError ?? "").includes("protocol"));
      expect(client.health.state).not.toBe("connected");
      expect(client.health.protocolVersion).toBeNull();
      expect(client.status).toBeNull();
    } finally {
      client.stop();
      server.stop(true);
    }
  });

  test("reconnect uses the new connection's handshake state", async () => {
    const socketPath = join(tempDir(), "localsend.sock");
    const first = startFakeEngine(socketPath, statusFor(socketPath));
    const client = fastClient(socketPath);
    try {
      client.start();
      await waitFor(() => client.health.state === "connected");
      expect(client.health.engineVersion).toBe("0.1.0");
      first.stop(true);
      await waitFor(() => client.health.state !== "connected");
      expect(client.health.protocolVersion).toBeNull();
      expect(client.status).toBeNull();
      const second = startFakeEngine(socketPath, {
        ...statusFor(socketPath),
        engineVersion: "0.2.0",
      });
      try {
        await waitFor(() => client.health.state === "connected");
        // The new generation's handshake wins; no state leaks from the old link.
        expect(client.health.engineVersion).toBe("0.2.0");
        expect(client.health.protocolVersion).toBe(PROTOCOL_VERSION);
      } finally {
        second.stop(true);
      }
    } finally {
      client.stop();
    }
  });
});
