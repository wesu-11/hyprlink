import { randomBytes } from "node:crypto";
import {
  PhoneWsClientMessageSchema,
  PhoneWsServerMessageSchema,
  WS_TICKET_TTL_MS,
  type DesktopDelta,
  type DesktopStateSnapshot,
  type PhoneWsServerMessage,
  type PresenterTimer,
  type WsTicket,
} from "@hyprlink/protocol";
import type { Logger } from "../util/log.ts";

/**
 * Authenticated phone WebSocket sessions.
 *
 * The browser cannot set an Authorization header on a WebSocket, so it first
 * obtains a short-lived, single-use ticket over the authenticated HTTPS API.
 * The persistent device credential (an HttpOnly cookie) is still required for
 * the upgrade and for issuing the ticket; the ticket itself is never a
 * long-lived bearer token and never appears in logs.
 */

/** Inbound messages are small commands, never state. */
export const MAX_WS_CLIENT_MESSAGE_BYTES = 16 * 1024;
/** Outbound snapshots can carry the whole desktop; inbound limits do not apply. */
export const MAX_WS_SERVER_MESSAGE_BYTES = 4 * 1024 * 1024;

export interface WsClientData {
  deviceId: string;
  snapshotSent: boolean;
  pendingDeltas: DesktopDelta[];
  invalidMessages: number;
  connectedAtMs: number;
}

/** Structural subset of Bun's ServerWebSocket used by the hub. */
export interface WsLike {
  data: WsClientData;
  send(data: string): number | void;
  close(code?: number, reason?: string): void;
}

export interface PhoneWsHubOptions {
  logger: Logger;
  snapshot: () => DesktopStateSnapshot;
  now?: () => number;
  maxClients?: number;
  maxClientsPerDevice?: number;
  maxPendingDeltas?: number;
  ticketTtlMs?: number;
}

interface TicketRecord {
  deviceId: string;
  expiresAtMs: number;
}

export class PhoneWsHub {
  readonly #logger: Logger;
  readonly #snapshot: () => DesktopStateSnapshot;
  readonly #now: () => number;
  readonly #maxClients: number;
  readonly #maxClientsPerDevice: number;
  readonly #maxPendingDeltas: number;
  readonly #ticketTtlMs: number;
  readonly #tickets = new Map<string, TicketRecord>();
  readonly #clients = new Map<string, Set<WsLike>>();

  constructor(options: PhoneWsHubOptions) {
    this.#logger = options.logger;
    this.#snapshot = options.snapshot;
    this.#now = options.now ?? Date.now;
    this.#maxClients = options.maxClients ?? 64;
    this.#maxClientsPerDevice = options.maxClientsPerDevice ?? 4;
    this.#maxPendingDeltas = options.maxPendingDeltas ?? 256;
    this.#ticketTtlMs = options.ticketTtlMs ?? WS_TICKET_TTL_MS;
  }

  get clientCount(): number {
    let count = 0;
    for (const sockets of this.#clients.values()) count += sockets.size;
    return count;
  }

  clientsForDevice(deviceId: string): number {
    return this.#clients.get(deviceId)?.size ?? 0;
  }

  issueTicket(deviceId: string): WsTicket {
    this.#pruneTickets();
    const ticket = `wst_${randomBytes(16).toString("hex")}`;
    const expiresAtMs = this.#now() + this.#ticketTtlMs;
    this.#tickets.set(ticket, { deviceId, expiresAtMs });
    return { ticket, expiresAtEpochMs: expiresAtMs, path: "/api/v1/ws" };
  }

  /** Redeems a ticket exactly once for the device that requested it. */
  redeemTicket(ticket: string, deviceId: string): boolean {
    this.#pruneTickets();
    const record = this.#tickets.get(ticket);
    if (record === undefined) return false;
    this.#tickets.delete(ticket);
    if (record.deviceId !== deviceId || record.expiresAtMs <= this.#now()) return false;
    return true;
  }

  canRegister(deviceId: string): boolean {
    return (
      this.clientCount < this.#maxClients &&
      (this.#clients.get(deviceId)?.size ?? 0) < this.#maxClientsPerDevice
    );
  }

  register(ws: WsLike): boolean {
    if (!this.canRegister(ws.data.deviceId)) return false;
    let sockets = this.#clients.get(ws.data.deviceId);
    if (sockets === undefined) {
      sockets = new Set();
      this.#clients.set(ws.data.deviceId, sockets);
    }
    sockets.add(ws);
    return true;
  }

  unregister(ws: WsLike): void {
    const sockets = this.#clients.get(ws.data.deviceId);
    if (sockets === undefined) return;
    sockets.delete(ws);
    if (sockets.size === 0) this.#clients.delete(ws.data.deviceId);
  }

  /** Sends a full snapshot and replays deltas that postdate it. */
  sendSnapshot(ws: WsLike): void {
    const snapshot = this.#snapshot();
    if (!this.#send(ws, { type: "state.snapshot", snapshot })) return;
    ws.data.snapshotSent = true;
    const buffered = ws.data.pendingDeltas.filter(
      (delta) => delta.revision > snapshot.revision,
    );
    ws.data.pendingDeltas = [];
    for (const delta of buffered) {
      if (!this.#send(ws, { type: "state.delta", delta })) return;
    }
  }

  broadcastDelta(delta: DesktopDelta): void {
    for (const sockets of this.#clients.values()) {
      for (const ws of sockets) {
        if (ws.data.snapshotSent) {
          this.#send(ws, { type: "state.delta", delta });
          continue;
        }
        ws.data.pendingDeltas.push(delta);
        if (ws.data.pendingDeltas.length > this.#maxPendingDeltas) {
          this.#logger.warn("closing a phone WebSocket that fell too far behind");
          ws.close(4000, "resync required");
        }
      }
    }
  }

  broadcastPresenter(presenter: PresenterTimer): void {
    for (const sockets of this.#clients.values()) {
      for (const ws of sockets) {
        this.#send(ws, { type: "presenter.changed", presenter });
      }
    }
  }

  broadcastSnapshot(snapshot: DesktopStateSnapshot): void {
    for (const sockets of this.#clients.values()) {
      for (const ws of sockets) this.#send(ws, { type: "state.snapshot", snapshot });
    }
  }

  handleMessage(ws: WsLike, raw: string | Buffer): void {
    const bytes = typeof raw === "string" ? Buffer.byteLength(raw) : raw.byteLength;
    if (bytes > MAX_WS_CLIENT_MESSAGE_BYTES) {
      ws.close(1009, "message too large");
      return;
    }
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(typeof raw === "string" ? raw : raw.toString("utf8"));
    } catch {
      this.#invalid(ws, "message is not valid JSON");
      return;
    }
    const message = PhoneWsClientMessageSchema.safeParse(parsedJson);
    if (!message.success) {
      this.#invalid(ws, "unsupported message");
      return;
    }
    if (message.data.type === "state.refresh") {
      this.sendSnapshot(ws);
    } else {
      this.#send(ws, { type: "pong" });
    }
  }

  /** Tells every socket of a device that its credential is gone, then closes. */
  closeDevice(deviceId: string, reason: string): number {
    for (const [ticket, record] of this.#tickets) {
      if (record.deviceId === deviceId) this.#tickets.delete(ticket);
    }
    const sockets = this.#clients.get(deviceId);
    if (sockets === undefined) return 0;
    this.#clients.delete(deviceId);
    for (const ws of sockets) {
      this.#send(ws, { type: "session.revoked", reason });
      ws.close(4001, "session revoked");
    }
    return sockets.size;
  }

  closeAll(): void {
    for (const deviceId of [...this.#clients.keys()]) {
      this.closeDevice(deviceId, "server stopping");
    }
    this.#tickets.clear();
  }

  #invalid(ws: WsLike, message: string): void {
    ws.data.invalidMessages += 1;
    this.#send(ws, { type: "error", code: "BAD_MESSAGE", message });
    if (ws.data.invalidMessages >= 5) ws.close(1008, "too many invalid messages");
  }

  #send(ws: WsLike, message: PhoneWsServerMessage): boolean {
    const encoded = JSON.stringify(PhoneWsServerMessageSchema.parse(message));
    if (Buffer.byteLength(encoded) > MAX_WS_SERVER_MESSAGE_BYTES) {
      this.#logger.error("dropping oversized phone WebSocket message", {
        type: message.type,
      });
      return false;
    }
    try {
      ws.send(encoded);
      return true;
    } catch (error) {
      this.#logger.warn("phone WebSocket send failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }

  #pruneTickets(): void {
    const now = this.#now();
    for (const [ticket, record] of this.#tickets) {
      if (record.expiresAtMs <= now) this.#tickets.delete(ticket);
    }
  }
}
