import { isAbsolute } from "node:path";
import { z } from "zod";

/**
 * A directory setting is either empty (not configured) or an absolute path.
 * Relative paths and NUL bytes are rejected: the daemon resolves these paths
 * against allowlisted roots later, so ambiguity here would be a security bug.
 */
const DirectorySettingSchema = z
  .string()
  .max(4096)
  .refine((value) => value === "" || (isAbsolute(value) && !value.includes("\0")), {
    message: "must be empty or an absolute path without NUL bytes",
  });

/**
 * LocalSend device fingerprints are SHA-256 hex digests. They are stored
 * canonically in uppercase, matching the LocalSend core's own format.
 */
const FingerprintSchema = z
  .string()
  .regex(/^(?:[0-9a-fA-F]{64})?$/, "must be empty or a 64-character hex fingerprint")
  .transform((value) => value.toUpperCase());

export const QuickShareConfigSchema = z
  .object({
    /** Local keybinds may send without a second prompt once explicitly enabled. */
    local_shortcuts_enabled: z.boolean().default(false),
  })
  .strict();

export const LocalSendConfigSchema = z
  .object({
    /** Empty means "use the engine's default receive directory". */
    receive_directory: DirectorySettingSchema.default(""),
    /** Accept offers of explicitly paired, TLS-verified peers without asking. */
    auto_accept_paired: z.boolean().default(false),
    /** How long an incoming offer waits for a decision. */
    offer_timeout_seconds: z.number().int().min(1).max(3600).default(60),
  })
  .strict();

export const ShareConfigSchema = z
  .object({
    /** Desktop folder picker value; empty means "not configured". */
    screenshot_directory: DirectorySettingSchema.default(""),
    /** Empty means resolve the XDG Downloads directory. */
    downloads_directory: DirectorySettingSchema.default(""),
    /** Stable LocalSend identity of the default recipient. */
    default_recipient_fingerprint: FingerprintSchema.default(""),
    quick_share: QuickShareConfigSchema.default({ local_shortcuts_enabled: false }),
  })
  .strict();

const HostSchema = z
  .string()
  .min(1)
  .max(255)
  .refine((value) => !/[\s\0/]/.test(value), {
    message: "must be a hostname or IP address without spaces or slashes",
  });

export const PhoneConfigSchema = z
  .object({
    /** Off by default: enabling starts a LAN-facing HTTPS listener. */
    enabled: z.boolean().default(false),
    bind_address: HostSchema.default("0.0.0.0"),
    port: z.number().int().min(1).max(65535).default(4443),
    /** Empty: advertise the first LAN IPv4 address, else <hostname>.local. */
    public_host: z
      .string()
      .max(255)
      .refine((value) => value === "" || !/[\s\0/]/.test(value), {
        message: "must be empty or a hostname/IP without spaces or slashes",
      })
      .default(""),
    /** Empty: serve the PWA from apps/phone/dist in the source tree. */
    static_dir: DirectorySettingSchema.default(""),
  })
  .strict();

export const Phase4ConfigSchema = z
  .object({
    /** Remote input is disabled by default. */
    inputEnabled: z.boolean().default(false),
    /** Lock/suspend/restart/shutdown are opt-in for local requests. */
    powerEnabled: z.boolean().default(false),
  })
  .strict();

export const HyprlandConfigSchema = z
  .object({
    /** Actions stay off until the dispatch templates are smoke-tested. */
    actions_enabled: z.boolean().default(false),
    /** auto = detect from the Hyprland configuration directory. */
    dispatch_mode: z.enum(["auto", "lua", "legacy"]).default("auto"),
  })
  .strict();

export const DaemonConfigSchema = z
  .object({
    share: ShareConfigSchema.default({
      screenshot_directory: "",
      downloads_directory: "",
      default_recipient_fingerprint: "",
      quick_share: { local_shortcuts_enabled: false },
    }),
    localsend: LocalSendConfigSchema.default({
      receive_directory: "",
      auto_accept_paired: false,
      offer_timeout_seconds: 60,
    }),
    phone: PhoneConfigSchema.default({
      enabled: false,
      bind_address: "0.0.0.0",
      port: 4443,
      public_host: "",
      static_dir: "",
    }),
    hyprland: HyprlandConfigSchema.default({
      actions_enabled: false,
      dispatch_mode: "auto",
    }),
    phase4: Phase4ConfigSchema.default({ inputEnabled: false, powerEnabled: false }),
  })
  .strict();

export type DaemonConfig = z.infer<typeof DaemonConfigSchema>;
export type ShareConfig = z.infer<typeof ShareConfigSchema>;
export type QuickShareConfig = z.infer<typeof QuickShareConfigSchema>;
export type LocalSendConfig = z.infer<typeof LocalSendConfigSchema>;
export type PhoneConfig = z.infer<typeof PhoneConfigSchema>;
export type HyprlandConfig = z.infer<typeof HyprlandConfigSchema>;
export type Phase4Config = z.infer<typeof Phase4ConfigSchema>;

/** Defaults used when no configuration file exists. */
export function defaultDaemonConfig(): DaemonConfig {
  return DaemonConfigSchema.parse({});
}
