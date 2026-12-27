import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DaemonEvents,
  DaemonMethods,
  LineFramer,
  PROTOCOL_VERSION,
  decodeEnvelope,
  encodeEnvelope,
  makeRequest,
  type DaemonCapabilities,
  type DaemonStatusResult,
  type EngineGetStatusResult,
  type EngineHealth,
  type Envelope,
  type LocalSendStateSnapshot,
  type PairingOverview,
} from "@hyprlink/protocol";
import { DaemonIpcServer, type DaemonIpcHandlers } from "./daemon-server.ts";
import { RequestError } from "./errors.ts";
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

function engineHealth(socketPath: string): EngineHealth {
  return {
    state: "disconnected",
    socketPath,
    engineVersion: null,
    protocolVersion: null,
    lastError: null,
    lastConnectedAt: null,
    reconnectAttempt: 0,
  };
}

function snapshotFor(socketPath: string): LocalSendStateSnapshot {
  return {
    revision: 7,
    engine: engineHealth(socketPath),
    status: null,
    devices: [],
    unconfirmed: [],
    incoming: [],
    transfers: [],
  };
}

function makeHandlers(socketPath: string): DaemonIpcHandlers {
  const overview: PairingOverview = {
    enabled: false,
    challenge: null,
    claims: [],
    devices: [],
    addresses: [],
    port: 4443,
    caFingerprintSha256: null,
    serverFingerprintSha256: null,
    caCertificatePath: null,
    lastError: null,
  };
  const status = (): DaemonStatusResult => ({
    daemonVersion: "0.1.0",
    protocolVersion: PROTOCOL_VERSION,
    pid: process.pid,
    uptimeMs: 5,
    socketPath,
    session: { runtimeDir: join(socketPath, "..", ".."), wayland: false, hyprland: false },
    engine: engineHealth(join(socketPath, "..", "localsend.sock")),
  });
  const capabilities = (): DaemonCapabilities => ({
    phoneApi: false,
    hyprland: false,
    localsend: true,
    quickshellIpc: true,
    input: false,
    displayNightLight: false, // capability-detected
    externalMonitorBrightness: false, // capability-detected
    scenesEnabled: false, // capability-detected
    powerEnabled: false, // per-device permission, default off
    clipboard: true,
    screenshot: true,
  });
  const engineStatus = (): EngineGetStatusResult => ({ health: status().engine, status: null });
  return {
    status,
    capabilities,
    engineStatus,
    localsend: {
      getSnapshot: () => snapshotFor(socketPath),
      getStatus: () => ({ revision: 7, engine: status().engine, status: null }),
      listDevices: () => ({ revision: 7, devices: [], unconfirmed: [] }),
      refreshDiscovery: async () => ({ refreshing: true }),
      discover: async ({ host, port }) => ({ host, port }),
      listIncoming: () => ({ revision: 7, offers: [] }),
      decideIncoming: async (params) =>
        params.requestId === "never-seen"
          ? { outcome: "unknown_request" as const }
          : { outcome: "declined" as const },
      sendSelectedFiles: async (_params, requestId) => ({ transferId: `t-${requestId}` }),
      cancelTransfer: async () => ({ cancelled: true }),
      listTransfers: () => ({ revision: 7, transfers: [] }),
      listPaired: async () => ({ devices: [] }),
      pairDevice: async () => ({ paired: true }),
      forgetDevice: async () => ({ removed: true }),
      openReceiveFolder: async () => ({ opened: true, path: "/tmp/receive" }),
      setDefaultPeer: async (fingerprint) => ({ fingerprint }),
      listQuickShareArtifacts: () => ({ artifacts: [] }),
      quickShareArtifact: async (artifactId, requestId) => ({
        sent: true,
        transferId: `t-${requestId}`,
        peer: { fingerprint: "A".repeat(64), alias: "Phone" },
        artifact: {
          id: artifactId,
          source: "screenshot",
          name: "shot.png",
          size: 1,
          createdAtEpochMs: 0,
          expiresAtEpochMs: 1,
        },
        files: 1,
      }),
      quickShareClipboard: async (requestId) => ({
        sent: true,
        transferId: `t-${requestId}`,
        peer: { fingerprint: "A".repeat(64), alias: "Phone" },
        artifact: null,
        files: 1,
      }),
      quickShareRecent: async (_source, requestId) => ({
        sent: true,
        transferId: `t-${requestId}`,
        peer: { fingerprint: "A".repeat(64), alias: "Phone" },
        artifact: null,
        files: 1,
      }),
    },
    settings: {
      get: () => ({
        share: {
          screenshotDirectory: "",
          downloadsDirectory: "",
          defaultRecipientFingerprint: "",
          localShortcutsEnabled: false,
        },
        localsend: { receiveDir: "/tmp/receive", autoAcceptPaired: false, offerTimeoutSecs: 60 },
        phase4: { inputEnabled: false, powerEnabled: false },
      }),
      update: async () => ({
        share: {
          screenshotDirectory: "/tmp/shots",
          downloadsDirectory: "",
          defaultRecipientFingerprint: "",
          localShortcutsEnabled: true,
        },
        localsend: { receiveDir: "/tmp/receive", autoAcceptPaired: false, offerTimeoutSecs: 60 },
        phase4: { inputEnabled: false, powerEnabled: false },
      }),
    },
    hyprland: {
      getSnapshot: () => ({
        revision: 0,
        health: {
          state: "disconnected",
          socketDir: null,
          compositorVersion: null,
          lastError: null,
          lastConnectedAt: null,
          reconnectAttempt: 0,
        },
        activeWorkspaceId: null,
        activeWorkspaceName: null,
        focusedWindowAddress: null,
        workspaces: [],
        windows: [],
        monitors: [],
        updatedAtEpochMs: 0,
      }),
      action: async (request) => ({ action: request.action, dispatched: true }),
    },
    phone: {
      getStatus: () => overview,
      setEnabled: () => overview,
      getTlsInfo: () => null,
      startPairing: () => {
        throw new RequestError("PHONE_API_DISABLED", "the test server is disabled");
      },
      cancelPairing: () => overview,
      approve: (claimId) => ({
        deviceId: "dev_0000000000000001",
        name: `Phone ${claimId}`,
        model: null,
        createdAtEpochMs: 0,
        lastSeenEpochMs: null,
        permissions: ["state.read"],
      }),
      reject: () => overview,
      listDevices: () => ({ devices: [] }),
      revokeDevice: () => ({ revoked: true }),
      setPermissions: (deviceId, permissions) => ({
        deviceId,
        name: "Phone",
        model: null,
        createdAtEpochMs: 0,
        lastSeenEpochMs: null,
        permissions,
      }),
    },
    phase4: {
      invoke: async () => ({ action: "presenter.start", ok: true, data: {} }),
      getState: () => ({
        input: { available: false, emergencyDisabled: false },
        audio: { available: false },
        display: { builtinBrightness: false, externalMonitor: false, nightLight: false },
        power: { available: false },
        presenter: { state: "stopped", elapsedMs: 0, startTimeMs: null, pausedAtMs: null },
      }),
    },
  };
}

interface Connection {
  frames: string[];
  waitForFrame: (predicate: (envelope: Envelope) => boolean, timeoutMs?: number) => Promise<Envelope>;
  send: (frame: string) => void;
  close: () => void;
}

async function connect(socketPath: string): Promise<Connection> {
  const framer = new LineFramer();
  const decoder = new TextDecoder();
  const frames: string[] = [];
  const waiters: Array<{ predicate: (envelope: Envelope) => boolean; resolve: (envelope: Envelope) => void }> = [];

  const deliver = (frame: string): void => {
    const envelope = decodeEnvelope(frame);
    for (let index = 0; index < waiters.length; index += 1) {
      if (waiters[index]!.predicate(envelope)) {
        const waiter = waiters.splice(index, 1)[0]!;
        waiter.resolve(envelope);
        return;
      }
    }
    frames.push(frame);
  };

  const socket = await Bun.connect({
    unix: socketPath,
    socket: {
      data: (_socket, data) => {
        for (const frame of framer.push(decoder.decode(data, { stream: true }))) deliver(frame);
      },
      close: () => {},
      error: () => {},
    },
  });

  return {
    frames,
    waitForFrame: (predicate, timeoutMs = 2000) => {
      // Replay already-received frames first.
      for (let index = 0; index < frames.length; index += 1) {
        const envelope = decodeEnvelope(frames[index]!);
        if (predicate(envelope)) {
          frames.splice(index, 1);
          return Promise.resolve(envelope);
        }
      }
      return new Promise<Envelope>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error("frame did not arrive")), timeoutMs);
        waiters.push({
          predicate,
          resolve: (envelope) => {
            clearTimeout(timer);
            resolve(envelope);
          },
        });
      });
    },
    send: (frame) => socket.write(frame),
    close: () => socket.end(),
  };
}

async function startServer(options: { parentMode?: number; handlers?: DaemonIpcHandlers } = {}): Promise<{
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
  const logger = new Logger({ level: "error", sink: () => {} });
  const server = new DaemonIpcServer({
    socketPath,
    logger,
    handlers: options.handlers ?? makeHandlers(socketPath),
  });
  await server.start();
  return { server, socketPath };
}

async function request(connection: Connection, id: string, method: string, params: Record<string, unknown> = {}) {
  connection.send(encodeEnvelope(makeRequest(id, method, params)));
  return await connection.waitForFrame(
    (envelope) => "id" in envelope && envelope.id === id && "ok" in envelope,
  );
}

function expectResult(envelope: Envelope): unknown {
  if (!("ok" in envelope) || !envelope.ok) throw new Error(`expected a result, got ${JSON.stringify(envelope)}`);
  return envelope.result;
}

function expectError(envelope: Envelope, code: string): void {
  if (!("ok" in envelope) || envelope.ok) throw new Error(`expected an error, got ${JSON.stringify(envelope)}`);
  expect(envelope.error.code).toBe(code);
}

describe("DaemonIpcServer", () => {
  test("answers system.getStatus and enforces socket permissions", async () => {
    const { server, socketPath } = await startServer();
    const connection = await connect(socketPath);
    try {
      expect(statSync(socketPath).mode & 0o777).toBe(0o600);
      expect(statSync(join(socketPath, "..")).mode & 0o777).toBe(0o700);
      const result = expectResult(
        await request(connection, "req-1", DaemonMethods.SystemGetStatus),
      ) as DaemonStatusResult;
      expect(result.daemonVersion).toBe("0.1.0");
      expect(result.socketPath).toBe(socketPath);
    } finally {
      connection.close();
      await server.stop();
    }
  });

  test("registering as the desktop UI returns a snapshot event", async () => {
    const { server, socketPath } = await startServer();
    const connection = await connect(socketPath);
    try {
      const result = expectResult(
        await request(connection, "reg-1", DaemonMethods.ClientRegister, { role: "desktop-ui" }),
      ) as { role: string; desktopUiClients: number };
      expect(result).toEqual({ role: "desktop-ui", desktopUiClients: 1 });
      const event = await connection.waitForFrame(
        (envelope) => "event" in envelope && envelope.event === DaemonEvents.StateSnapshot,
      );
      if (!("event" in event)) throw new Error("expected an event");
      expect((event.data as unknown as LocalSendStateSnapshot).revision).toBe(7);
      expect(server.desktopUiClients).toBe(1);
    } finally {
      connection.close();
      await server.stop();
    }
  });

  test("broadcasts events only to registered desktop UIs", async () => {
    const { server, socketPath } = await startServer();
    const ui = await connect(socketPath);
    const cli = await connect(socketPath);
    try {
      await request(ui, "reg", DaemonMethods.ClientRegister, { role: "desktop-ui" });
      server.broadcast(DaemonEvents.LocalSendTransferStarted, { transferId: "t1" });
      const event = await ui.waitForFrame(
        (envelope) =>
          "event" in envelope && envelope.event === DaemonEvents.LocalSendTransferStarted,
      );
      if (!("event" in event)) throw new Error("expected an event");
      expect(event.data["transferId"]).toBe("t1");
      // The unregistered CLI connection receives no events.
      await Bun.sleep(50);
      expect(cli.frames.some((frame) => frame.includes(DaemonEvents.LocalSendTransferStarted))).toBe(false);
    } finally {
      ui.close();
      cli.close();
      await server.stop();
    }
  });

  test("rejects unknown methods and invalid parameters", async () => {
    const { server, socketPath } = await startServer();
    const connection = await connect(socketPath);
    try {
      expectError(await request(connection, "req-2", "system.noSuchMethod"), "METHOD_NOT_FOUND");
      expectError(
        await request(connection, "req-3", DaemonMethods.SystemGetStatus, { extra: true }),
        "BAD_REQUEST",
      );
      expectError(
        await request(connection, "req-4", DaemonMethods.LocalSendDiscover, {
          host: "192.168.1.2",
          port: 70000,
        }),
        "BAD_REQUEST",
      );
      expectError(
        await request(connection, "req-5", DaemonMethods.SettingsUpdate, {}),
        "BAD_REQUEST",
      );
      // Selecting a default recipient is not part of the generic settings path.
      expectError(
        await request(connection, "req-6", DaemonMethods.SettingsUpdate, {
          share: { defaultRecipientFingerprint: "A".repeat(64) },
        }),
        "BAD_REQUEST",
      );
    } finally {
      connection.close();
      await server.stop();
    }
  });

  test("fingerprints are normalized before reaching the engine", async () => {
    const handlers = makeHandlers(join(tempDir(), "daemon.sock"));
    const seen: string[] = [];
    handlers.localsend.pairDevice = async (fingerprint) => {
      seen.push(`pair:${fingerprint}`);
      return { paired: true };
    };
    handlers.localsend.forgetDevice = async (fingerprint) => {
      seen.push(`forget:${fingerprint}`);
      return { removed: true };
    };
    const { server, socketPath } = await startServer({ handlers });
    const connection = await connect(socketPath);
    try {
      const lower = "a".repeat(64);
      await request(connection, "p1", DaemonMethods.LocalSendPairDevice, { fingerprint: lower });
      await request(connection, "p2", DaemonMethods.LocalSendForgetDevice, { fingerprint: lower });
      expect(seen).toEqual([`pair:${"A".repeat(64)}`, `forget:${"A".repeat(64)}`]);
    } finally {
      connection.close();
      await server.stop();
    }
  });

  test("maps RequestError codes and keeps handler errors opaque", async () => {
    const { server, socketPath } = await startServer();
    const connection = await connect(socketPath);
    try {
      const decided = await request(connection, "d-1", DaemonMethods.LocalSendDecideIncoming, {
        requestId: "never-seen",
        accept: false,
      });
      expect(expectResult(decided)).toEqual({ outcome: "unknown_request" });
      expectError(
        await request(connection, "d-2", DaemonMethods.LocalSendDecideIncoming, {
          requestId: "r",
          accept: false,
          fileIds: ["x"],
        }),
        "BAD_REQUEST",
      );
    } finally {
      connection.close();
      await server.stop();
    }
  });

  test("rejects unsupported protocol versions and malformed frames", async () => {
    const { server, socketPath } = await startServer();
    const connection = await connect(socketPath);
    try {
      connection.send('{"v":2,"id":"req-4","method":"system.getStatus","params":{}}\n');
      const mismatch = await connection.waitForFrame(
        (envelope) => "id" in envelope && envelope.id === "req-4" && "ok" in envelope,
      );
      expectError(mismatch, "VERSION_MISMATCH");

      connection.send("not json\n");
      const malformed = await connection.waitForFrame(
        (envelope) => "ok" in envelope && !envelope.ok,
      );
      expectError(malformed, "BAD_REQUEST");
    } finally {
      connection.close();
      await server.stop();
    }
  });

  test("answers queued requests in order per connection", async () => {
    const handlers = makeHandlers(join(tempDir(), "daemon.sock"));
    const order: string[] = [];
    handlers.localsend.refreshDiscovery = async () => {
      await Bun.sleep(50);
      order.push("first");
      return { refreshing: true };
    };
    handlers.localsend.cancelTransfer = async () => {
      order.push("second");
      return { cancelled: true };
    };
    const { server, socketPath } = await startServer({ handlers });
    const connection = await connect(socketPath);
    try {
      connection.send(encodeEnvelope(makeRequest("q1", DaemonMethods.LocalSendRefreshDiscovery)));
      connection.send(encodeEnvelope(makeRequest("q2", DaemonMethods.LocalSendCancelTransfer, { transferId: "t" })));
      await connection.waitForFrame((envelope) => "id" in envelope && envelope.id === "q2" && "ok" in envelope);
      expect(order).toEqual(["first", "second"]);
    } finally {
      connection.close();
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
    const intruder = new DaemonIpcServer({
      socketPath,
      logger: new Logger({ level: "error", sink: () => {} }),
      handlers: makeHandlers(socketPath),
    });
    try {
      await expect(intruder.start()).rejects.toThrow(/already listening/);
      await intruder.stop();
      expect(statSync(socketPath).isSocket()).toBe(true);
    } finally {
      await owner.stop();
    }
  });

  test("stop() without start() is a no-op", async () => {
    const { server: owner, socketPath } = await startServer();
    const idle = new DaemonIpcServer({
      socketPath,
      logger: new Logger({ level: "error", sink: () => {} }),
      handlers: makeHandlers(socketPath),
    });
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
