import { chmodSync, existsSync, lstatSync, mkdirSync, unlinkSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";
import { z } from "zod";
import {
  ClientRegisterParamsSchema,
  ClientRegisterResultSchema,
  DaemonCapabilitiesSchema,
  DaemonEvents,
  DaemonMethods,
  DaemonStatusResultSchema,
  DesktopActionRequestSchema,
  EngineGetStatusResultSchema,
  LineFramer,
  PairingApproveParamsSchema,
  PairingRejectParamsSchema,
  PhoneDeviceRevokeParamsSchema,
  PhoneDeviceSetPermissionsParamsSchema,
  Phase4InvokeParamsSchema,
  ProtocolError,
  decodeEnvelope,
  encodeEnvelope,
  makeError,
  makeEvent,
  makeResult,
  type ClientRole,
  type DaemonCapabilities,
  type DaemonStatusResult,
  type DesktopActionRequest,
  type DesktopActionResult,
  type DesktopStateSnapshot,
  type EngineGetStatusResult,
  type Envelope,
  type LocalSendCancelResult,
  type LocalSendDecideIncomingParams,
  type LocalSendDevicesResult,
  type LocalSendDiscoverParams,
  type LocalSendForgetResult,
  type LocalSendIncomingResult,
  type LocalSendOpenReceiveFolderResult,
  type LocalSendPairResult,
  type LocalSendSendParams,
  type LocalSendSendResult,
  type LocalSendSetDefaultPeerResult,
  type LocalSendStateSnapshot,
  type LocalSendStatusResult,
  type LocalSendTransfersResult,
  type PairedDevicesResult,
  type PairingChallenge,
  type PairingOverview,
  type PhoneDevice,
  type PhoneTlsInfo,
  type Phase4InvokeResult,
  type QuickShareArtifactsResult,
  type QuickShareResult,
  type RequestEnvelope,
  type ResponseEnvelope,
  type SettingsUpdateParams,
  type SettingsView,
} from "@hyprlink/protocol";
import type { Logger } from "../util/log.ts";
import { RequestError } from "./errors.ts";

/** Everything the socket server exposes to local clients. */
export interface DaemonIpcHandlers {
  status(): DaemonStatusResult;
  capabilities(): DaemonCapabilities;
  engineStatus(): EngineGetStatusResult;
  localsend: {
    getSnapshot(): LocalSendStateSnapshot;
    getStatus(): LocalSendStatusResult;
    listDevices(): LocalSendDevicesResult;
    refreshDiscovery(): Promise<unknown>;
    discover(params: LocalSendDiscoverParams): Promise<unknown>;
    listIncoming(): LocalSendIncomingResult;
    decideIncoming(params: LocalSendDecideIncomingParams): Promise<unknown>;
    sendSelectedFiles(
      params: LocalSendSendParams,
      requestId: string,
    ): Promise<LocalSendSendResult>;
    cancelTransfer(transferId: string): Promise<LocalSendCancelResult>;
    listTransfers(): LocalSendTransfersResult;
    listPaired(): Promise<PairedDevicesResult>;
    pairDevice(fingerprint: string): Promise<LocalSendPairResult>;
    forgetDevice(fingerprint: string): Promise<LocalSendForgetResult>;
    openReceiveFolder(): Promise<LocalSendOpenReceiveFolderResult>;
    setDefaultPeer(fingerprint: string): Promise<LocalSendSetDefaultPeerResult>;
    listQuickShareArtifacts(): QuickShareArtifactsResult;
    quickShareArtifact(artifactId: string, requestId: string): Promise<QuickShareResult>;
    quickShareClipboard(requestId: string): Promise<QuickShareResult>;
    quickShareRecent(
      source: "screenshot" | "recent-download",
      requestId: string,
    ): Promise<QuickShareResult>;
  };
  settings: {
    get(): SettingsView;
    update(params: SettingsUpdateParams): Promise<SettingsView>;
  };
  phase4: {
    invoke(params: { action: string; params: Record<string, unknown> }): Promise<Phase4InvokeResult>;
    getState(): unknown;
  };
  hyprland: {
    getSnapshot(): DesktopStateSnapshot;
    action(params: DesktopActionRequest): Promise<DesktopActionResult>;
  };
  phone: {
    getStatus(): PairingOverview;
    setEnabled(enabled: boolean): PairingOverview | Promise<PairingOverview>;
    getTlsInfo(): PhoneTlsInfo | null;
    startPairing(): PairingChallenge;
    cancelPairing(): PairingOverview;
    approve(claimId: string): PhoneDevice;
    reject(claimId: string): PairingOverview;
    listDevices(): { devices: PhoneDevice[] };
    revokeDevice(deviceId: string): { revoked: boolean };
    setPermissions(
      deviceId: string,
      permissions: PhoneDevice["permissions"],
    ): PhoneDevice;
  };
}

export interface DaemonIpcServerOptions {
  socketPath: string;
  logger: Logger;
  handlers: DaemonIpcHandlers;
  /** Called when the number of registered desktop UIs changes. */
  onDesktopUiClientsChanged?: (count: number) => void;
  maxClients?: number;
  maxQueuedFrames?: number;
}

interface ClientData {
  framer: LineFramer;
  decoder: TextDecoder;
  role: ClientRole | null;
  queue: Promise<void>;
  queued: number;
}

interface MethodContext {
  requestId: string;
  role: ClientRole | null;
  socket: Bun.Socket<ClientData>;
}

/**
 * Access control note: the daemon Unix socket is created with directory mode 0700
 * and file mode 0600 after binding. Since hyprlinkd and all local clients run as
 * the same desktop user, UID-based peer isolation is implicit via the file's
 * uid/gid and operating system permission checks. No additional process-level
 * authentication is needed because the socket is not exposed on a network interface.
 */
interface MethodEntry {
  params: z.ZodType;
  handle: (params: never, context: MethodContext) => unknown | Promise<unknown>;
}

const CONNECT_PROBE_TIMEOUT_MS = 500;
const DEFAULT_MAX_CLIENTS = 16;
const DEFAULT_MAX_QUEUED_FRAMES = 32;
const EMPTY_PARAMS = z.object({}).strict();

/**
 * Unix-domain socket server for local HyprLink clients (CLI, Quickshell).
 *
 * Newline-delimited JSON, versioned envelopes, bounded frames. Requests from
 * one connection are answered in order; registered desktop UIs additionally
 * receive pushed events. Socket permissions (0600 in a 0700 directory) and
 * same-user process isolation are the access control: roles are a presence
 * flag, not authentication.
 */
export class DaemonIpcServer {
  readonly #options: DaemonIpcServerOptions;
  readonly #methods = new Map<string, MethodEntry>();
  readonly #clients = new Set<Bun.Socket<ClientData>>();
  readonly #uiClients = new Set<Bun.Socket<ClientData>>();
  #server: Bun.UnixSocketListener<ClientData> | undefined;
  /** True only when this instance successfully bound the socket path. */
  #ownsSocket = false;

  constructor(options: DaemonIpcServerOptions) {
    this.#options = options;
    this.#registerMethods();
  }

  get socketPath(): string {
    return this.#options.socketPath;
  }

  get desktopUiClients(): number {
    return this.#uiClients.size;
  }

  /** Pushes one event to every registered desktop UI. */
  broadcast(event: string, data: Record<string, unknown>): void {
    if (this.#uiClients.size === 0) return;
    let frame: string;
    try {
      frame = encodeEnvelope(makeEvent(event, data));
    } catch (error) {
      this.#options.logger.error("dropping oversized daemon event", {
        event,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    for (const socket of this.#uiClients) {
      try {
        socket.write(frame);
      } catch (error) {
        this.#options.logger.warn("failed to push event to a client", {
          event,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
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
          if (this.#clients.size >= (this.#options.maxClients ?? DEFAULT_MAX_CLIENTS)) {
            logger.warn("rejecting client: too many connections");
            socket.terminate();
            return;
          }
          socket.data = {
            framer: new LineFramer(),
            decoder: new TextDecoder(),
            role: null,
            queue: Promise.resolve(),
            queued: 0,
          };
          this.#clients.add(socket);
        },
        data: (socket, data) => {
          this.#onData(socket, data);
        },
        close: (socket) => {
          this.#clients.delete(socket);
          if (socket.data?.role !== null && socket.data?.role !== undefined) {
            this.#uiClients.delete(socket);
            this.#options.onDesktopUiClientsChanged?.(this.#uiClients.size);
          }
        },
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
    this.#clients.clear();
    const hadUi = this.#uiClients.size > 0;
    this.#uiClients.clear();
    if (hadUi) this.#options.onDesktopUiClientsChanged?.(0);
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

  #registerMethods(): void {
    const handlers = this.#options.handlers;
    const methods = this.#methods;
    const add = <P>(
      name: string,
      params: z.ZodType<P>,
      handle: (params: P, context: MethodContext) => unknown | Promise<unknown>,
    ): void => {
      methods.set(name, {
        params,
        handle: handle as MethodEntry["handle"],
      });
    };

    add(DaemonMethods.SystemGetStatus, EMPTY_PARAMS, () => handlers.status());
    add(DaemonMethods.SystemGetCapabilities, EMPTY_PARAMS, () => handlers.capabilities());
    add(DaemonMethods.EngineGetStatus, EMPTY_PARAMS, () => handlers.engineStatus());
    add(DaemonMethods.ClientRegister, ClientRegisterParamsSchema, (params, context) => {
      if (context.socket.data.role === null) {
        context.socket.data.role = params.role;
        this.#uiClients.add(context.socket);
        this.#options.onDesktopUiClientsChanged?.(this.#uiClients.size);
      }
      return ClientRegisterResultSchema.parse({
        role: context.socket.data.role,
        desktopUiClients: this.#uiClients.size,
      });
    });

    const ls = handlers.localsend;
    add(DaemonMethods.LocalSendGetSnapshot, EMPTY_PARAMS, () => ls.getSnapshot());
    add(DaemonMethods.LocalSendGetStatus, EMPTY_PARAMS, () => ls.getStatus());
    add(DaemonMethods.LocalSendListDevices, EMPTY_PARAMS, () => ls.listDevices());
    add(DaemonMethods.LocalSendRefreshDiscovery, EMPTY_PARAMS, () => ls.refreshDiscovery());
    add(
      DaemonMethods.LocalSendDiscover,
      z
        .object({ host: z.string().min(1).max(64), port: z.number().int().min(1).max(65535) })
        .strict(),
      (params) => ls.discover(params),
    );
    add(DaemonMethods.LocalSendListIncoming, EMPTY_PARAMS, () => ls.listIncoming());
    add(
      DaemonMethods.LocalSendDecideIncoming,
      z
        .object({
          requestId: z.string().min(1).max(256),
          accept: z.boolean(),
          fileIds: z.array(z.string().min(1).max(256)).max(1000).optional(),
        })
        .strict()
        .refine((value) => value.accept || value.fileIds === undefined, {
          message: "fileIds is only meaningful when accepting",
        }),
      (params) => ls.decideIncoming(params),
    );
    add(
      DaemonMethods.LocalSendSendSelectedFiles,
      z
        .object({
          target: z
            .object({ fingerprint: z.string().regex(/^[0-9a-fA-F]{64}$/) })
            .strict(),
          paths: z.array(z.string().min(1).max(4096)).min(1).max(1000),
        })
        .strict()
        .refine(
          (value) => value.paths.reduce((sum, path) => sum + path.length, 0) <= 512 * 1024,
          { message: "selected paths are too large for one frame" },
        ),
      (params, context) => ls.sendSelectedFiles(params, context.requestId),
    );
    add(
      DaemonMethods.LocalSendCancelTransfer,
      z.object({ transferId: z.string().min(1).max(256) }).strict(),
      (params) => ls.cancelTransfer(params.transferId),
    );
    add(DaemonMethods.LocalSendListTransfers, EMPTY_PARAMS, () => ls.listTransfers());
    add(DaemonMethods.LocalSendListPaired, EMPTY_PARAMS, () => ls.listPaired());
    add(
      DaemonMethods.LocalSendPairDevice,
      z
        .object({
          fingerprint: z
            .string()
            .regex(/^[0-9a-fA-F]{64}$/)
            .transform((value) => value.toUpperCase()),
        })
        .strict(),
      (params) => ls.pairDevice(params.fingerprint),
    );
    add(
      DaemonMethods.LocalSendForgetDevice,
      z
        .object({
          fingerprint: z
            .string()
            .regex(/^[0-9a-fA-F]{64}$/)
            .transform((value) => value.toUpperCase()),
        })
        .strict(),
      (params) => ls.forgetDevice(params.fingerprint),
    );
    add(DaemonMethods.LocalSendOpenReceiveFolder, EMPTY_PARAMS, () => ls.openReceiveFolder());
    add(
      DaemonMethods.LocalSendSetDefaultPeer,
      z.object({ fingerprint: z.string().regex(/^(?:[0-9a-fA-F]{64})?$/) }).strict(),
      (params) => ls.setDefaultPeer(params.fingerprint),
    );
    add(
      DaemonMethods.LocalSendListQuickShareArtifacts,
      EMPTY_PARAMS,
      () => ls.listQuickShareArtifacts(),
    );
    add(
      DaemonMethods.LocalSendQuickShareArtifact,
      z.object({ artifactId: z.string().regex(/^qs_[0-9a-f]{32}$/) }).strict(),
      (params, context) => ls.quickShareArtifact(params.artifactId, context.requestId),
    );
    add(DaemonMethods.LocalSendQuickShareClipboard, EMPTY_PARAMS, (_params, context) =>
      ls.quickShareClipboard(context.requestId),
    );
    add(
      DaemonMethods.LocalSendQuickShareRecent,
      z.object({ source: z.enum(["screenshot", "recent-download"]) }).strict(),
      (params, context) => ls.quickShareRecent(params.source, context.requestId),
    );
    add(DaemonMethods.SettingsGet, EMPTY_PARAMS, () => handlers.settings.get());
    add(
      DaemonMethods.SettingsUpdate,
      z
        .object({
          share: z
            .object({
              screenshotDirectory: z.string().max(4096).optional(),
              downloadsDirectory: z.string().max(4096).optional(),
              localShortcutsEnabled: z.boolean().optional(),
            })
            .strict()
            .optional(),
          localsend: z
            .object({
              receiveDir: z.string().max(4096).optional(),
              autoAcceptPaired: z.boolean().optional(),
              offerTimeoutSecs: z.number().int().min(1).max(3600).optional(),
            })
            .strict()
            .optional(),
          phase4: z
            .object({
              inputEnabled: z.boolean().optional(),
              powerEnabled: z.boolean().optional(),
            })
            .strict()
            .optional(),
        })
        .strict()
        .refine(
          (value) =>
            value.share !== undefined || value.localsend !== undefined || value.phase4 !== undefined,
          { message: "nothing to update" },
        ),
      (params) => handlers.settings.update(params as SettingsUpdateParams),
    );

    const hyprland = handlers.hyprland;
    add(DaemonMethods.HyprlandGetSnapshot, EMPTY_PARAMS, () => hyprland.getSnapshot());
    add(DaemonMethods.HyprlandAction, DesktopActionRequestSchema, (params) =>
      hyprland.action(params),
    );

    const phase4 = handlers.phase4;
    add(DaemonMethods.Phase4Invoke, Phase4InvokeParamsSchema, (params) =>
      phase4.invoke(params),
    );
    add(DaemonMethods.Phase4GetState, EMPTY_PARAMS, () => phase4.getState());

    const phone = handlers.phone;
    add(DaemonMethods.PhoneGetStatus, EMPTY_PARAMS, () => phone.getStatus());
    add(
      DaemonMethods.PhoneSetEnabled,
      z.object({ enabled: z.boolean() }).strict(),
      (params) => phone.setEnabled(params.enabled),
    );
    add(DaemonMethods.PhoneGetTlsInfo, EMPTY_PARAMS, () => phone.getTlsInfo());
    add(DaemonMethods.PairingStart, EMPTY_PARAMS, () => phone.startPairing());
    add(DaemonMethods.PairingCancel, EMPTY_PARAMS, () => phone.cancelPairing());
    add(DaemonMethods.PairingList, EMPTY_PARAMS, () => phone.getStatus());
    add(DaemonMethods.PairingApprove, PairingApproveParamsSchema, (params) =>
      phone.approve(params.claimId),
    );
    add(DaemonMethods.PairingReject, PairingRejectParamsSchema, (params) =>
      phone.reject(params.claimId),
    );
    add(DaemonMethods.DevicesListPhones, EMPTY_PARAMS, () => phone.listDevices());
    add(DaemonMethods.DevicesRevokePhone, PhoneDeviceRevokeParamsSchema, (params) =>
      phone.revokeDevice(params.deviceId),
    );
    add(DaemonMethods.DevicesSetPermissions, PhoneDeviceSetPermissionsParamsSchema, (params) =>
      phone.setPermissions(params.deviceId, params.permissions),
    );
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
      if (socket.data.queued >= (this.#options.maxQueuedFrames ?? DEFAULT_MAX_QUEUED_FRAMES)) {
        this.#send(
          socket,
          makeError("unknown", "BAD_REQUEST", "too many queued requests on this connection"),
        );
        socket.terminate();
        return;
      }
      socket.data.queued += 1;
      socket.data.queue = socket.data.queue
        .then(() => this.#processFrame(socket, frame))
        .catch((error: unknown) => {
          this.#options.logger.error("client request failed", { error: String(error) });
        })
        .finally(() => {
          socket.data.queued -= 1;
        });
    }
  }

  async #processFrame(socket: Bun.Socket<ClientData>, frame: string): Promise<void> {
    let response: ResponseEnvelope;
    let registered = false;
    try {
      const envelope: Envelope = decodeEnvelope(frame);
      if ("method" in envelope) {
        response = await this.#handleRequest(socket, envelope);
        registered =
          envelope.method === DaemonMethods.ClientRegister && "ok" in response && response.ok;
      } else if ("event" in envelope) {
        response = makeError("unknown", "BAD_REQUEST", "clients may only send requests");
      } else {
        response = makeError(envelope.id, "BAD_REQUEST", "clients may only send request envelopes");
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
    if (registered) {
      this.#sendEnvelope(
        socket,
        makeEvent(
          DaemonEvents.StateSnapshot,
          this.#options.handlers.localsend.getSnapshot() as unknown as Record<string, unknown>,
        ),
      );
    }
  }

  async #handleRequest(
    socket: Bun.Socket<ClientData>,
    request: RequestEnvelope,
  ): Promise<ResponseEnvelope> {
    const { id, method } = request;
    const entry = this.#methods.get(method);
    if (entry === undefined) {
      return makeError(id, "METHOD_NOT_FOUND", `unknown method: ${method}`);
    }
    const parsed = entry.params.safeParse(request.params);
    if (!parsed.success) {
      const details = parsed.error.issues
        .map((issue) =>
          `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`,
        )
        .join("; ");
      return makeError(id, "BAD_REQUEST", `${method}: ${details}`);
    }
    try {
      const result = await entry.handle(parsed.data as never, {
        requestId: id,
        role: socket.data.role,
        socket,
      });
      return makeResult(id, result === undefined ? {} : result);
    } catch (error) {
      if (error instanceof RequestError) {
        return makeError(id, error.code, error.message);
      }
      this.#options.logger.error("method failed", {
        method,
        error: error instanceof Error ? error.message : String(error),
      });
      return makeError(id, "INTERNAL", "internal error");
    }
  }

  #send(socket: Bun.Socket<ClientData>, response: ResponseEnvelope): void {
    this.#sendEnvelope(socket, response);
  }

  #sendEnvelope(socket: Bun.Socket<ClientData>, envelope: Envelope): void {
    try {
      socket.write(encodeEnvelope(envelope));
    } catch (error) {
      this.#options.logger.error("failed to write to client", {
        error: error instanceof Error ? error.message : String(error),
      });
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
