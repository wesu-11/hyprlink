import { z } from "zod";
import { FingerprintValueSchema } from "./settings.ts";

/**
 * Local quick-share contract between Quickshell/the CLI and the daemon.
 *
 * Phone-originated quick-share requests are a later phase: they always need a
 * desktop approval and never reach the no-confirmation path implemented here.
 */

export const QUICK_SHARE_SOURCES = ["clipboard", "screenshot", "recent-download"] as const;
export const QuickShareSourceSchema = z.enum(QUICK_SHARE_SOURCES);
export type QuickShareSource = z.infer<typeof QuickShareSourceSchema>;

export const QUICK_SHARE_ARTIFACT_SOURCES = ["screenshot", "download", "clipboard"] as const;
export const QuickShareArtifactSourceSchema = z.enum(QUICK_SHARE_ARTIFACT_SOURCES);
export type QuickShareArtifactSource = z.infer<typeof QuickShareArtifactSourceSchema>;

/** Safe display metadata for a short-lived artifact; never a path. */
export const QuickShareArtifactSchema = z
  .object({
    id: z.string().regex(/^qs_[0-9a-f]{32}$/),
    source: QuickShareArtifactSourceSchema,
    name: z.string().min(1).max(512),
    size: z.number().int().nonnegative(),
    createdAtEpochMs: z.number().int().nonnegative(),
    expiresAtEpochMs: z.number().int().nonnegative(),
  })
  .strict();
export type QuickShareArtifact = z.infer<typeof QuickShareArtifactSchema>;

export const QuickShareArtifactsResultSchema = z
  .object({ artifacts: z.array(QuickShareArtifactSchema).max(64) })
  .strict();
export type QuickShareArtifactsResult = z.infer<typeof QuickShareArtifactsResultSchema>;

export const QuickShareArtifactParamsSchema = z
  .object({ artifactId: z.string().regex(/^qs_[0-9a-f]{32}$/) })
  .strict();

export const QuickShareRecentParamsSchema = z
  .object({ source: z.enum(["screenshot", "recent-download"]) })
  .strict();

export const QuickSharePeerSchema = z
  .object({
    fingerprint: FingerprintValueSchema,
    alias: z.string().min(1).max(512),
  })
  .strict();

export const QuickShareResultSchema = z
  .object({
    sent: z.literal(true),
    transferId: z.string().min(1).max(256),
    peer: QuickSharePeerSchema,
    artifact: QuickShareArtifactSchema.nullable(),
    files: z.number().int().nonnegative(),
  })
  .strict();
export type QuickShareResult = z.infer<typeof QuickShareResultSchema>;
