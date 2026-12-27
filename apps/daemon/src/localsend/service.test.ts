import { describe, expect, test } from "bun:test";
import {
  DaemonEvents,
  EngineEvents,
  EngineMethods,
  type EngineHealth,
  type LocalSendStatus,
} from "@hyprlink/protocol";
import { EngineUnavailableError, type EngineClientEvent } from "../ipc/engine-client.ts";
import { DaemonConfigSchema, type DaemonConfig } from "../config/schema.ts";
import { Logger } from "../util/log.ts";
import {
  deviceView,
  engineHealth,
  engineSnapshot,
  incomingOffer,
  localSendStatus,
} from "../testing/localsend-fixtures.ts";
import { LocalSendService, type EngineLink } from "./service.ts";
import { LocalSendState } from "./state.ts";

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await Bun.sleep(5);
  }
  throw new Error("condition was not met in time");
}

interface RecordedRequest {
  id: string;
  method: string;
  params: Record<string, unknown>;
}

class FakeEngineLink implements EngineLink {
  health: EngineHealth = engineHealth();
  readonly requests: RecordedRequest[] = [];
  readonly published: Array<{ event: string; data: Record<string, unknown> }> = [];
  started = false;
  stopped = false;
  responder: (method: string, params: Record<string, unknown>) => unknown = () => ({});
  #events = new Set<(event: EngineClientEvent) => void>();
  #connections = new Set<(health: EngineHealth) => void>();
  #counter = 0;

  onEvent(listener: (event: EngineClientEvent) => void): () => void {
    this.#events.add(listener);
    return () => this.#events.delete(listener);
  }

  onConnectionChange(listener: (health: EngineHealth) => void): () => void {
    this.#connections.add(listener);
    return () => this.#connections.delete(listener);
  }

  start(): void {
    this.started = true;
  }

  stop(): void {
    this.stopped = true;
  }

  async request<T = unknown>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return await this.requestWithId(`auto-${++this.#counter}`, method, params);
  }

  async requestWithId<T = unknown>(
    id: string,
    method: string,
    params: Record<string, unknown> = {},
  ): Promise<T> {
    this.requests.push({ id, method, params });
    const response = this.responder(method, params);
    if (response instanceof Error) throw response;
    return response as T;
  }

  emit(name: string, data: Record<string, unknown>): void {
    for (const listener of this.#events) listener({ name, data });
  }

  setHealth(health: EngineHealth): void {
    this.health = health;
    for (const listener of this.#connections) listener(health);
  }
}

function config(overrides: Partial<DaemonConfig> = {}): DaemonConfig {
  return DaemonConfigSchema.parse(overrides);
}

function makeService(
  options: { config?: DaemonConfig; roots?: string[]; link?: FakeEngineLink } = {},
): {
  link: FakeEngineLink;
  service: LocalSendService;
  state: LocalSendState;
  published: Array<{ event: string; data: Record<string, unknown> }>;
} {
  const link = options.link ?? new FakeEngineLink();
  link.responder = (method) => {
    switch (method) {
      case EngineMethods.UpdateSettings:
        return { receiveDir: "/tmp/receive", autoAcceptPaired: false, offerTimeoutSecs: 60 };
      case EngineMethods.SetShareRoots:
        return { count: 1 };
      case EngineMethods.Snapshot:
        return engineSnapshot();
      case EngineMethods.DecideIncoming:
        return { outcome: "declined" };
      case EngineMethods.ListPaired:
        return { devices: [] };
      case EngineMethods.Send:
      case EngineMethods.SendArtifact:
      case EngineMethods.SendClipboardFiles:
        return { transferId: "t-send" };
      default:
        return {};
    }
  };
  const state = new LocalSendState(link.health);
  const published: Array<{ event: string; data: Record<string, unknown> }> = [];
  const service = new LocalSendService({
    client: link,
    state,
    logger: new Logger({ level: "error", sink: () => {} }),
    settings: () => options.config ?? config(),
    shareRoots: () => options.roots ?? ["/tmp/share"],
    onEvent: (event, data) => published.push({ event, data }),
    randomId: () => `id-${Math.random().toString(16).slice(2)}`,
  });
  return { link, service, state, published };
}

describe("LocalSendService", () => {
  test("start subscribes and starts the engine link", () => {
    const { link, service } = makeService();
    service.start();
    expect(link.started).toBe(true);
    service.stop();
    expect(link.stopped).toBe(true);
  });

  test("connecting pushes settings and roots, then resyncs the snapshot", async () => {
    const { link, service, state } = makeService({
      config: config({ localsend: { receive_directory: "/srv/receive", auto_accept_paired: true, offer_timeout_seconds: 30 } }),
      roots: ["/tmp/share", "/tmp/shots"],
    });
    service.start();
    link.setHealth(engineHealth({ state: "connected" }));
    await waitFor(() => state.snapshot().devices.length === 1);

    const settings = link.requests.find((entry) => entry.method === EngineMethods.UpdateSettings);
    expect(settings?.params).toEqual({
      receiveDir: "/srv/receive",
      autoAcceptPaired: true,
      offerTimeoutSecs: 30,
    });
    const roots = link.requests.find((entry) => entry.method === EngineMethods.SetShareRoots);
    expect(roots?.params).toEqual({ roots: ["/tmp/share", "/tmp/shots"] });
    const snapshot = link.requests.find((entry) => entry.method === EngineMethods.Snapshot);
    expect(snapshot).toBeDefined();
    // The snapshot request happens after the settings push and a discovery
    // refresh (which probes saved paired channels).
    const refresh = link.requests.find((entry) => entry.method === EngineMethods.RefreshDiscovery);
    expect(refresh).toBeDefined();
    expect(link.requests.indexOf(refresh!)).toBeGreaterThan(link.requests.indexOf(roots!));
    expect(link.requests.indexOf(snapshot!)).toBeGreaterThan(link.requests.indexOf(refresh!));
  });

  test("a failed resync request is retried while the engine stays connected", async () => {
    const { link, service, state, published } = makeService();
    let snapshotCalls = 0;
    const defaults = link.responder;
    link.responder = (method, params) => {
      if (method === EngineMethods.Snapshot) {
        snapshotCalls += 1;
        // First attempt times out (as under CI load); the link never drops,
        // so only a resync retry can produce the connected snapshot.
        if (snapshotCalls === 1) return new Error("engine request timed out: localsend.snapshot");
        return engineSnapshot();
      }
      return defaults(method, params);
    };
    service.start();
    link.setHealth(engineHealth({ state: "connected" }));

    await waitFor(() => state.snapshot().devices.length === 1);
    expect(snapshotCalls).toBeGreaterThanOrEqual(2);
    expect(published.some((entry) => entry.event === DaemonEvents.StateSnapshot)).toBe(true);
    service.stop();
  });

  test("an invalid engine snapshot is retried, not accepted", async () => {
    const { link, service, state } = makeService();
    let snapshotCalls = 0;
    const defaults = link.responder;
    link.responder = (method, params) => {
      if (method === EngineMethods.Snapshot) {
        snapshotCalls += 1;
        if (snapshotCalls === 1) return { devices: "not-an-array" };
        return engineSnapshot();
      }
      return defaults(method, params);
    };
    service.start();
    link.setHealth(engineHealth({ state: "connected" }));

    await waitFor(() => state.snapshot().devices.length === 1);
    expect(snapshotCalls).toBeGreaterThanOrEqual(2);
    service.stop();
  });

  test("resync retries stop once the engine disconnects", async () => {
    const { link, service } = makeService();
    link.responder = (method) =>
      method === EngineMethods.Snapshot
        ? new Error("engine request timed out: localsend.snapshot")
        : {};
    service.start();
    link.setHealth(engineHealth({ state: "connected" }));
    const snapshotRequests = () =>
      link.requests.filter((entry) => entry.method === EngineMethods.Snapshot).length;
    await waitFor(() => snapshotRequests() >= 2, 3000);

    link.setHealth(
      engineHealth({ state: "disconnected", engineVersion: null, protocolVersion: null }),
    );
    const atDisconnect = snapshotRequests();
    await Bun.sleep(700);
    expect(snapshotRequests()).toBe(atDisconnect);
    service.stop();
  });

  test("clearing the receive override asks the engine to reset it", async () => {
    const { link, service } = makeService();
    service.start();
    link.setHealth(engineHealth({ state: "connected" }));
    await waitFor(() =>
      link.requests.some((entry) => entry.method === EngineMethods.UpdateSettings),
    );
    const settings = link.requests.find((entry) => entry.method === EngineMethods.UpdateSettings);
    expect(settings?.params["resetReceiveDir"]).toBe(true);
    expect(settings?.params["receiveDir"]).toBeUndefined();
  });

  test("engine events are validated and forwarded with daemon event names", () => {
    const { link, service, published } = makeService();
    service.start();
    link.emit(EngineEvents.DeviceDiscovered, deviceView());
    expect(published.at(-1)?.event).toBe(DaemonEvents.LocalSendDeviceDiscovered);
    link.emit(EngineEvents.IncomingRequest, incomingOffer());
    expect(published.at(-1)?.event).toBe(DaemonEvents.LocalSendIncomingRequest);
    link.emit(EngineEvents.TransferStarted, {
      transferId: "t",
      direction: "outgoing",
      state: "active",
      peer: { alias: "P", fingerprint: null, host: "1.2.3.4", port: 1, verifiedTls: false },
      files: [],
      totalBytes: 0,
      transferredBytes: 0,
      speedBytesPerSec: 0,
      reason: null,
      message: null,
      startedEpochMs: 1,
      finishedEpochMs: null,
    });
    expect(published.at(-1)?.event).toBe(DaemonEvents.LocalSendTransferStarted);
  });

  test("invalid engine events are dropped instead of forwarded", () => {
    const { link, service, published } = makeService();
    service.start();
    const before = published.length;
    link.emit(EngineEvents.DeviceDiscovered, { fingerprint: "nope" });
    link.emit("localsend.unknown", { x: 1 });
    expect(published.length).toBe(before);
  });

  test("a snapshot event is forwarded as a consistent daemon snapshot", () => {
    const { link, service, published } = makeService();
    service.start();
    link.emit(EngineEvents.Snapshot, engineSnapshot() as unknown as Record<string, unknown>);
    const snapshot = published.find((entry) => entry.event === DaemonEvents.StateSnapshot);
    expect(snapshot).toBeDefined();
    expect((snapshot?.data as { revision?: number }).revision).toBeGreaterThan(0);
  });

  test("disconnecting clears volatile state and publishes the status", () => {
    const { link, service, state, published } = makeService();
    service.start();
    link.setHealth(engineHealth({ state: "connected" }));
    link.emit(EngineEvents.Snapshot, engineSnapshot() as unknown as Record<string, unknown>);
    link.setHealth(engineHealth({ state: "disconnected", engineVersion: null, protocolVersion: null }));
    expect(state.snapshot().status).toBeNull();
    expect(state.snapshot().devices).toHaveLength(0);
    expect(published.some((entry) => entry.event === DaemonEvents.LocalSendEngineStatus)).toBe(true);
  });

  test("decisions are forwarded and their outcome validated", async () => {
    const { link, service } = makeService();
    service.start();
    const outcome = await service.decideIncoming({ requestId: "req-1", accept: false });
    expect(outcome).toEqual({ outcome: "declined" });
    const request = link.requests.find((entry) => entry.method === EngineMethods.DecideIncoming);
    expect(request?.params).toEqual({ requestId: "req-1", accept: false });
  });

  test("engine errors become typed request errors", async () => {
    const { link, service } = makeService();
    link.responder = () => new EngineUnavailableError("engine is gone");
    service.start();
    await expect(service.refreshDiscovery()).rejects.toMatchObject({
      code: "ENGINE_UNAVAILABLE",
    });
  });

  test("retries with the same client request reuse the engine request id", async () => {
    const { link, service } = makeService();
    service.start();
    const params = { target: { fingerprint: "A".repeat(64) }, paths: ["/tmp/a.txt"] };
    await service.sendSelectedFiles(params, "client-1");
    await service.sendSelectedFiles(params, "client-1");
    const sends = link.requests.filter((entry) => entry.method === EngineMethods.Send);
    expect(sends).toHaveLength(2);
    expect(sends[0]!.id).toBe(sends[1]!.id);

    await service.sendSelectedFiles({ ...params, paths: ["/tmp/b.txt"] }, "client-1");
    const third = link.requests.filter((entry) => entry.method === EngineMethods.Send)[2]!;
    expect(third.id).not.toBe(sends[0]!.id);
  });

  test("declines every pending offer when the approval surface is gone", async () => {
    const { link, service } = makeService();
    service.start();
    link.emit(
      EngineEvents.IncomingRequest,
      incomingOffer({ requestId: "r1" }),
    );
    link.emit(
      EngineEvents.IncomingRequest,
      incomingOffer({ requestId: "r2" }),
    );
    const declined = await service.declineAllPending("no ui");
    expect(declined).toBe(2);
    const decisions = link.requests.filter((entry) => entry.method === EngineMethods.DecideIncoming);
    expect(decisions.map((entry) => entry.params["requestId"]).sort()).toEqual(["r1", "r2"]);
  });

  test("status events are published as the daemon's LocalSend status result", () => {
    const { link, service, published } = makeService();
    service.start();
    const status: LocalSendStatus = localSendStatus();
    link.emit(EngineEvents.Status, status as unknown as Record<string, unknown>);
    const last = published.at(-1);
    expect(last?.event).toBe(DaemonEvents.LocalSendEngineStatus);
    expect((last?.data as { status?: { alias?: string } }).status?.alias).toBe(status.alias);
  });
});
