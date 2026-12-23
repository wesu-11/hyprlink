import type {
  DeviceView,
  EngineHealth,
  IncomingOffer,
  LocalSendEngineSnapshot,
  LocalSendStatus,
  TransferRecord,
} from "@hyprlink/protocol";

/** Builders for valid LocalSend projection payloads used by daemon tests. */

export const FP_A = "A".repeat(64);
export const FP_B = "B".repeat(64);

export function engineHealth(overrides: Partial<EngineHealth> = {}): EngineHealth {
  return {
    state: "connected",
    socketPath: "/run/user/1000/hyprlink/localsend.sock",
    engineVersion: "0.1.0",
    protocolVersion: 1,
    lastError: null,
    lastConnectedAt: 1,
    reconnectAttempt: 0,
    ...overrides,
  };
}

export function deviceView(overrides: Partial<DeviceView> = {}): DeviceView {
  return {
    fingerprint: FP_A,
    alias: "Phone",
    version: "2.2",
    deviceModel: "Pixel",
    deviceType: "mobile",
    download: false,
    verified: true,
    transferable: true,
    channels: [
      {
        host: "192.168.1.2",
        port: 53317,
        protocol: "https",
        outbound: "reachable",
        inbound: true,
      },
    ],
    lastSeenEpochMs: 1000,
    source: "multicast",
    ...overrides,
  };
}

export function incomingOffer(overrides: Partial<IncomingOffer> = {}): IncomingOffer {
  return {
    requestId: "req-1",
    sessionId: "req-1",
    senderAlias: "Phone",
    senderVersion: "2.2",
    senderDeviceModel: "Pixel",
    senderDeviceType: "mobile",
    senderHost: "192.168.1.2",
    senderPort: 53317,
    senderProtocol: "https",
    senderFingerprint: FP_A,
    verification: "verified_tls",
    paired: false,
    files: [
      {
        fileId: "f1",
        name: "photo.jpg",
        size: 2048,
        fileType: "image/jpeg",
        sha256: null,
      },
    ],
    totalBytes: 2048,
    messagePreview: null,
    expiresAtEpochMs: 5000,
    ...overrides,
  };
}

export function transferRecord(overrides: Partial<TransferRecord> = {}): TransferRecord {
  return {
    transferId: "t-1",
    direction: "outgoing",
    state: "active",
    peer: {
      alias: "Phone",
      fingerprint: FP_A,
      host: "192.168.1.2",
      port: 53317,
      verifiedTls: true,
    },
    files: [
      {
        fileId: "f1",
        name: "photo.jpg",
        size: 2048,
        transferred: 1024,
        state: "active",
        error: null,
        path: null,
      },
    ],
    totalBytes: 2048,
    transferredBytes: 1024,
    speedBytesPerSec: 512,
    reason: null,
    message: null,
    startedEpochMs: 1000,
    finishedEpochMs: null,
    ...overrides,
  };
}

export function localSendStatus(overrides: Partial<LocalSendStatus> = {}): LocalSendStatus {
  return {
    alias: "HyprLink · host",
    fingerprint: FP_B,
    port: 53317,
    receiveDir: "/home/user/Downloads/HyprLink",
    approvalMode: "service",
    approvalClients: 1,
    listener: { state: "listening", error: null, restartAttempt: 0 },
    discovery: { multicastError: null, deviceCount: 1, unconfirmedCount: 0 },
    incoming: { pendingCount: 0 },
    transferCount: 0,
    pairedDeviceCount: 0,
    autoAcceptPaired: false,
    offerTimeoutSecs: 60,
    shareRootCount: 0,
    ...overrides,
  };
}

export function engineSnapshot(
  overrides: Partial<LocalSendEngineSnapshot> = {},
): LocalSendEngineSnapshot {
  return {
    devices: [deviceView()],
    unconfirmed: [],
    incoming: [],
    transfers: [],
    status: localSendStatus(),
    ...overrides,
  };
}
