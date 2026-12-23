import { z } from "zod";

/**
 * Sanitized LocalSend projection shared by the daemon, Quickshell and (later)
 * the phone PWA.
 *
 * These schemas mirror the engine's JSON exactly (`native/localsend-engine`),
 * but they are HyprLink's own DTOs: no LocalSend core type is exposed here.
 * Peer-supplied strings are already sanitized by the engine.
 */

/** Maximum accepted length of a peer alias or file name in the projection. */
export const MAX_PEER_TEXT_LENGTH = 512;

/** Explicit peer verification state. */
export const PeerVerificationSchema = z.enum([
  "verified_tls",
  "unverified_http",
  "unavailable",
]);
export type PeerVerification = z.infer<typeof PeerVerificationSchema>;

export const ChannelViewSchema = z
  .object({
    host: z.string().min(1).max(64),
    port: z.number().int().min(1).max(65535),
    /** `https` or `http` as claimed by the peer. */
    protocol: z.string().min(1).max(8),
    /** `reachable`, `untested` or `failed`. */
    outbound: z.enum(["reachable", "untested", "failed"]),
    inbound: z.boolean(),
  })
  .strict();
export type ChannelView = z.infer<typeof ChannelViewSchema>;

export const DeviceTypeSchema = z.enum(["mobile", "desktop", "web", "headless", "server"]);

export const DeviceViewSchema = z
  .object({
    fingerprint: z.string().regex(/^[0-9a-fA-F]{64}$/),
    alias: z.string().min(1).max(MAX_PEER_TEXT_LENGTH),
    version: z.string().max(64),
    deviceModel: z.string().max(MAX_PEER_TEXT_LENGTH).nullable(),
    deviceType: DeviceTypeSchema.nullable(),
    download: z.boolean(),
    /** Only true when the pinned core proved the fingerprint over TLS. */
    verified: z.boolean(),
    transferable: z.boolean(),
    channels: z.array(ChannelViewSchema).max(32),
    lastSeenEpochMs: z.number().int().nonnegative(),
    source: z.string().max(32),
  })
  .strict();
export type DeviceView = z.infer<typeof DeviceViewSchema>;

export const UnconfirmedDeviceViewSchema = z
  .object({
    fingerprint: z.string().regex(/^[0-9a-fA-F]{64}$/),
    alias: z.string().min(1).max(MAX_PEER_TEXT_LENGTH),
    channels: z.array(ChannelViewSchema).max(32),
  })
  .strict();
export type UnconfirmedDeviceView = z.infer<typeof UnconfirmedDeviceViewSchema>;

export const IncomingFileSchema = z
  .object({
    fileId: z.string().min(1).max(256),
    name: z.string().min(1).max(MAX_PEER_TEXT_LENGTH),
    size: z.number().int().nonnegative(),
    fileType: z.string().max(128),
    sha256: z.string().max(128).nullable(),
  })
  .strict();
export type IncomingFile = z.infer<typeof IncomingFileSchema>;

export const IncomingOfferSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    sessionId: z.string().min(1).max(256),
    senderAlias: z.string().min(1).max(MAX_PEER_TEXT_LENGTH),
    senderVersion: z.string().max(64),
    senderDeviceModel: z.string().max(MAX_PEER_TEXT_LENGTH).nullable(),
    senderDeviceType: z.string().max(32).nullable(),
    senderHost: z.string().min(1).max(64),
    senderPort: z.number().int().min(0).max(65535),
    senderProtocol: z.string().max(8),
    /** Only set when the certificate was verified; never from request JSON. */
    senderFingerprint: z.string().max(128).nullable(),
    verification: PeerVerificationSchema,
    paired: z.boolean(),
    files: z.array(IncomingFileSchema).max(1000),
    totalBytes: z.number().int().nonnegative(),
    messagePreview: z.string().max(16 * 1024).nullable(),
    expiresAtEpochMs: z.number().int().nonnegative(),
  })
  .strict();
export type IncomingOffer = z.infer<typeof IncomingOfferSchema>;

export const TransferPeerSchema = z
  .object({
    alias: z.string().min(1).max(MAX_PEER_TEXT_LENGTH),
    fingerprint: z.string().max(128).nullable(),
    host: z.string().min(1).max(64),
    port: z.number().int().min(0).max(65535),
    verifiedTls: z.boolean(),
  })
  .strict();

export const TransferFileSchema = z
  .object({
    fileId: z.string().min(1).max(256),
    name: z.string().min(1).max(MAX_PEER_TEXT_LENGTH),
    size: z.number().int().nonnegative(),
    transferred: z.number().int().nonnegative(),
    state: z.string().min(1).max(32),
    error: z.string().max(2048).nullable(),
    /** Final on-disk path for a published incoming file, if any. */
    path: z.string().max(4096).nullable(),
  })
  .strict();

export const TransferStateSchema = z.enum([
  "waiting_approval",
  "active",
  "completed",
  "failed",
  "cancelled",
]);

export const TransferRecordSchema = z
  .object({
    transferId: z.string().min(1).max(256),
    direction: z.enum(["incoming", "outgoing"]),
    state: TransferStateSchema,
    peer: TransferPeerSchema,
    files: z.array(TransferFileSchema).max(1000),
    totalBytes: z.number().int().nonnegative(),
    transferredBytes: z.number().int().nonnegative(),
    speedBytesPerSec: z.number().nonnegative(),
    reason: z.string().max(2048).nullable(),
    message: z.string().max(16 * 1024).nullable(),
    startedEpochMs: z.number().int().nonnegative(),
    finishedEpochMs: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type TransferRecord = z.infer<typeof TransferRecordSchema>;

export const ListenerStatusSchema = z
  .object({
    state: z.enum(["listening", "failed", "restarting", "unavailable"]),
    error: z.string().max(4096).nullable(),
    restartAttempt: z.number().int().nonnegative(),
  })
  .strict();

export const LocalSendStatusSchema = z
  .object({
    alias: z.string().min(1).max(MAX_PEER_TEXT_LENGTH),
    fingerprint: z.string().regex(/^[0-9a-fA-F]{64}$/),
    port: z.number().int().min(0).max(65535),
    receiveDir: z.string().min(1).max(4096),
    approvalMode: z.enum(["service", "harness"]),
    approvalClients: z.number().int().nonnegative(),
    listener: ListenerStatusSchema,
    discovery: z
      .object({
        multicastError: z.string().max(4096).nullable(),
        deviceCount: z.number().int().nonnegative(),
        unconfirmedCount: z.number().int().nonnegative(),
      })
      .strict(),
    incoming: z
      .object({
        pendingCount: z.number().int().nonnegative(),
      })
      .strict(),
    transferCount: z.number().int().nonnegative(),
    pairedDeviceCount: z.number().int().nonnegative(),
    autoAcceptPaired: z.boolean(),
    offerTimeoutSecs: z.number().int().positive(),
    shareRootCount: z.number().int().nonnegative(),
  })
  .strict();
export type LocalSendStatus = z.infer<typeof LocalSendStatusSchema>;

/** Full engine snapshot: what a reconnecting daemon recovers from. */
export const LocalSendEngineSnapshotSchema = z
  .object({
    devices: z.array(DeviceViewSchema),
    unconfirmed: z.array(UnconfirmedDeviceViewSchema),
    incoming: z.array(IncomingOfferSchema),
    transfers: z.array(TransferRecordSchema),
    status: LocalSendStatusSchema,
  })
  .strict();
export type LocalSendEngineSnapshot = z.infer<typeof LocalSendEngineSnapshotSchema>;

export const PairedDeviceSchema = z
  .object({
    fingerprint: z.string().regex(/^[0-9a-fA-F]{64}$/),
    alias: z.string().min(1).max(MAX_PEER_TEXT_LENGTH),
    channels: z
      .array(
        z
          .object({
            host: z.string().min(1).max(64),
            port: z.number().int().min(1).max(65535),
            protocol: z.string().min(1).max(8),
          })
          .strict(),
      )
      .max(32),
  })
  .strict();
export type PairedDevice = z.infer<typeof PairedDeviceSchema>;

export const PairedDevicesResultSchema = z
  .object({ devices: z.array(PairedDeviceSchema).max(256) })
  .strict();
export type PairedDevicesResult = z.infer<typeof PairedDevicesResultSchema>;

/** Outcome of one approval decision, mirroring the engine's flat encoding. */
export const IncomingResolveOutcomeSchema = z.discriminatedUnion("outcome", [
  z.object({ outcome: z.literal("accepted"), details: z.object({ files: z.number().int().nonnegative() }).strict() }).strict(),
  z.object({ outcome: z.literal("declined") }).strict(),
  z.object({ outcome: z.literal("already_resolved") }).strict(),
  z.object({ outcome: z.literal("expired") }).strict(),
  z.object({ outcome: z.literal("unknown_request") }).strict(),
  z.object({ outcome: z.literal("invalid_file_ids") }).strict(),
  z.object({ outcome: z.literal("gone") }).strict(),
]);
export type IncomingResolveOutcome = z.infer<typeof IncomingResolveOutcomeSchema>;

export const IncomingResolvedEventSchema = z
  .object({
    requestId: z.string().min(1).max(256),
    decision: z.string().min(1).max(32),
    reason: z.string().max(2048),
  })
  .strict();
export type IncomingResolvedEvent = z.infer<typeof IncomingResolvedEventSchema>;

export const DeviceExpiredEventSchema = z
  .object({ fingerprint: z.string().regex(/^[0-9a-fA-F]{64}$/) })
  .strict();

/** An outgoing target: a discovered fingerprint, or a manual LAN address. */
export const SendTargetSchema = z
  .object({
    fingerprint: z.string().regex(/^[0-9a-fA-F]{64}$/).optional(),
    host: z.string().min(1).max(64).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    /** Quick-share sends require an explicitly paired, verified peer. */
    requirePaired: z.boolean().optional(),
  })
  .strict()
  .refine(
    (target) =>
      (target.fingerprint !== undefined && target.host === undefined && target.port === undefined) ||
      (target.fingerprint === undefined && target.host !== undefined && target.port !== undefined),
    { message: "provide either a fingerprint or a host and port" },
  );
export type SendTarget = z.infer<typeof SendTargetSchema>;
