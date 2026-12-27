import { z } from "zod";

/**
 * Daemon settings surfaced to local clients (Quickshell, CLI).
 *
 * The daemon owns `config.toml`; Quickshell edits it only through
 * `settings.update`. LocalSend settings are applied to the engine at runtime
 * and re-sent whenever the daemon reconnects.
 */

const MAX_PATH_LENGTH = 4096;

/** POSIX absolute path (the target platform is Linux). No Node import. */
export function isAbsolutePath(value: string): boolean {
  return value.startsWith("/");
}

/** Empty or an absolute path without NUL bytes. */
export const DirectoryValueSchema = z
  .string()
  .max(MAX_PATH_LENGTH)
  .refine((value) => value === "" || (isAbsolutePath(value) && !value.includes("\0")), {
    message: "must be empty or an absolute path without NUL bytes",
  });

export const FingerprintValueSchema = z
  .string()
  .max(64)
  .regex(/^(?:[0-9a-fA-F]{64})?$/, "must be empty or a 64-character hex fingerprint")
  .transform((value) => value.toUpperCase());

export const ShareSettingsViewSchema = z
  .object({
    screenshotDirectory: z.string().max(MAX_PATH_LENGTH),
    downloadsDirectory: z.string().max(MAX_PATH_LENGTH),
    defaultRecipientFingerprint: z.string().max(64),
    localShortcutsEnabled: z.boolean(),
  })
  .strict();
export type ShareSettingsView = z.infer<typeof ShareSettingsViewSchema>;

export const LocalSendSettingsViewSchema = z
  .object({
    receiveDir: z.string().min(1).max(MAX_PATH_LENGTH),
    autoAcceptPaired: z.boolean(),
    offerTimeoutSecs: z.number().int().min(1).max(3600),
  })
  .strict();
export type LocalSendSettingsView = z.infer<typeof LocalSendSettingsViewSchema>;

export const ShareSettingsUpdateSchema = z
  .object({
    screenshotDirectory: DirectoryValueSchema.optional(),
    downloadsDirectory: DirectoryValueSchema.optional(),
    localShortcutsEnabled: z.boolean().optional(),
  })
  .strict();

export const LocalSendSettingsUpdateSchema = z
  .object({
    receiveDir: DirectoryValueSchema.optional(),
    autoAcceptPaired: z.boolean().optional(),
    offerTimeoutSecs: z.number().int().min(1).max(3600).optional(),
  })
  .strict();

export const Phase4SettingsViewSchema = z
  .object({
    inputEnabled: z.boolean(),
    powerEnabled: z.boolean(),
  })
  .strict();
export type Phase4SettingsView = z.infer<typeof Phase4SettingsViewSchema>;

export const Phase4SettingsUpdateSchema = z
  .object({
    inputEnabled: z.boolean().optional(),
    powerEnabled: z.boolean().optional(),
  })
  .strict();
export type Phase4SettingsUpdate = z.infer<typeof Phase4SettingsUpdateSchema>;

export const SettingsViewSchema = z
  .object({
    share: ShareSettingsViewSchema,
    localsend: LocalSendSettingsViewSchema,
    phase4: Phase4SettingsViewSchema,
  })
  .strict();
export type SettingsView = z.infer<typeof SettingsViewSchema>;

export const SettingsUpdateParamsSchema = z
  .object({
    share: ShareSettingsUpdateSchema.optional(),
    localsend: LocalSendSettingsUpdateSchema.optional(),
    phase4: Phase4SettingsUpdateSchema.optional(),
  })
  .strict()
  .refine((value) => value.share !== undefined || value.localsend !== undefined || value.phase4 !== undefined, {
    message: "nothing to update",
  });
export type SettingsUpdateParams = z.infer<typeof SettingsUpdateParamsSchema>;
