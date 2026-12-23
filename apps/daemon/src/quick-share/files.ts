import { lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** Bounded, non-recursive file inspection for quick-share sources. */

export const MAX_SCANNED_ENTRIES = 4096;

const IMAGE_EXTENSIONS = [".png", ".jpg", ".jpeg", ".webp", ".gif"];

export interface RecentFile {
  path: string;
  name: string;
  size: number;
  mtimeMs: number;
}

function entries(dir: string): string[] {
  try {
    const names = readdirSync(dir);
    return names.slice(0, MAX_SCANNED_ENTRIES);
  } catch {
    return [];
  }
}

function inspect(path: string, name: string): RecentFile | null {
  try {
    // Never follow symlinks: only plain files are shareable.
    const stat = lstatSync(path);
    if (!stat.isFile()) return null;
    return { path, name, size: stat.size, mtimeMs: stat.mtimeMs };
  } catch {
    return null;
  }
}

/** Newest regular image file directly inside one of `dirs`. */
export function latestImageFile(dirs: string[]): RecentFile | null {
  let latest: RecentFile | null = null;
  for (const dir of dirs) {
    for (const name of entries(dir)) {
      const lower = name.toLowerCase();
      if (name.startsWith(".")) continue;
      if (!IMAGE_EXTENSIONS.some((extension) => lower.endsWith(extension))) continue;
      const file = inspect(join(dir, name), name);
      if (file === null) continue;
      if (latest === null || file.mtimeMs > latest.mtimeMs) latest = file;
    }
  }
  return latest;
}

/** Newest regular file directly inside `dir`, ignoring hidden files. */
export function latestRegularFile(dir: string): RecentFile | null {
  let latest: RecentFile | null = null;
  for (const name of entries(dir)) {
    if (name.startsWith(".")) continue;
    const file = inspect(join(dir, name), name);
    if (file === null) continue;
    if (latest === null || file.mtimeMs > latest.mtimeMs) latest = file;
  }
  return latest;
}
