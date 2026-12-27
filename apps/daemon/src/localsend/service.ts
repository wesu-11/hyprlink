import { randomUUID } from "node:crypto";
import {
  DaemonEvents,
  DeviceViewSchema,
  EngineEvents,
  EngineMethods,
  IncomingResolveOutcomeSchema,
  LocalSendEngineSnapshotSchema,
  LocalSendPairResultSchema,
  LocalSendForgetResultSchema,
  LocalSendSendResultSchema,
  LocalSendCancelResultSchema,
  PairedDevicesResultSchema,
  type EngineHealth,
  type IncomingResolveOutcome,
  type PairedDevicesResult,
  type SendTarget,
} from "@hyprlink/protocol";
import type { EngineClient, EngineClientEvent } from "../ipc/engine-client.ts";
import { EngineUnavailableError } from "../ipc/engine-client.ts";
import { RequestError } from "../ipc/errors.ts";
import { canonicalJson } from "../util/canonical.ts";
import type { DaemonConfig } from "../config/schema.ts";
import type { Logger } from "../util/log.ts";
import { backoffDelay } from "../util/backoff.ts";
import { LocalSendState, parseEngineEvent } from "./state.ts";

/** How many client request ids are remembered for engine idempotency. */
const MAX_FORWARD_IDS = 256;

/**
 * The slice of {@link EngineClient} the LocalSend bridge needs.
 *
 * Declared as an interface so the bridge can be tested against a scripted
 * engine link without a real socket; `EngineClient` satisfies it.
 */
export interface EngineLink {
  readonly health: EngineHealth;
  onEvent(listener: (event: EngineClientEvent) => void): () => void;
  onConnectionChange(listener: (health: EngineHealth) => void): () => void;
  start(): void;
  stop(): void;
  request<T = unknown>(method: string, params?: Record<string, unknown>): Promise<T>;
  requestWithId<T = unknown>(
    id: string,
    method: string,
    params?: Record<string, unknown>,
  ): Promise<T>;
}

export interface LocalSendServiceOptions {
  client: EngineLink;
  state: LocalSendState;
  logger: Logger;
  settings: () => DaemonConfig;
  /** Current approved quick-share roots (validated by the engine too). */
  shareRoots: () => string[];
  /** Publishes an event to registered daemon clients. */
  onEvent: (event: string, data: Record<string, unknown>) => void;
  randomId?: () => string;
}

/**
 * Bridges the daemon to the LocalSend engine.
 *
 * Owns event projection into {@link LocalSendState}, the reconnect/resync
 * cycle, settings push and the typed command surface. The engine stays the
 * source of truth; the daemon never implements LocalSend protocol behaviour.
 */
export class LocalSendService {
  readonly #client: EngineLink;
  readonly #state: LocalSendState;
  readonly #logger: Logger;
  readonly #settings: () => DaemonConfig;
  readonly #shareRoots: () => string[];
  readonly #onEvent: (event: string, data: Record<string, unknown>) => void;
  readonly #randomId: () => string;
  readonly #forwardIds = new Map<string, string>();
  #unsubscribeEvent: (() => void) | undefined;
  #unsubscribeConnection: (() => void) | undefined;
  #started = false;
  #stopping = false;
  /** Invalidates an in-flight resync loop on disconnect/stop/reconnect. */
  #resyncGeneration = 0;

  constructor(options: LocalSendServiceOptions) {
    this.#client = options.client;
    this.#state = options.state;
    this.#logger = options.logger;
    this.#settings = options.settings;
    this.#shareRoots = options.shareRoots;
    this.#onEvent = options.onEvent;
    this.#randomId = options.randomId ?? randomUUID;
  }

  get state(): LocalSendState {
    return this.#state;
  }

  get health(): EngineHealth {
    return this.#client.health;
  }

  start(): void {
    if (this.#started) return;
    this.#started = true;
    this.#stopping = false;
    this.#unsubscribeEvent = this.#client.onEvent((event) => this.#handleEvent(event));
    this.#unsubscribeConnection = this.#client.onConnectionChange((health) =>
      this.#handleConnection(health),
    );
    this.#client.start();
  }

  stop(): void {
    this.#stopping = true;
    this.#resyncGeneration += 1;
    this.#unsubscribeEvent?.();
    this.#unsubscribeConnection?.();
    this.#unsubscribeEvent = undefined;
    this.#unsubscribeConnection = undefined;
    this.#client.stop();
    this.#started = false;
  }

  #handleConnection(health: EngineHealth): void {
    this.#logger.debug("engine link changed", { state: health.state });
    if (health.state === "connected") {
      this.#state.setEngineHealth(health);
      this.#publishStatus();
      void this.#resync();
    } else {
      // Invalidate any in-flight resync loop before clearing volatile state,
      // so it can neither apply a stale snapshot nor keep requesting.
      this.#resyncGeneration += 1;
      this.#state.markEngineDisconnected(health);
      this.#publishStatus();
      this.#onEvent(DaemonEvents.StateSnapshot, this.#state.snapshot());
    }
  }

  /**
   * Pushes daemon settings and share roots, then re-reads the snapshot.
   *
   * Retried with backoff while the link stays connected. A one-shot failure
   * (a request timing out under load, a transiently invalid snapshot) must
   * not strand clients without a connected snapshot until the next reconnect:
   * the health channel only reports state *changes*, so a link that stays
   * connected would never trigger another resync. The loop stops as soon as
   * the generation changes (disconnect/stop) or the link drops.
   */
  async #resync(): Promise<void> {
    const generation = ++this.#resyncGeneration;
    const stale = (): boolean =>
      this.#stopping ||
      generation !== this.#resyncGeneration ||
      this.#client.health.state !== "connected";
    let attempt = 0;
    while (!stale()) {
      attempt += 1;
      try {
        await this.applySettings();
        if (stale()) return;
        // Probe saved paired channels so a paired device is rediscovered after
        // an engine or daemon restart without waiting for its announcement.
        await this.#client.request(EngineMethods.RefreshDiscovery);
        if (stale()) return;
        const raw = await this.#client.request(EngineMethods.Snapshot);
        // No await between this check and applying the snapshot, so a
        // disconnect cannot interleave and leave stale state behind.
        if (stale()) return;
        const parsed = LocalSendEngineSnapshotSchema.safeParse(raw);
        if (!parsed.success) {
          throw new Error(
            `engine snapshot failed validation: ${parsed.error.issues
              .map((issue) => issue.message)
              .join("; ")}`,
          );
        }
        this.#state.applySnapshot(parsed.data);
        this.#onEvent(DaemonEvents.StateSnapshot, this.#state.snapshot());
        this.#publishStatus();
        return;
      } catch (error) {
        if (stale()) return;
        const delayMs = backoffDelay(attempt);
        this.#logger.warn("engine resync failed; will retry while connected", {
          attempt,
          delayMs,
          error: messageOf(error),
        });
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs));
      }
    }
  }

  /** Sends the current daemon settings and approved roots to the engine. */
  async applySettings(): Promise<void> {
    const config = this.#settings();
    const params: Record<string, unknown> = {
      autoAcceptPaired: config.localsend.auto_accept_paired,
      offerTimeoutSecs: config.localsend.offer_timeout_seconds,
    };
    if (config.localsend.receive_directory !== "") {
      params["receiveDir"] = config.localsend.receive_directory;
    } else {
      params["resetReceiveDir"] = true;
    }
    await this.#client.request(EngineMethods.UpdateSettings, params);
    await this.#client.request(EngineMethods.SetShareRoots, {
      roots: this.#shareRoots(),
    });
  }

  #handleEvent(event: EngineClientEvent): void {
    const parsed = parseEngineEvent(event.name, event.data);
    if (parsed === null) {
      this.#logger.debug("ignoring unknown or invalid engine event", { event: event.name });
      return;
    }
    if (!this.#state.applyParsed(parsed)) return;

    switch (parsed.kind) {
      case "snapshot":
        this.#onEvent(DaemonEvents.StateSnapshot, this.#state.snapshot());
        this.#publishStatus();
        break;
      case "status":
        this.#publishStatus();
        break;
      case "device": {
        const name =
          event.name === EngineEvents.DeviceDiscovered
            ? DaemonEvents.LocalSendDeviceDiscovered
            : DaemonEvents.LocalSendDeviceUpdated;
        this.#onEvent(name, parsed.device);
        break;
      }
      case "expired":
        this.#onEvent(DaemonEvents.LocalSendDeviceExpired, {
          fingerprint: parsed.fingerprint,
        });
        break;
      case "incoming":
        this.#onEvent(DaemonEvents.LocalSendIncomingRequest, parsed.offer);
        break;
      case "resolved":
        this.#onEvent(DaemonEvents.LocalSendIncomingResolved, parsed.resolved);
        break;
      case "transfer": {
        const name = transferEventName(event.name);
        if (name !== null) this.#onEvent(name, parsed.transfer);
        break;
      }
    }
  }

  #publishStatus(): void {
    this.#onEvent(DaemonEvents.LocalSendEngineStatus, this.#state.statusResult());
  }

  #engineRequestId(
    method: string,
    clientRequestId: string,
    params: Record<string, unknown>,
  ): string {
    const key = `${method}\u0000${clientRequestId}\u0000${canonicalJson(params)}`;
    const existing = this.#forwardIds.get(key);
    if (existing !== undefined) return existing;
    const id = `qs-${this.#randomId()}`.slice(0, 128);
    this.#forwardIds.set(key, id);
    if (this.#forwardIds.size > MAX_FORWARD_IDS) {
      const oldest = this.#forwardIds.keys().next().value;
      if (oldest !== undefined) this.#forwardIds.delete(oldest);
    }
    return id;
  }

  async #call<T>(
    method: string,
    params: Record<string, unknown> = {},
    requestId?: string,
  ): Promise<T> {
    try {
      return requestId === undefined
        ? await this.#client.request<T>(method, params)
        : await this.#client.requestWithId<T>(requestId, method, params);
    } catch (error) {
      throw toRequestError(error);
    }
  }

  async #callIdempotent<T>(
    method: string,
    clientRequestId: string,
    params: Record<string, unknown>,
  ): Promise<T> {
    const requestId = this.#engineRequestId(method, clientRequestId, params);
    return this.#call<T>(method, params, requestId);
  }

  // ----- LocalSend commands -----

  async refreshDiscovery(): Promise<{ refreshing: boolean }> {
    return await this.#call(EngineMethods.RefreshDiscovery);
  }

  async discover(host: string, port: number): Promise<unknown> {
    const raw = await this.#call(EngineMethods.Discover, { host, port });
    return DeviceViewSchema.parse(raw);
  }

  async decideIncoming(params: {
    requestId: string;
    accept: boolean;
    fileIds?: string[];
  }): Promise<IncomingResolveOutcome> {
    const raw = await this.#call(EngineMethods.DecideIncoming, {
      requestId: params.requestId,
      accept: params.accept,
      ...(params.fileIds === undefined ? {} : { fileIds: params.fileIds }),
    });
    return IncomingResolveOutcomeSchema.parse(raw);
  }

  /** Declines every pending offer (used when no desktop UI is connected). */
  async declineAllPending(reason: string): Promise<number> {
    const offers = this.#state.incomingResult().offers;
    let declined = 0;
    for (const offer of offers) {
      try {
        const outcome = await this.decideIncoming({ requestId: offer.requestId, accept: false });
        if (outcome.outcome === "declined") declined += 1;
      } catch (error) {
        this.#logger.warn("could not decline a pending offer", {
          requestId: offer.requestId,
          reason,
          error: messageOf(error),
        });
      }
    }
    return declined;
  }

  async sendSelectedFiles(
    params: { target: SendTarget; paths: string[] },
    clientRequestId: string,
  ): Promise<{ transferId: string }> {
    if (params.target.fingerprint === undefined) {
      throw new RequestError("BAD_REQUEST", "a discovered device fingerprint is required");
    }
    const engineParams = {
      target: { fingerprint: params.target.fingerprint },
      paths: params.paths,
    };
    const raw = await this.#callIdempotent(
      EngineMethods.Send,
      clientRequestId,
      engineParams,
    );
    return LocalSendSendResultSchema.parse(raw);
  }

  async sendArtifact(
    params: { artifactId: string; path: string; fingerprint: string },
    clientRequestId: string,
  ): Promise<{ transferId: string }> {
    const engineParams = {
      artifactId: params.artifactId,
      path: params.path,
      target: { fingerprint: params.fingerprint, requirePaired: true },
    };
    const raw = await this.#callIdempotent(
      EngineMethods.SendArtifact,
      clientRequestId,
      engineParams,
    );
    return LocalSendSendResultSchema.parse(raw);
  }

  async sendClipboardFiles(
    params: { paths: string[]; fingerprint: string },
    clientRequestId: string,
  ): Promise<{ transferId: string }> {
    const engineParams = {
      paths: params.paths,
      target: { fingerprint: params.fingerprint, requirePaired: true },
    };
    const raw = await this.#callIdempotent(
      EngineMethods.SendClipboardFiles,
      clientRequestId,
      engineParams,
    );
    return LocalSendSendResultSchema.parse(raw);
  }

  async cancelTransfer(transferId: string): Promise<{ cancelled: boolean }> {
    const raw = await this.#call(EngineMethods.CancelTransfer, { transferId });
    return LocalSendCancelResultSchema.parse(raw);
  }

  async listPaired(): Promise<PairedDevicesResult> {
    const raw = await this.#call(EngineMethods.ListPaired);
    return PairedDevicesResultSchema.parse(raw);
  }

  async pairDevice(fingerprint: string): Promise<{ paired: boolean }> {
    const raw = await this.#call(EngineMethods.PairDevice, { fingerprint });
    return LocalSendPairResultSchema.parse(raw);
  }

  async forgetDevice(fingerprint: string): Promise<{ removed: boolean }> {
    const raw = await this.#call(EngineMethods.ForgetPaired, { fingerprint });
    return LocalSendForgetResultSchema.parse(raw);
  }
}

function transferEventName(engineEvent: string): string | null {
  switch (engineEvent) {
    case EngineEvents.TransferStarted:
      return DaemonEvents.LocalSendTransferStarted;
    case EngineEvents.TransferProgress:
      return DaemonEvents.LocalSendTransferProgress;
    case EngineEvents.TransferCompleted:
      return DaemonEvents.LocalSendTransferCompleted;
    case EngineEvents.TransferFailed:
      return DaemonEvents.LocalSendTransferFailed;
    case EngineEvents.TransferCancelled:
      return DaemonEvents.LocalSendTransferCancelled;
    default:
      return null;
  }
}

function toRequestError(error: unknown): RequestError {
  if (error instanceof EngineUnavailableError) {
    return new RequestError("ENGINE_UNAVAILABLE", error.message);
  }
  return new RequestError(
    "LOCALSEND_ERROR",
    error instanceof Error ? error.message : String(error),
  );
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
