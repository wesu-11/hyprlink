import { z } from "zod";
import { EngineHealthSchema } from "./engine.ts";
import {
  DeviceViewSchema,
  IncomingOfferSchema,
  LocalSendStatusSchema,
  TransferRecordSchema,
  UnconfirmedDeviceViewSchema,
} from "./localsend.ts";

/** Honest feature availability of the daemon at this build stage.
 *
 * Phase 4 additions: remote input is opt-in and disabled by default.
 * Display and power features are capability-detected and may be
 * disabled when dependencies are unavailable.
 */
export const DaemonCapabilitiesSchema = z
  .object({
    phoneApi: z.boolean(),
    hyprland: z.boolean(),
    localsend: z.boolean(),
    quickshellIpc: z.boolean(),
    input: z.boolean(), // Phase 4, opt-in and disabled by default
    displayNightLight: z.boolean(), // capability-detected
    externalMonitorBrightness: z.boolean(), // capability-detected
    scenesEnabled: z.boolean(), // capability-detected
    powerEnabled: z.boolean(), // per-device permission, default off
    clipboard: z.boolean(),
    screenshot: z.boolean(),
  })
  .strict();
export type DaemonCapabilities = z.infer<typeof DaemonCapabilitiesSchema>;

export const SessionInfoSchema = z
  .object({
    runtimeDir: z.string().min(1).nullable(),
    wayland: z.boolean(),
    hyprland: z.boolean(),
  })
  .strict();
export type SessionInfo = z.infer<typeof SessionInfoSchema>;

/** Result of `system.getStatus`. */
export const DaemonStatusResultSchema = z
  .object({
    daemonVersion: z.string().min(1),
    protocolVersion: z.number().int().positive(),
    pid: z.number().int().positive(),
    uptimeMs: z.number().int().nonnegative(),
    socketPath: z.string().min(1),
    session: SessionInfoSchema,
    engine: EngineHealthSchema,
  })
  .strict();
export type DaemonStatusResult = z.infer<typeof DaemonStatusResultSchema>;

/** Roles a local client can register. A presence flag, not authentication. */
export const ClientRoleSchema = z.enum(["desktop-ui"]);
export type ClientRole = z.infer<typeof ClientRoleSchema>;

export const ClientRegisterParamsSchema = z
  .object({ role: ClientRoleSchema })
  .strict();

export const ClientRegisterResultSchema = z
  .object({
    role: ClientRoleSchema,
    /** Clients count as registered once this many desktop UIs are present. */
    desktopUiClients: z.number().int().nonnegative(),
  })
  .strict();

/**
 * One consistent daemon projection of LocalSend state.
 *
 * `revision` increases with every applied engine event or snapshot; a client
 * must ignore any payload whose revision is older than the one it holds, so a
 * slow request response can never overwrite a newer event.
 */
export const LocalSendStateSnapshotSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    engine: EngineHealthSchema,
    status: LocalSendStatusSchema.nullable(),
    devices: z.array(DeviceViewSchema).max(1024),
    unconfirmed: z.array(UnconfirmedDeviceViewSchema).max(1024),
    incoming: z.array(IncomingOfferSchema).max(16),
    transfers: z.array(TransferRecordSchema).max(1000),
  })
  .strict();
export type LocalSendStateSnapshot = z.infer<typeof LocalSendStateSnapshotSchema>;

export const LocalSendDevicesResultSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    devices: z.array(DeviceViewSchema).max(1024),
    unconfirmed: z.array(UnconfirmedDeviceViewSchema).max(1024),
  })
  .strict();

export const LocalSendIncomingResultSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    offers: z.array(IncomingOfferSchema).max(16),
  })
  .strict();

export const LocalSendTransfersResultSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    transfers: z.array(TransferRecordSchema).max(1000),
  })
  .strict();

export const LocalSendStatusResultSchema = z
  .object({
    revision: z.number().int().nonnegative(),
    engine: EngineHealthSchema,
    status: LocalSendStatusSchema.nullable(),
  })
  .strict();

export const LocalSendDecideIncomingParamsSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    accept: z.boolean(),
    fileIds: z.array(z.string().min(1).max(256)).max(1000).optional(),
  })
  .strict()
  .refine((value) => value.accept || value.fileIds === undefined, {
    message: "fileIds is only meaningful when accepting",
  });

export const LocalSendSendParamsSchema = z
  .object({
    target: z.object({ fingerprint: z.string().regex(/^[0-9a-fA-F]{64}$/) }).strict(),
    paths: z.array(z.string().min(1).max(4096)).min(1).max(1000),
  })
  .strict()
  .refine(
    (value) => value.paths.reduce((sum, path) => sum + path.length, 0) <= 512 * 1024,
    { message: "selected paths are too large for one frame" },
  );

export const LocalSendSendResultSchema = z
  .object({ transferId: z.string().min(1).max(256) })
  .strict();

export const LocalSendDiscoverParamsSchema = z
  .object({
    host: z.string().min(1).max(64),
    port: z.number().int().min(1).max(65535),
  })
  .strict();

export const LocalSendTransferIdParamsSchema = z
  .object({ transferId: z.string().min(1).max(256) })
  .strict();

export const LocalSendFingerprintParamsSchema = z
  .object({
    fingerprint: z
      .string()
      .regex(/^[0-9a-fA-F]{64}$/)
      .transform((value) => value.toUpperCase()),
  })
  .strict();

export const LocalSendCancelResultSchema = z
  .object({ cancelled: z.boolean() })
  .strict();

export const LocalSendForgetResultSchema = z
  .object({ removed: z.boolean() })
  .strict();

export const LocalSendPairResultSchema = z
  .object({ paired: z.boolean() })
  .strict();

export const LocalSendOpenReceiveFolderResultSchema = z
  .object({ opened: z.boolean(), path: z.string().min(1).max(4096) })
  .strict();

export const LocalSendSetDefaultPeerParamsSchema = z
  .object({
    fingerprint: z
      .string()
      .regex(/^(?:[0-9a-fA-F]{64})?$/)
      .transform((value) => value.toUpperCase()),
  })
  .strict();

export const LocalSendSetDefaultPeerResultSchema = z
  .object({ fingerprint: z.string().max(64) })
  .strict();

export type LocalSendDevicesResult = z.infer<typeof LocalSendDevicesResultSchema>;
export type LocalSendIncomingResult = z.infer<typeof LocalSendIncomingResultSchema>;
export type LocalSendTransfersResult = z.infer<typeof LocalSendTransfersResultSchema>;
export type LocalSendStatusResult = z.infer<typeof LocalSendStatusResultSchema>;
export type LocalSendDecideIncomingParams = z.infer<typeof LocalSendDecideIncomingParamsSchema>;
export type LocalSendSendParams = z.infer<typeof LocalSendSendParamsSchema>;
export type LocalSendSendResult = z.infer<typeof LocalSendSendResultSchema>;
export type LocalSendDiscoverParams = z.infer<typeof LocalSendDiscoverParamsSchema>;
export type LocalSendTransferIdParams = z.infer<typeof LocalSendTransferIdParamsSchema>;
export type LocalSendFingerprintParams = z.infer<typeof LocalSendFingerprintParamsSchema>;
export type LocalSendCancelResult = z.infer<typeof LocalSendCancelResultSchema>;
export type LocalSendForgetResult = z.infer<typeof LocalSendForgetResultSchema>;
export type LocalSendPairResult = z.infer<typeof LocalSendPairResultSchema>;
export type LocalSendOpenReceiveFolderResult = z.infer<typeof LocalSendOpenReceiveFolderResultSchema>;
export type LocalSendSetDefaultPeerResult = z.infer<typeof LocalSendSetDefaultPeerResultSchema>;
export type ClientRegisterParams = z.infer<typeof ClientRegisterParamsSchema>;
export type ClientRegisterResult = z.infer<typeof ClientRegisterResultSchema>;
