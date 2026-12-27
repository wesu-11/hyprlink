import { z } from "zod";
import {
  DesktopActionNameSchema,
  DesktopDeltaSchema,
  DesktopStateSnapshotSchema,
} from "./hyprland.ts";
import { Phase4ActionNameSchema, PresenterTimerSchema } from "./phase4.ts";

/**
 * HyprLink phone API (HTTPS REST + authenticated WebSocket).
 *
 * Shared by the Bun daemon and the React PWA so request and response shapes
 * cannot drift. The daemon is the security authority: these schemas validate
 * input, they never replace a server-side permission check.
 */

/** Bumped only for breaking REST/WebSocket contract changes. */
export const PHONE_API_VERSION = 1 as const;

/** A pairing challenge and the claim derived from it live for two minutes. */
export const PAIRING_TTL_MS = 2 * 60 * 1000;
/** A WebSocket ticket is short-lived and single-use. */
export const WS_TICKET_TTL_MS = 30 * 1000;
/** Session cookie lifetime (the credential itself is revocable server-side). */
export const SESSION_COOKIE_MAX_AGE_SECONDS = 180 * 24 * 60 * 60;
export const SESSION_COOKIE_NAME = "__Host-hyprlink_session";

/**
 * Per-device grants. New phones get `state.read` only; every capability that
 * changes the desktop is a separate explicit grant.
 */
export const DevicePermissionSchema = z.enum([
  "state.read",
  "desktop.actions",
  "power",
  "input",
]);
export type DevicePermission = z.infer<typeof DevicePermissionSchema>;

export const DeviceIdSchema = z.string().regex(/^dev_[0-9a-f]{16}$/);
/** 128-bit opaque capability that delivers the credential once. */
export const ClaimIdSchema = z.string().regex(/^clm_[0-9a-f]{32}$/);
export const ChallengeIdSchema = z.string().regex(/^prc_[0-9a-f]{16}$/);

/** Safe device projection. Token hashes never leave the daemon. */
export const PhoneDeviceSchema = z
  .object({
    deviceId: DeviceIdSchema,
    name: z.string().min(1).max(64),
    model: z.string().max(128).nullable(),
    createdAtEpochMs: z.number().int().nonnegative(),
    lastSeenEpochMs: z.number().int().nonnegative().nullable(),
    permissions: z.array(DevicePermissionSchema).max(16),
  })
  .strict();
export type PhoneDevice = z.infer<typeof PhoneDeviceSchema>;

/**
 * A QR code rendered as module rows ("1010...").
 *
 * The daemon encodes it (the PWA/Quickshell only draw it), keeping QR logic
 * out of QML and out of the phone.
 */
export const QrMatrixSchema = z
  .object({
    size: z.number().int().min(21).max(177),
    rows: z.array(z.string().regex(/^[01]+$/).max(177)).min(21).max(177),
  })
  .strict();
export type QrMatrix = z.infer<typeof QrMatrixSchema>;

export const PairingChallengeSchema = z
  .object({
    challengeId: ChallengeIdSchema,
    /** Pairing URL with the one-time secret in the fragment. */
    url: z.string().min(1).max(2048),
    expiresAtEpochMs: z.number().int().nonnegative(),
    /** SHA-256 of the HyprLink CA certificate (DER), lowercase hex. */
    caFingerprintSha256: z.string().regex(/^[0-9a-f]{64}$/),
    qr: QrMatrixSchema,
  })
  .strict();
export type PairingChallenge = z.infer<typeof PairingChallengeSchema>;

export const PairingClaimViewSchema = z
  .object({
    claimId: ClaimIdSchema,
    deviceName: z.string().min(1).max(64),
    deviceModel: z.string().max(128).nullable(),
    requestedAtEpochMs: z.number().int().nonnegative(),
    expiresAtEpochMs: z.number().int().nonnegative(),
  })
  .strict();
export type PairingClaimView = z.infer<typeof PairingClaimViewSchema>;

/** Everything the desktop pairing UI needs in one payload. */
export const PairingOverviewSchema = z
  .object({
    enabled: z.boolean(),
    challenge: PairingChallengeSchema.nullable(),
    claims: z.array(PairingClaimViewSchema).max(8),
    devices: z.array(PhoneDeviceSchema).max(64),
    addresses: z.array(z.string().max(512)).max(16),
    port: z.number().int().min(1).max(65535),
    caFingerprintSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
    serverFingerprintSha256: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
    /** Absolute path of the public CA certificate for manual phone install. */
    caCertificatePath: z.string().max(4096).nullable(),
    lastError: z.string().max(1024).nullable(),
  })
  .strict();
export type PairingOverview = z.infer<typeof PairingOverviewSchema>;

// ----- Phone -> daemon REST payloads -----

export const PairClaimRequestSchema = z
  .object({
    secret: z.string().min(32).max(128),
    deviceName: z.string().trim().min(1).max(64),
    deviceModel: z.string().trim().max(128).optional(),
  })
  .strict();
export type PairClaimRequest = z.infer<typeof PairClaimRequestSchema>;

/** Minimal unauthenticated bootstrap information; never enumerates devices. */
export const PairServerInfoSchema = z
  .object({
    apiVersion: z.literal(PHONE_API_VERSION),
    serverName: z.string().min(1).max(64),
    caFingerprintSha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export type PairServerInfo = z.infer<typeof PairServerInfoSchema>;

export const PairClaimResultSchema = z
  .object({
    claimId: ClaimIdSchema,
    expiresAtEpochMs: z.number().int().nonnegative(),
  })
  .strict();
export type PairClaimResult = z.infer<typeof PairClaimResultSchema>;

export const PairClaimStatusSchema = z
  .object({
    status: z.enum(["pending", "approved", "rejected", "expired"]),
    /** Present once approved; the session cookie is set in the same response. */
    device: PhoneDeviceSchema.nullable(),
  })
  .strict();
export type PairClaimStatus = z.infer<typeof PairClaimStatusSchema>;

export const PhoneAuthInfoSchema = z
  .object({
    device: PhoneDeviceSchema,
    serverTimeEpochMs: z.number().int().nonnegative(),
  })
  .strict();
export type PhoneAuthInfo = z.infer<typeof PhoneAuthInfoSchema>;

export const PhoneDeviceListSchema = z
  .object({ devices: z.array(PhoneDeviceSchema).max(64) })
  .strict();
export type PhoneDeviceList = z.infer<typeof PhoneDeviceListSchema>;

export const PhoneSelfRevokeResultSchema = z.object({ revoked: z.boolean() }).strict();
export type PhoneSelfRevokeResult = z.infer<typeof PhoneSelfRevokeResultSchema>;

export const PhoneCapabilitiesSchema = z
  .object({
    apiVersion: z.literal(PHONE_API_VERSION),
    desktopState: z.boolean(),
    websocket: z.boolean(),
    desktopActions: z
      .array(z.union([DesktopActionNameSchema, Phase4ActionNameSchema]))
      .max(64),
    permissions: z.array(DevicePermissionSchema).max(16),
  })
  .strict();
export type PhoneCapabilities = z.infer<typeof PhoneCapabilitiesSchema>;

export const PhoneStateResponseSchema = DesktopStateSnapshotSchema;
export type PhoneStateResponse = z.infer<typeof PhoneStateResponseSchema>;

export const WsTicketSchema = z
  .object({
    ticket: z.string().regex(/^wst_[0-9a-f]{32}$/),
    expiresAtEpochMs: z.number().int().nonnegative(),
    path: z.literal("/api/v1/ws"),
  })
  .strict();
export type WsTicket = z.infer<typeof WsTicketSchema>;

/** One REST error body shared by every failure path. */
export const PhoneApiErrorSchema = z
  .object({
    error: z
      .object({
        code: z.string().min(1).max(64),
        message: z.string().min(1).max(512),
      })
      .strict(),
  })
  .strict();
export type PhoneApiError = z.infer<typeof PhoneApiErrorSchema>;

// ----- WebSocket messages -----

/** Client -> daemon. Bounded by the server's `maxPayloadLength`. */
export const PhoneWsClientMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("state.refresh") }).strict(),
  z.object({ type: z.literal("ping") }).strict(),
]);
export type PhoneWsClientMessage = z.infer<typeof PhoneWsClientMessageSchema>;

/** Daemon -> client. */
export const PhoneWsServerMessageSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("state.snapshot"), snapshot: DesktopStateSnapshotSchema }).strict(),
  z.object({ type: z.literal("state.delta"), delta: DesktopDeltaSchema }).strict(),
  z
    .object({ type: z.literal("presenter.changed"), presenter: PresenterTimerSchema })
    .strict(),
  z.object({ type: z.literal("session.revoked"), reason: z.string().max(512) }).strict(),
  z
    .object({
      type: z.literal("error"),
      code: z.string().max(64),
      message: z.string().max(512),
    })
    .strict(),
  z.object({ type: z.literal("pong") }).strict(),
]);
export type PhoneWsServerMessage = z.infer<typeof PhoneWsServerMessageSchema>;

// ----- Local (Quickshell) pairing commands -----

export const PairingApproveParamsSchema = z.object({ claimId: ClaimIdSchema }).strict();
export const PairingRejectParamsSchema = z.object({ claimId: ClaimIdSchema }).strict();

export const PhoneDeviceSetPermissionsParamsSchema = z
  .object({
    deviceId: DeviceIdSchema,
    permissions: z.array(DevicePermissionSchema).max(16),
  })
  .strict();

export const PhoneDeviceRevokeParamsSchema = z.object({ deviceId: DeviceIdSchema }).strict();
export const PhoneDeviceRevokeResultSchema = z.object({ revoked: z.boolean() }).strict();

export const PhoneSetEnabledParamsSchema = z.object({ enabled: z.boolean() }).strict();

export const PhoneTlsInfoSchema = z
  .object({
    caFingerprintSha256: z.string().regex(/^[0-9a-f]{64}$/),
    serverFingerprintSha256: z.string().regex(/^[0-9a-f]{64}$/),
    caCertificatePath: z.string().max(4096),
    serverCertificatePath: z.string().max(4096),
    subjectAltNames: z.array(z.string().max(512)).max(64),
    notAfterEpochMs: z.number().int().nonnegative(),
  })
  .strict();
export type PhoneTlsInfo = z.infer<typeof PhoneTlsInfoSchema>;
