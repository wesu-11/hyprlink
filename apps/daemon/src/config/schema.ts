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
  })
  .strict();

export type DaemonConfig = z.infer<typeof DaemonConfigSchema>;
export type ShareConfig = z.infer<typeof ShareConfigSchema>;
export type QuickShareConfig = z.infer<typeof QuickShareConfigSchema>;
export type LocalSendConfig = z.infer<typeof LocalSendConfigSchema>;

/** Defaults used when no configuration file exists. */
export function defaultDaemonConfig(): DaemonConfig {
  return DaemonConfigSchema.parse({});
}
