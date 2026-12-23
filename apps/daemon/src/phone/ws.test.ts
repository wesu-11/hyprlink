import { describe, expect, test } from "bun:test";
import {
  DesktopStateSnapshotSchema,
  type DesktopDelta,
  type DesktopStateSnapshot,
  type PhoneWsServerMessage,
} from "@hyprlink/protocol";
import { Logger } from "../util/log.ts";
import { PhoneWsHub, type WsClientData, type WsLike } from "./ws.ts";

function snapshot(revision: number): DesktopStateSnapshot {
  return DesktopStateSnapshotSchema.parse({
    revision,
    health: {
      state: "connected",
      socketDir: "/run/user/1000/hypr/sig",
      compositorVersion: "0.57.2",
      lastError: null,
      lastConnectedAt: 1000,
      reconnectAttempt: 0,
    },
    activeWorkspaceId: 1,
    activeWorkspaceName: "1",
    focusedWindowAddress: null,
    workspaces: [],
    windows: [],
    monitors: [],
    updatedAtEpochMs: 1000,
  });
}

function delta(revision: number): DesktopDelta {
  return {
    revision,
    type: "activeWorkspace",
    workspaceId: revision,
    workspaceName: String(revision),
  };
}

class FakeWs implements WsLike {
  readonly data: WsClientData;
  sent: string[] = [];
  closed: { code?: number; reason?: string } | null = null;

  constructor(deviceId: string) {
    this.data = {
      deviceId,
      snapshotSent: false,
      pendingDeltas: [],
      invalidMessages: 0,
      connectedAtMs: 0,
    };
  }

  send(data: string): number {
    this.sent.push(data);
    return data.length;
  }

  close(code?: number, reason?: string): void {
    this.closed = {
      ...(code === undefined ? {} : { code }),
      ...(reason === undefined ? {} : { reason }),
    };
  }

  messages(): PhoneWsServerMessage[] {
    return this.sent.map((entry) => JSON.parse(entry) as PhoneWsServerMessage);
  }
}

function makeHub(options: { now?: () => number; ticketTtlMs?: number } = {}) {
  return new PhoneWsHub({
    logger: new Logger({ level: "error", sink: () => {} }),
    snapshot: () => snapshot(10),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.ticketTtlMs === undefined ? {} : { ticketTtlMs: options.ticketTtlMs }),
    maxClientsPerDevice: 2,
    maxPendingDeltas: 3,
  });
}

describe("PhoneWsHub tickets", () => {
  test("tickets are single-use and bound to their device", () => {
    const hub = makeHub();
    const ticket = hub.issueTicket("dev_0000000000000001");
    expect(ticket.ticket).toMatch(/^wst_[0-9a-f]{32}$/);
    expect(hub.redeemTicket(ticket.ticket, "dev_0000000000000002")).toBe(false);
    // A failed redemption still consumes the ticket: it was presented.
    expect(hub.redeemTicket(ticket.ticket, "dev_0000000000000001")).toBe(false);
    const second = hub.issueTicket("dev_0000000000000001");
    expect(hub.redeemTicket(second.ticket, "dev_0000000000000001")).toBe(true);
    expect(hub.redeemTicket(second.ticket, "dev_0000000000000001")).toBe(false);
  });

  test("tickets expire", () => {
    let now = 0;
    const hub = makeHub({ now: () => now, ticketTtlMs: 100 });
    const ticket = hub.issueTicket("dev_0000000000000001");
    now = 101;
    expect(hub.redeemTicket(ticket.ticket, "dev_0000000000000001")).toBe(false);
  });
});

describe("PhoneWsHub sessions", () => {
  test("enforces per-device and global connection limits", () => {
    const hub = makeHub();
    const first = new FakeWs("dev_0000000000000001");
    const second = new FakeWs("dev_0000000000000001");
    const third = new FakeWs("dev_0000000000000001");
    expect(hub.register(first)).toBe(true);
    expect(hub.register(second)).toBe(true);
    expect(hub.canRegister("dev_0000000000000001")).toBe(false);
    expect(hub.register(third)).toBe(false);
    hub.unregister(first);
    expect(hub.register(third)).toBe(true);
  });

  test("sends a snapshot first and replays only newer buffered deltas", () => {
    const hub = makeHub();
    const ws = new FakeWs("dev_0000000000000001");
    hub.register(ws);
    hub.broadcastDelta(delta(8));
    hub.broadcastDelta(delta(11));
    expect(ws.sent).toEqual([]);
    hub.sendSnapshot(ws);
    const messages = ws.messages();
    expect(messages[0]?.type).toBe("state.snapshot");
    expect(messages.slice(1)).toEqual([{ type: "state.delta", delta: delta(11) }]);
    hub.broadcastDelta(delta(12));
    expect(ws.messages().at(-1)).toEqual({ type: "state.delta", delta: delta(12) });
  });

  test("broadcasts to every client", () => {
    const hub = makeHub();
    const first = new FakeWs("dev_0000000000000001");
    const second = new FakeWs("dev_0000000000000002");
    hub.register(first);
    hub.register(second);
    hub.sendSnapshot(first);
    hub.sendSnapshot(second);
    hub.broadcastDelta(delta(2));
    expect(first.messages().at(-1)).toEqual({ type: "state.delta", delta: delta(2) });
    expect(second.messages().at(-1)).toEqual({ type: "state.delta", delta: delta(2) });
    expect(hub.clientCount).toBe(2);
  });

  test("closes a client that falls too far behind", () => {
    const hub = makeHub();
    const ws = new FakeWs("dev_0000000000000001");
    hub.register(ws);
    for (let revision = 1; revision <= 5; revision++) hub.broadcastDelta(delta(revision));
    expect(ws.closed?.code).toBe(4000);
  });

  test("validates client messages and closes after repeated garbage", () => {
    const hub = makeHub();
    const ws = new FakeWs("dev_0000000000000001");
    hub.register(ws);
    hub.handleMessage(ws, "not json");
    expect(ws.messages().at(-1)?.type).toBe("error");
    for (let i = 0; i < 4; i++) hub.handleMessage(ws, '{"type":"publish.state"}');
    expect(ws.closed?.code).toBe(1008);
  });

  test("answers ping and refreshes state", () => {
    const hub = makeHub();
    const ws = new FakeWs("dev_0000000000000001");
    hub.register(ws);
    hub.handleMessage(ws, '{"type":"ping"}');
    expect(ws.messages().at(-1)).toEqual({ type: "pong" });
    hub.handleMessage(ws, '{"type":"state.refresh"}');
    expect(ws.messages().at(-1)?.type).toBe("state.snapshot");
  });

  test("rejects oversized client messages", () => {
    const hub = makeHub();
    const ws = new FakeWs("dev_0000000000000001");
    hub.register(ws);
    hub.handleMessage(ws, "x".repeat(20 * 1024));
    expect(ws.closed?.code).toBe(1009);
  });

  test("revocation notifies and closes every socket of that device", () => {
    const hub = makeHub();
    const first = new FakeWs("dev_0000000000000001");
    const second = new FakeWs("dev_0000000000000001");
    const other = new FakeWs("dev_0000000000000002");
    for (const ws of [first, second, other]) hub.register(ws);
    const ticket = hub.issueTicket("dev_0000000000000001");
    expect(hub.closeDevice("dev_0000000000000001", "revoked")).toBe(2);
    for (const ws of [first, second]) {
      expect(ws.messages().at(-1)?.type).toBe("session.revoked");
      expect(ws.closed?.code).toBe(4001);
    }
    expect(other.closed).toBeNull();
    expect(hub.redeemTicket(ticket.ticket, "dev_0000000000000001")).toBe(false);
  });
});
