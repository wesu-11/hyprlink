import {
  DeviceExpiredEventSchema,
  DeviceViewSchema,
  EngineEvents,
  IncomingOfferSchema,
  IncomingResolvedEventSchema,
  LocalSendEngineSnapshotSchema,
  LocalSendStatusSchema,
  TransferRecordSchema,
  type DeviceView,
  type EngineHealth,
  type IncomingOffer,
  type IncomingResolvedEvent,
  type LocalSendEngineSnapshot,
  type LocalSendDevicesResult,
  type LocalSendIncomingResult,
  type LocalSendStateSnapshot,
  type LocalSendStatus,
  type LocalSendStatusResult,
  type LocalSendTransfersResult,
  type TransferRecord,
  type UnconfirmedDeviceView,
} from "@hyprlink/protocol";

/**
 * A parsed engine event, tagged by what it changes.
 *
 * Parsing and applying are separate so the daemon can forward exactly the
 * validated payload instead of re-parsing or forwarding raw engine data.
 */
export type ParsedEngineEvent =
  | { kind: "snapshot"; snapshot: LocalSendEngineSnapshot }
  | { kind: "status"; status: LocalSendStatus }
  | { kind: "device"; device: DeviceView }
  | { kind: "expired"; fingerprint: string }
  | { kind: "incoming"; offer: IncomingOffer }
  | { kind: "resolved"; resolved: IncomingResolvedEvent }
  | { kind: "transfer"; transfer: TransferRecord };

/** Validates one engine event payload; null for unknown or invalid events. */
export function parseEngineEvent(
  name: string,
  data: Record<string, unknown>,
): ParsedEngineEvent | null {
  switch (name) {
    case EngineEvents.Snapshot: {
      const parsed = LocalSendEngineSnapshotSchema.safeParse(data);
      return parsed.success ? { kind: "snapshot", snapshot: parsed.data } : null;
    }
    case EngineEvents.Status: {
      const parsed = LocalSendStatusSchema.safeParse(data);
      return parsed.success ? { kind: "status", status: parsed.data } : null;
    }
    case EngineEvents.DeviceDiscovered:
    case EngineEvents.DeviceUpdated: {
      const parsed = DeviceViewSchema.safeParse(data);
      return parsed.success ? { kind: "device", device: parsed.data } : null;
    }
    case EngineEvents.DeviceExpired: {
      const parsed = DeviceExpiredEventSchema.safeParse(data);
      return parsed.success ? { kind: "expired", fingerprint: parsed.data.fingerprint } : null;
    }
    case EngineEvents.IncomingRequest: {
      const parsed = IncomingOfferSchema.safeParse(data);
      return parsed.success ? { kind: "incoming", offer: parsed.data } : null;
    }
    case EngineEvents.IncomingResolved: {
      const parsed = IncomingResolvedEventSchema.safeParse(data);
      return parsed.success ? { kind: "resolved", resolved: parsed.data } : null;
    }
    case EngineEvents.TransferStarted:
    case EngineEvents.TransferProgress:
    case EngineEvents.TransferCompleted:
    case EngineEvents.TransferFailed:
    case EngineEvents.TransferCancelled: {
      const parsed = TransferRecordSchema.safeParse(data);
      return parsed.success ? { kind: "transfer", transfer: parsed.data } : null;
    }
    default:
      return null;
  }
}

/**
 * One consistent projection of the LocalSend engine state.
 *
 * Every applied snapshot, event or engine-health change increments
 * `revision`. Clients must ignore payloads older than the revision they hold,
 * so a slow request response can never overwrite a newer event.
 */
export class LocalSendState {
  #revision = 0;
  #engine: EngineHealth;
  #status: LocalSendStatus | null = null;
  #devices = new Map<string, DeviceView>();
  #unconfirmed = new Map<string, UnconfirmedDeviceView>();
  #incoming = new Map<string, IncomingOffer>();
  #transfers = new Map<string, TransferRecord>();

  constructor(engine: EngineHealth) {
    this.#engine = engine;
  }

  get revision(): number {
    return this.#revision;
  }

  get engine(): EngineHealth {
    return { ...this.#engine };
  }

  /** Replaces the whole projection with an engine snapshot. */
  applySnapshot(snapshot: LocalSendEngineSnapshot): boolean {
    this.#status = snapshot.status;
    this.#devices = new Map(snapshot.devices.map((device) => [device.fingerprint, device]));
    this.#unconfirmed = new Map(
      snapshot.unconfirmed.map((device) => [device.fingerprint, device]),
    );
    this.#incoming = new Map(snapshot.incoming.map((offer) => [offer.requestId, offer]));
    this.#transfers = new Map(
      snapshot.transfers.map((transfer) => [transfer.transferId, transfer]),
    );
    this.#revision += 1;
    return true;
  }

  /**
   * Applies one engine event. Returns false for unknown events or payloads
   * that fail validation; the caller logs and drops those.
   */
  applyEvent(name: string, data: Record<string, unknown>): boolean {
    const parsed = parseEngineEvent(name, data);
    if (parsed === null) return false;
    return this.applyParsed(parsed);
  }

  applyParsed(event: ParsedEngineEvent): boolean {
    switch (event.kind) {
      case "snapshot":
        return this.applySnapshot(event.snapshot);
      case "status":
        this.#status = event.status;
        break;
      case "device":
        this.#unconfirmed.delete(event.device.fingerprint);
        this.#devices.set(event.device.fingerprint, event.device);
        break;
      case "expired":
        this.#devices.delete(event.fingerprint);
        this.#unconfirmed.delete(event.fingerprint);
        break;
      case "incoming":
        this.#incoming.set(event.offer.requestId, event.offer);
        break;
      case "resolved":
        this.#incoming.delete(event.resolved.requestId);
        break;
      case "transfer":
        this.#transfers.set(event.transfer.transferId, event.transfer);
        break;
    }
    this.#revision += 1;
    return true;
  }

  /** Updates engine health; returns true when it changed. */
  setEngineHealth(health: EngineHealth): boolean {
    const before = JSON.stringify(this.#engine);
    this.#engine = { ...health };
    if (JSON.stringify(this.#engine) === before) return false;
    this.#revision += 1;
    return true;
  }

  /**
   * The engine link is gone: discovery data and pending offers are no longer
   * valid. Transfer history is kept, marked by the disconnected engine health.
   */
  markEngineDisconnected(health: EngineHealth): boolean {
    const changed =
      this.setEngineHealth(health) ||
      this.#status !== null ||
      this.#devices.size > 0 ||
      this.#unconfirmed.size > 0 ||
      this.#incoming.size > 0;
    this.#status = null;
    this.#devices.clear();
    this.#unconfirmed.clear();
    this.#incoming.clear();
    if (changed) this.#revision += 1;
    return changed;
  }

  snapshot(): LocalSendStateSnapshot {
    return {
      revision: this.#revision,
      engine: { ...this.#engine },
      status: this.#status,
      devices: this.#sortedDevices(),
      unconfirmed: this.#sortedUnconfirmed(),
      incoming: this.#sortedIncoming(),
      transfers: this.#sortedTransfers(),
    };
  }

  devicesResult(): LocalSendDevicesResult {
    return {
      revision: this.#revision,
      devices: this.#sortedDevices(),
      unconfirmed: this.#sortedUnconfirmed(),
    };
  }

  incomingResult(): LocalSendIncomingResult {
    return { revision: this.#revision, offers: this.#sortedIncoming() };
  }

  transfersResult(): LocalSendTransfersResult {
    return { revision: this.#revision, transfers: this.#sortedTransfers() };
  }

  statusResult(): LocalSendStatusResult {
    return { revision: this.#revision, engine: { ...this.#engine }, status: this.#status };
  }

  deviceByFingerprint(fingerprint: string): DeviceView | null {
    return this.#devices.get(fingerprint) ?? null;
  }

  #sortedDevices(): DeviceView[] {
    return [...this.#devices.values()].sort((left, right) =>
      left.alias.localeCompare(right.alias),
    );
  }

  #sortedUnconfirmed(): UnconfirmedDeviceView[] {
    return [...this.#unconfirmed.values()].sort((left, right) =>
      left.alias.localeCompare(right.alias),
    );
  }

  #sortedIncoming(): IncomingOffer[] {
    return [...this.#incoming.values()].sort(
      (left, right) => left.expiresAtEpochMs - right.expiresAtEpochMs,
    );
  }

  #sortedTransfers(): TransferRecord[] {
    return [...this.#transfers.values()].sort(
      (left, right) => right.startedEpochMs - left.startedEpochMs,
    );
  }
}
