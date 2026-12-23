import { z } from "zod";

/** Connection state of the daemon's client link to the LocalSend engine. */
export const EngineConnectionStateSchema = z.enum(["connected", "connecting", "disconnected"]);
export type EngineConnectionState = z.infer<typeof EngineConnectionStateSchema>;

/** First frame the engine sends on every accepted connection. */
export const EngineHelloEventSchema = z
  .object({
    protocolVersion: z.number().int().positive(),
    engineVersion: z.string().min(1),
    pid: z.number().int().positive(),
  })
  .strict();
export type EngineHelloEvent = z.infer<typeof EngineHelloEventSchema>;

/** Result of `engine.status` (engine side) and `engine.getStatus` (daemon side). */
export const EngineStatusResultSchema = z
  .object({
    running: z.boolean(),
    uptimeMs: z.number().int().nonnegative(),
    socketPath: z.string().min(1),
    engineVersion: z.string().min(1),
    protocolVersion: z.number().int().positive(),
    localsend: z
      .object({
        protocolVersion: z.string().min(1),
      })
      .strict(),
  })
  .strict();
export type EngineStatusResult = z.infer<typeof EngineStatusResultSchema>;

/** Daemon-side projection of the engine link; never contains engine file paths. */
export const EngineHealthSchema = z
  .object({
    state: EngineConnectionStateSchema,
    socketPath: z.string().min(1),
    engineVersion: z.string().nullable(),
    protocolVersion: z.number().int().positive().nullable(),
    lastError: z.string().nullable(),
    lastConnectedAt: z.number().int().nonnegative().nullable(),
    reconnectAttempt: z.number().int().nonnegative(),
  })
  .strict();
export type EngineHealth = z.infer<typeof EngineHealthSchema>;

/** Result of the daemon's `engine.getStatus` method. */
export const EngineGetStatusResultSchema = z
  .object({
    health: EngineHealthSchema,
    status: EngineStatusResultSchema.nullable(),
  })
  .strict();
export type EngineGetStatusResult = z.infer<typeof EngineGetStatusResultSchema>;

export function disconnectedHealth(socketPath: string): EngineHealth {
  return {
    state: "disconnected",
    socketPath,
    engineVersion: null,
    protocolVersion: null,
    lastError: null,
    lastConnectedAt: null,
    reconnectAttempt: 0,
  };
}
