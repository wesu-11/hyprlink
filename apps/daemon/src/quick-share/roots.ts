import { readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, sep } from "node:path";

/**
 * Approved quick-share roots.
 *
 * Only three kinds exist: HyprLink's own artifact cache, the user-selected
 * screenshot folder, and the configured/XDG Downloads folder for recent
 * downloads. The home directory itself is never a root, and nothing here
 * crawls the filesystem.
 */
export interface QuickShareRoots {
  shareDir: string;
  screenshotDir: string | null;
  downloadsDir: string | null;
  /** Why recent-download sharing is unavailable, if it is. */
  downloadsReason: string | null;
}

export interface QuickShareRootsInput {
  shareDir: string;
  screenshotDirectory: string;
  downloadsDirectory: string;
  env?: Record<string, string | undefined>;
}

function homeOf(env: Record<string, string | undefined>): string {
  return env["HOME"] !== undefined && env["HOME"].length > 0 ? env["HOME"] : homedir();
}

/**
 * Reads `XDG_DOWNLOAD_DIR` from `user-dirs.dirs` (what `xdg-user-dir` does),
 * expanding `$HOME`/`${HOME}`. Returns null when the file or entry is missing.
 */
export function readXdgDownloadDir(
  env: Record<string, string | undefined> = process.env,
): string | null {
  const home = homeOf(env);
  const configHome = env["XDG_CONFIG_HOME"] ?? join(home, ".config");
  let text: string;
  try {
    text = readFileSync(join(configHome, "user-dirs.dirs"), "utf8");
  } catch {
    return null;
  }
  for (const line of text.split("\n")) {
    const match = /^\s*XDG_DOWNLOAD_DIR\s*=\s*"(.*)"\s*$/.exec(line);
    if (match === null) continue;
    const value = match[1]!
      .replace(/^\$HOME(?=\/|$)/, home)
      .replace(/^\$\{HOME\}(?=\/|$)/, home);
    return value.length > 0 ? value : null;
  }
  return null;
}

/**
 * Resolves the Downloads root, or explains why it is unavailable.
 *
 * A configured value wins; otherwise the XDG user directory is used. Missing,
 * unreadable, non-directory and home-directory results are rejected instead of
 * falling back to another folder.
 */
export function resolveDownloadsDir(
  configured: string,
  env: Record<string, string | undefined> = process.env,
): { dir: string | null; reason: string | null } {
  const home = homeOf(env);
  const candidate = configured !== "" ? configured : readXdgDownloadDir(env);
  if (candidate === null) {
    return {
      dir: null,
      reason: "the Downloads directory could not be resolved (no xdg-user-dir entry)",
    };
  }
  try {
    const resolved = realpathSync(candidate);
    if (!statSync(resolved).isDirectory()) {
      return { dir: null, reason: `${candidate} is not a directory` };
    }
    if (resolved === realpathSync(home)) {
      return { dir: null, reason: "the Downloads directory resolves to the home directory" };
    }
    return { dir: resolved, reason: null };
  } catch {
    return { dir: null, reason: `${candidate} is missing or unreadable` };
  }
}

export function resolveQuickShareRoots(input: QuickShareRootsInput): QuickShareRoots {
  const env = input.env ?? process.env;
  let screenshotDir: string | null = null;
  if (input.screenshotDirectory !== "") {
    try {
      const resolved = realpathSync(input.screenshotDirectory);
      screenshotDir = statSync(resolved).isDirectory() ? resolved : null;
    } catch {
      screenshotDir = null;
    }
  }
  const downloads = resolveDownloadsDir(input.downloadsDirectory, env);
  return {
    shareDir: input.shareDir,
    screenshotDir,
    downloadsDir: downloads.dir,
    downloadsReason: downloads.reason,
  };
}

/**
 * True when `path` (which must exist) resolves inside `root` (which must
 * exist). Uses real paths, so a symlink cannot claim to be inside a root.
 */
export function isInsideRoot(path: string, root: string): boolean {
  const real = realpathSync(path);
  const realRoot = realpathSync(root);
  if (real === realRoot) return true;
  const prefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  return real.startsWith(prefix);
}

/** Existing roots in a form the engine can canonicalize, deduplicated. */
export function approvedRoots(roots: QuickShareRoots): string[] {
  const result: string[] = [];
  for (const candidate of [roots.shareDir, roots.screenshotDir, roots.downloadsDir]) {
    if (candidate === null) continue;
    try {
      const resolved = realpathSync(candidate);
      if (statSync(resolved).isDirectory() && !result.includes(resolved)) result.push(resolved);
    } catch {
      // A root that does not exist is simply not approved.
    }
  }
  return result;
}
