import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  LineFramer,
  decodeEnvelope,
  encodeEnvelope,
  makeRequest,
  type Envelope,
} from "@hyprlink/protocol";
import { repoRoot } from "../fixtures/run.ts";

/**
 * Cross-language check: the real Bun daemon speaks the versioned IPC to the
 * real Rust engine, projects its snapshot, and recovers after an engine
 * restart. Runs whenever a Rust toolchain is available: the CI Bun job
 * provisions Cargo explicitly (see .github/workflows/ci.yml), so this test
 * is part of the CI gate instead of depending on whatever the runner image
 * happens to ship. Locally it is skipped only when `cargo` is absent.
 *
 * Engine and daemon stderr are captured (bounded tails) and included in
 * failure messages, so a startup/handoff failure shows its actual cause
 * instead of a bare timeout.
 *
 * It starts short-lived LocalSend listeners on an ephemeral TCP port in a
 * temporary directory. Nothing system-wide is installed or changed.
 */

const hasCargo = Bun.which("cargo") !== null;
const testIf = hasCargo ? test : test.skip;

const tempDirs: string[] = [];
const processes: Bun.Subprocess[] = [];
const stderrTails = new Map<Bun.Subprocess, string>();
const STDERR_TAIL_LIMIT = 8000;

/** Drains a child process's stderr into a bounded tail for diagnostics. */
function captureStderr(proc: Bun.Subprocess, label: string): void {
  stderrTails.set(proc, `${label} stderr:\n`);
  const stream = proc.stderr as unknown as ReadableStream<Uint8Array> | null;
  if (stream === null || typeof stream?.getReader !== "function") return;
  void (async () => {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const current = stderrTails.get(proc) ?? `${label} stderr:\n`;
        stderrTails.set(proc, (current + decoder.decode(value, { stream: true })).slice(-STDERR_TAIL_LIMIT));
      }
    } catch {
      // Stream torn down with the process.
    }
  })();
}

function stderrDiagnostics(): string {
  const tails = [...stderrTails.values()].map((tail) => tail.trim()).filter((tail) => tail !== "");
  return tails.length > 0 ? tails.join("\n") : "(no process stderr captured)";
}

afterEach(() => {
  for (const proc of processes.splice(0)) {
    try {
      proc.kill("SIGKILL");
    } catch {
      // already exited
    }
  }
  stderrTails.clear();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Builds the engine binary, surfacing the compiler output on failure. */
function buildEngine(): void {
  const build = Bun.spawnSync({
    cmd: ["cargo", "build", "-p", "hyprlink-ls-engine"],
    cwd: repoRoot,
    stdout: "ignore",
    stderr: "pipe",
  });
  if (build.exitCode !== 0) {
    throw new Error(
      `cargo build failed (${build.exitCode}):\n${new TextDecoder().decode(build.stderr)}`,
    );
  }
}

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-engine-bridge-"));
  tempDirs.push(dir);
  return dir;
}

async function waitForFile(
  path: string,
  timeoutMs = 10000,
  proc?: Bun.Subprocess,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    if (proc !== undefined && proc.exitCode !== null) {
      throw new Error(
        `${path} did not appear: process exited with code ${proc.exitCode}\n${stderrDiagnostics()}`,
      );
    }
    await Bun.sleep(20);
  }
  throw new Error(`${path} did not appear in time\n${stderrDiagnostics()}`);
}

function freePort(): number {
  const server = Bun.listen({
    hostname: "127.0.0.1",
    port: 0,
    socket: { data: () => {}, open: () => {} },
  });
  const port = server.port;
  server.stop(true);
  return port;
}

interface Waiter {
  predicate: (envelope: Envelope) => boolean;
  resolve: (envelope: Envelope) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

/** Persistent newline-delimited JSON client for the daemon socket. */
class DaemonConnection {
  readonly #socket: Bun.Socket<undefined>;
  readonly #framer = new LineFramer();
  readonly #decoder = new TextDecoder();
  readonly #queue: Envelope[] = [];
  readonly #waiters: Waiter[] = [];
  #counter = 0;

  private constructor(socket: Bun.Socket<undefined>) {
    this.#socket = socket;
  }

  static async connect(path: string): Promise<DaemonConnection> {
    let connection: DaemonConnection | undefined;
    const socket = await Bun.connect({
      unix: path,
      socket: {
        data: (_socket, data) => {
          if (connection === undefined) return;
          connection.#onData(data);
        },
        close: () => {},
        error: () => {},
      },
    });
    connection = new DaemonConnection(socket);
    return connection;
  }

  #onData(data: Buffer): void {
    for (const frame of this.#framer.push(this.#decoder.decode(data, { stream: true }))) {
      const envelope = decodeEnvelope(frame);
      const waiter = this.#waiters.find((candidate) => candidate.predicate(envelope));
      if (waiter !== undefined) {
        this.#waiters.splice(this.#waiters.indexOf(waiter), 1);
        clearTimeout(waiter.timer);
        waiter.resolve(envelope);
      } else {
        this.#queue.push(envelope);
      }
    }
  }

  send(method: string, params: Record<string, unknown> = {}): string {
    const id = `bridge-${++this.#counter}`;
    this.#socket.write(encodeEnvelope(makeRequest(id, method, params)));
    return id;
  }

  waitFor(predicate: (envelope: Envelope) => boolean, timeoutMs = 15000, label = "frame"): Promise<Envelope> {
    const queued = this.#queue.findIndex(predicate);
    if (queued !== -1) {
      return Promise.resolve(this.#queue.splice(queued, 1)[0]!);
    }
    return new Promise<Envelope>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#waiters.splice(
          this.#waiters.findIndex((waiter) => waiter.timer === timer),
          1,
        );
        reject(
          new Error(
            "expected daemon frame did not arrive: " +
              label +
              "\n" +
              stderrDiagnostics(),
          ),
        );
      }, timeoutMs);
      this.#waiters.push({ predicate, resolve, reject, timer });
    });
  }

  close(): void {
    this.#socket.end();
  }

  /** Drops frames received so far, so a later wait only sees new ones. */
  clearQueue(): void {
    this.#queue.length = 0;
  }
}

function spawnEngine(options: {
  runtime: string;
  dir: string;
  port: number;
}): Bun.Subprocess {
  const binary = join(repoRoot, "target/debug/hyprlink-ls-engine");
  const proc = Bun.spawn({
    cmd: [binary],
    env: {
      ...process.env,
      XDG_RUNTIME_DIR: options.runtime,
      HYPRLINK_LOCALSEND_PORT: String(options.port),
      HYPRLINK_LOCALSEND_MULTICAST_PORT: "0",
      HYPRLINK_LOCALSEND_STATE_DIR: join(options.dir, "engine-state"),
      HYPRLINK_RECEIVE_DIR: join(options.dir, "receive"),
      HYPRLINK_DEVICE_EXPIRY_SECS: "60",
      HYPRLINK_OFFER_TIMEOUT_SECS: "5",
      HYPRLINK_LOG_LEVEL: "warn",
    },
    stdout: "ignore",
    stderr: "pipe",
  });
  processes.push(proc);
  captureStderr(proc, "engine");
  return proc;
}

function spawnDaemon(options: {
  runtime: string;
  dir: string;
  engineSocket: string;
  daemonSocket: string;
  configPath: string;
}): Bun.Subprocess {
  const proc = Bun.spawn({
    cmd: [
      process.execPath,
      join(repoRoot, "apps/daemon/src/main.ts"),
      "--socket",
      options.daemonSocket,
      "--engine-socket",
      options.engineSocket,
      "--config",
      options.configPath,
      "--log-level",
      "warn",
    ],
    env: {
      ...process.env,
      XDG_RUNTIME_DIR: options.runtime,
      XDG_CONFIG_HOME: join(options.dir, "config"),
      XDG_DATA_HOME: join(options.dir, "data"),
      XDG_CACHE_HOME: join(options.dir, "cache"),
      XDG_STATE_HOME: join(options.dir, "state"),
    },
    stdout: "ignore",
    stderr: "pipe",
  });
  processes.push(proc);
  captureStderr(proc, "daemon");
  return proc;
}

describe("daemon <-> Rust engine", () => {
  testIf(
    "connects, projects the snapshot and recovers after an engine restart",
    async () => {
      buildEngine();

      const dir = tempDir();
      const runtime = join(dir, "run");
      mkdirSync(runtime, { recursive: true });
      const engineSocket = join(runtime, "hyprlink", "localsend.sock");
      const daemonSocket = join(runtime, "hyprlink", "daemon.sock");
      const configPath = join(dir, "config.toml");
      writeFileSync(configPath, "");

      const port = freePort();
      let engine = spawnEngine({ runtime, dir, port });
      await waitForFile(engineSocket, 15000, engine);

      const daemon = spawnDaemon({
        runtime,
        dir,
        engineSocket,
        daemonSocket,
        configPath,
      });
      await waitForFile(daemonSocket, 15000, daemon);

      const client = await DaemonConnection.connect(daemonSocket);
      try {
        const registerId = client.send("client.register", { role: "desktop-ui" });
        await client.waitFor((envelope) => "id" in envelope && envelope.id === registerId && "ok" in envelope);

        const connected = await client.waitFor(
          (envelope) =>
            "event" in envelope &&
            envelope.event === "state.snapshot" &&
            envelope.data["engine"] !== undefined &&
            (envelope.data["engine"] as { state?: string }).state === "connected" &&
            envelope.data["status"] !== null,
          20000,
          "connected snapshot",
        );
        if (!("event" in connected)) throw new Error("expected an event");
        const snapshot = connected.data as unknown as {
          status: { listener: { state: string }; fingerprint: string; alias: string };
          revision: number;
        };
        expect(snapshot.status.listener.state).toBe("listening");
        expect(snapshot.status.fingerprint).toMatch(/^[0-9A-F]{64}$/);
        expect(snapshot.status.alias).toContain("HyprLink");
        expect(snapshot.revision).toBeGreaterThanOrEqual(0);
        const firstFingerprint = snapshot.status.fingerprint;

        // Kill the engine: the daemon must report the loss, not hang.
        client.clearQueue();
        engine.kill("SIGTERM");
        await engine.exited;
        await client.waitFor(
          (envelope) =>
            "event" in envelope &&
            envelope.event === "localsend.engine.status" &&
            (envelope.data["engine"] as { state?: string } | undefined)?.state === "disconnected",
          20000,
          "engine disconnected",
        );
        // Drop anything queued before the restart, so the next wait can only
        // be satisfied by the new engine's connection.
        client.clearQueue();

        // Restart it on a fresh port: the daemon reconnects and resynchronizes.
        engine = spawnEngine({ runtime, dir, port: freePort() });
        await client.waitFor(
          (envelope) =>
            "event" in envelope &&
            envelope.event === "localsend.engine.status" &&
            (envelope.data["engine"] as { state?: string } | undefined)?.state === "connected",
          30000,
          "engine reconnected",
        );

        const statusId = client.send("localsend.getStatus");
        const status = await client.waitFor(
          (envelope) => "id" in envelope && envelope.id === statusId && "ok" in envelope,
        );
        if (!("ok" in status) || !status.ok) throw new Error("status request failed");
        const result = status.result as {
          engine: { state: string; protocolVersion: number };
          status: { listener: { state: string }; fingerprint: string } | null;
        };
        expect(result.engine.state).toBe("connected");
        expect(result.engine.protocolVersion).toBe(1);
        expect(result.status?.listener.state).toBe("listening");
        // The LocalSend identity survives an engine restart unchanged.
        expect(result.status?.fingerprint).toBe(firstFingerprint);
      } finally {
        client.close();
        daemon.kill("SIGTERM");
        await daemon.exited;
      }
    },
    240000,
  );

  testIf(
    "saved pairings survive engine and daemon restarts, and Forget is durable",
    async () => {
      buildEngine();

      const dir = tempDir();
      const runtime = join(dir, "run");
      mkdirSync(runtime, { recursive: true });
      const engineSocket = join(runtime, "hyprlink", "localsend.sock");
      const daemonSocket = join(runtime, "hyprlink", "daemon.sock");
      const configPath = join(dir, "config.toml");
      writeFileSync(configPath, "");

      // A pairing created earlier (for example by a previous engine run).
      // The lowercase key proves normalization on load.
      const phone = "C".repeat(64);
      const stateDir = join(dir, "engine-state");
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, "paired-v2.json"),
        JSON.stringify({
          version: 1,
          devices: {
            [phone.toLowerCase()]: {
              alias: "Phone",
              channels: [{ host: "192.168.1.50", port: 53317, protocol: "HTTPS" }],
            },
          },
        }),
      );

      let engine = spawnEngine({ runtime, dir, port: freePort() });
      await waitForFile(engineSocket, 15000, engine);
      let daemon = spawnDaemon({ runtime, dir, engineSocket, daemonSocket, configPath });
      await waitForFile(daemonSocket, 15000, daemon);
      let client = await DaemonConnection.connect(daemonSocket);

      const register = async (connection: DaemonConnection): Promise<void> => {
        const id = connection.send("client.register", { role: "desktop-ui" });
        await connection.waitFor((envelope) => "id" in envelope && envelope.id === id && "ok" in envelope);
      };
      const listPaired = async (
        connection: DaemonConnection,
      ): Promise<Array<{ fingerprint: string; alias: string }>> => {
        const id = connection.send("localsend.listPaired");
        const response = await connection.waitFor(
          (envelope) => "id" in envelope && envelope.id === id && "ok" in envelope,
        );
        if (!("ok" in response) || !response.ok) throw new Error("listPaired failed");
        return (response.result as { devices: Array<{ fingerprint: string; alias: string }> }).devices;
      };
      const waitEngineState = async (
        connection: DaemonConnection,
        expected: string,
      ): Promise<void> => {
        await connection.waitFor(
          (envelope) =>
            "event" in envelope &&
            envelope.event === "localsend.engine.status" &&
            (envelope.data["engine"] as { state?: string } | undefined)?.state === expected,
          30000,
          `engine ${expected}`,
        );
      };

      try {
        await register(client);
        const initial = await listPaired(client);
        expect(initial.map((device) => device.fingerprint)).toEqual([phone]);
        expect(initial[0]?.alias).toBe("Phone");

        // Engine restart: the saved pairing is still projected.
        client.clearQueue();
        engine.kill("SIGTERM");
        await engine.exited;
        await waitEngineState(client, "disconnected");
        client.clearQueue();
        engine = spawnEngine({ runtime, dir, port: freePort() });
        await waitEngineState(client, "connected");
        expect((await listPaired(client)).map((device) => device.fingerprint)).toEqual([phone]);

        // Daemon restart: the new daemon restores it from the engine.
        client.close();
        daemon.kill("SIGTERM");
        await daemon.exited;
        daemon = spawnDaemon({ runtime, dir, engineSocket, daemonSocket, configPath });
        await waitForFile(daemonSocket, 15000, daemon);
        client = await DaemonConnection.connect(daemonSocket);
        await register(client);
        expect((await listPaired(client)).map((device) => device.fingerprint)).toEqual([phone]);

        // Forget with a lowercase fingerprint removes the uppercase identity.
        const forgetId = client.send("localsend.forgetDevice", {
          fingerprint: phone.toLowerCase(),
        });
        const forgetResponse = await client.waitFor(
          (envelope) => "id" in envelope && envelope.id === forgetId && "ok" in envelope,
        );
        if (!("ok" in forgetResponse) || !forgetResponse.ok) throw new Error("forget failed");
        expect((forgetResponse.result as { removed: boolean }).removed).toBe(true);
        expect(await listPaired(client)).toEqual([]);

        // Durable: a fresh engine does not resurrect a forgotten pairing.
        client.clearQueue();
        engine.kill("SIGTERM");
        await engine.exited;
        await waitEngineState(client, "disconnected");
        client.clearQueue();
        engine = spawnEngine({ runtime, dir, port: freePort() });
        await waitEngineState(client, "connected");
        expect(await listPaired(client)).toEqual([]);
      } finally {
        client.close();
        daemon.kill("SIGTERM");
        await daemon.exited;
      }
    },
    240000,
  );
});
