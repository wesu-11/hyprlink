/** Methods served by `hyprlinkd` on its local Unix socket. */
export const DaemonMethods = {
  SystemGetStatus: "system.getStatus",
  SystemGetCapabilities: "system.getCapabilities",
  EngineGetStatus: "engine.getStatus",
  /** Registers this connection's role (Quickshell registers as `desktop-ui`). */
  ClientRegister: "client.register",
  LocalSendGetSnapshot: "localsend.getSnapshot",
  LocalSendGetStatus: "localsend.getStatus",
  LocalSendListDevices: "localsend.listDevices",
  LocalSendRefreshDiscovery: "localsend.refreshDiscovery",
  LocalSendDiscover: "localsend.discover",
  LocalSendListIncoming: "localsend.listIncoming",
  LocalSendDecideIncoming: "localsend.decideIncoming",
  LocalSendSendSelectedFiles: "localsend.sendSelectedFiles",
  LocalSendCancelTransfer: "localsend.cancelTransfer",
  LocalSendListTransfers: "localsend.listTransfers",
  LocalSendListPaired: "localsend.listPaired",
  LocalSendPairDevice: "localsend.pairDevice",
  LocalSendForgetDevice: "localsend.forgetDevice",
  LocalSendOpenReceiveFolder: "localsend.openReceiveFolder",
  LocalSendSetDefaultPeer: "localsend.setDefaultPeer",
  LocalSendListQuickShareArtifacts: "localsend.listQuickShareArtifacts",
  LocalSendQuickShareArtifact: "localsend.quickShareArtifact",
  LocalSendQuickShareClipboard: "localsend.quickShareClipboard",
  LocalSendQuickShareRecent: "localsend.quickShareRecent",
  Phase4Invoke: "phase4.invoke",
  Phase4GetState: "phase4.getState",
  SettingsGet: "settings.get",
  SettingsUpdate: "settings.update",
  HyprlandGetSnapshot: "hyprland.getSnapshot",
  HyprlandAction: "hyprland.action",
  PhoneGetStatus: "phone.getStatus",
  PhoneSetEnabled: "phone.setEnabled",
  PhoneGetTlsInfo: "phone.getTlsInfo",
  PairingStart: "pairing.start",
  PairingCancel: "pairing.cancel",
  PairingList: "pairing.list",
  PairingApprove: "pairing.approve",
  PairingReject: "pairing.reject",
  DevicesListPhones: "devices.listPhones",
  DevicesRevokePhone: "devices.revokePhone",
  DevicesSetPermissions: "devices.setPermissions",
} as const;

export type DaemonMethod = (typeof DaemonMethods)[keyof typeof DaemonMethods];

/** Methods served by `hyprlink-ls-engine` on its private Unix socket. */
export const EngineMethods = {
  Status: "engine.status",
  Ping: "engine.ping",
  GetStatus: "localsend.getStatus",
  Snapshot: "localsend.snapshot",
  ListDevices: "localsend.listDevices",
  RefreshDiscovery: "localsend.refreshDiscovery",
  RestartListener: "localsend.restartListener",
  Discover: "localsend.discover",
  ListIncoming: "localsend.listIncoming",
  DecideIncoming: "localsend.decideIncoming",
  Send: "localsend.send",
  CancelTransfer: "localsend.cancelTransfer",
  ListTransfers: "localsend.listTransfers",
  ListPaired: "localsend.listPaired",
  ForgetPaired: "localsend.forgetPaired",
  PairDevice: "localsend.pairDevice",
  UpdateSettings: "localsend.updateSettings",
  SetShareRoots: "localsend.setShareRoots",
  SendArtifact: "localsend.sendArtifact",
  SendClipboardFiles: "localsend.sendClipboardFiles",
} as const;

export type EngineMethod = (typeof EngineMethods)[keyof typeof EngineMethods];

/** Events the engine pushes to a connected daemon. */
export const EngineEvents = {
  Hello: "engine.hello",
  Snapshot: "localsend.snapshot",
  Status: "localsend.status",
  DeviceDiscovered: "localsend.device.discovered",
  DeviceUpdated: "localsend.device.updated",
  DeviceExpired: "localsend.device.expired",
  IncomingRequest: "localsend.incoming.request",
  IncomingResolved: "localsend.incoming.resolved",
  TransferStarted: "localsend.transfer.started",
  TransferProgress: "localsend.transfer.progress",
  TransferCompleted: "localsend.transfer.completed",
  TransferFailed: "localsend.transfer.failed",
  TransferCancelled: "localsend.transfer.cancelled",
} as const;

/**
 * Events the daemon pushes to registered local clients.
 *
 * The names follow the architecture's client event list; the engine's
 * `localsend.status` is projected as `localsend.engine.status`.
 */
export const DaemonEvents = {
  StateSnapshot: "state.snapshot",
  LocalSendEngineStatus: "localsend.engine.status",
  LocalSendDeviceDiscovered: "localsend.device.discovered",
  LocalSendDeviceUpdated: "localsend.device.updated",
  LocalSendDeviceExpired: "localsend.device.expired",
  LocalSendIncomingRequest: "localsend.incoming.request",
  LocalSendIncomingResolved: "localsend.incoming.resolved",
  LocalSendTransferStarted: "localsend.transfer.started",
  LocalSendTransferProgress: "localsend.transfer.progress",
  LocalSendTransferCompleted: "localsend.transfer.completed",
  LocalSendTransferFailed: "localsend.transfer.failed",
  LocalSendTransferCancelled: "localsend.transfer.cancelled",
  HyprlandSnapshot: "hyprland.snapshot",
  HyprlandDelta: "hyprland.delta",
  PresenterChanged: "presenter.changed",
  PairingOverview: "pairing.overview",
  PhoneDevicePaired: "phone.device.paired",
  PhoneDeviceRevoked: "phone.device.revoked",
} as const;
