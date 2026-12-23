import { z } from "zod";
import { EngineHealthSchema } from "./engine.ts";

/** Honest feature availability of the daemon at this build stage. */
export const DaemonCapabilitiesSchema = z
  .object({
    phoneApi: z.boolean(),
    hyprland: z.boolean(),
    localsend: z.boolean(),
    quickshellIpc: z.boolean(),
    input: z.boolean(),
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
