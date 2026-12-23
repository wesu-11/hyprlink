/** Methods served by `hyprlinkd` on its local Unix socket. */
export const DaemonMethods = {
  SystemGetStatus: "system.getStatus",
  SystemGetCapabilities: "system.getCapabilities",
  EngineGetStatus: "engine.getStatus",
} as const;

export type DaemonMethod = (typeof DaemonMethods)[keyof typeof DaemonMethods];

/** Methods served by `hyprlink-ls-engine` on its private Unix socket. */
export const EngineMethods = {
  Status: "engine.status",
  Ping: "engine.ping",
} as const;

export type EngineMethod = (typeof EngineMethods)[keyof typeof EngineMethods];

/** Events the engine pushes to a connected daemon. */
export const EngineEvents = {
  Hello: "engine.hello",
} as const;
