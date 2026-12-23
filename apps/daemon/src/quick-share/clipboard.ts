import { randomUUID } from "node:crypto";
import { closeSync, lstatSync, mkdirSync, openSync, realpathSync, writeSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { runBounded, ProcessError } from "../util/process.ts";

/**
 * Clipboard materialization for local quick-share.
 *
 * The offered MIME types are inspected *before* any data is read. Sensitive
 * content (for example a password manager's `x-kde-passwordManagerHint`) is
 * refused without reading, and only bounded plain text, images or local
 * `file://` lists are accepted.
 */

export const MAX_CLIPBOARD_TEXT_BYTES = 1024 * 1024;
export const MAX_CLIPBOARD_IMAGE_BYTES = 10 * 1024 * 1024;
export const MAX_CLIPBOARD_URI_BYTES = 1024 * 1024;
export const MAX_CLIPBOARD_FILES = 64;

/** MIME markers meaning "do not read this clipboard". */
export const SENSITIVE_CLIPBOARD_TYPES = ["x-kde-passwordManagerHint"];

const IMAGE_TYPES: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/webp": "webp",
};

const TEXT_TYPES = new Set([
  "text/plain",
  "text/plain;charset=utf-8",
  "utf8_string",
  "string",
  "text",
]);

export class ClipboardError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "ClipboardError";
    this.code = code;
  }
}

export interface ClipboardRunner {
  /** MIME types currently offered; must not read the content. */
  listTypes(): Promise<string[]>;
  /** Reads the content of one offered type, capped at `maxBytes`. */
  read(type: string, maxBytes: number): Promise<Buffer>;
}

export type ClipboardContent =
  | { kind: "files"; paths: string[] }
  | {
      kind: "artifact";
      path: string;
      name: string;
      mime: string;
      size: number;
      owned: true;
    };

export interface MaterializeOptions {
  runner: ClipboardRunner;
  shareDir: string;
}

function baseType(type: string): string {
  return type.trim().toLowerCase().split(";")[0]!.trim();
}

/** Parses a `text/uri-list` into canonical local regular files. */
export function parseUriList(
  text: string,
  options: {
    lstat?: (path: string) => { isFile(): boolean; isSymbolicLink(): boolean };
    realpath?: (path: string) => string;
  } = {},
): string[] {
  const lstat = options.lstat ?? lstatSync;
  const realpath = options.realpath ?? realpathSync;
  const paths: string[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line === "" || line.startsWith("#")) continue;
    let url: URL;
    try {
      url = new URL(line);
    } catch {
      throw new ClipboardError("CLIPBOARD_UNSUPPORTED", `invalid URI on the clipboard: ${line.slice(0, 200)}`);
    }
    if (url.protocol !== "file:") {
      throw new ClipboardError(
        "CLIPBOARD_UNSUPPORTED",
        `only local file:// URIs are supported (got ${url.protocol})`,
      );
    }
    if (url.host !== "" && url.host !== "localhost") {
      throw new ClipboardError("CLIPBOARD_UNSUPPORTED", `remote file URI is not allowed: ${url.host}`);
    }
    let path: string;
    try {
      path = fileURLToPath(url);
    } catch {
      throw new ClipboardError("CLIPBOARD_UNSUPPORTED", "invalid file URI on the clipboard");
    }
    let stat;
    try {
      stat = lstat(path);
    } catch {
      throw new ClipboardError("CLIPBOARD_UNSUPPORTED", `${path} does not exist`);
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new ClipboardError(
        "CLIPBOARD_UNSUPPORTED",
        `${path} is not a regular file (directories, symlinks and special files are refused)`,
      );
    }
    const canonical = realpath(path);
    if (!paths.includes(canonical)) paths.push(canonical);
    if (paths.length > MAX_CLIPBOARD_FILES) {
      throw new ClipboardError(
        "CLIPBOARD_UNSUPPORTED",
        `too many files on the clipboard (limit ${MAX_CLIPBOARD_FILES})`,
      );
    }
  }
  if (paths.length === 0) {
    throw new ClipboardError("CLIPBOARD_EMPTY", "the clipboard contains no local files");
  }
  return paths;
}

/**
 * Reads the clipboard once and turns it into a sendable form.
 *
 * Sensitive markers are checked first; nothing is read or written for them.
 */
export async function materializeClipboard(options: MaterializeOptions): Promise<ClipboardContent> {
  const { runner, shareDir } = options;
  let types: string[];
  try {
    types = (await runner.listTypes()).map((type) => type.trim()).filter((type) => type.length > 0);
  } catch (error) {
    throw new ClipboardError("CLIPBOARD_UNAVAILABLE", messageOf(error));
  }
  if (types.length === 0) {
    throw new ClipboardError("CLIPBOARD_EMPTY", "the clipboard is empty");
  }
  for (const type of types) {
    const base = baseType(type);
    if (SENSITIVE_CLIPBOARD_TYPES.some((sensitive) => base === sensitive.toLowerCase())) {
      throw new ClipboardError(
        "CLIPBOARD_SENSITIVE",
        "the clipboard is marked as sensitive (password manager); refusing to read it",
      );
    }
  }

  const uriType = types.find((type) => baseType(type) === "text/uri-list");
  if (uriType !== undefined) {
    const data = await readBounded(runner, uriType, MAX_CLIPBOARD_URI_BYTES);
    return { kind: "files", paths: parseUriList(data.toString("utf8")) };
  }

  const imageType = types.find((type) => IMAGE_TYPES[baseType(type)] !== undefined);
  if (imageType !== undefined) {
    const data = await readBounded(runner, imageType, MAX_CLIPBOARD_IMAGE_BYTES);
    if (data.length === 0) {
      throw new ClipboardError("CLIPBOARD_EMPTY", "the clipboard image is empty");
    }
    return writeArtifact(shareDir, data, IMAGE_TYPES[baseType(imageType)]!, baseType(imageType));
  }

  const textType = types.find((type) => TEXT_TYPES.has(type.toLowerCase()));
  if (textType !== undefined) {
    const data = await readBounded(runner, textType, MAX_CLIPBOARD_TEXT_BYTES);
    if (data.length === 0) {
      throw new ClipboardError("CLIPBOARD_EMPTY", "the clipboard text is empty");
    }
    return writeArtifact(shareDir, data, "txt", "text/plain");
  }

  throw new ClipboardError(
    "CLIPBOARD_UNSUPPORTED",
    `unsupported clipboard content: ${types.slice(0, 8).join(", ")}`,
  );
}

async function readBounded(
  runner: ClipboardRunner,
  type: string,
  maxBytes: number,
): Promise<Buffer> {
  let data: Buffer;
  try {
    data = await runner.read(type, maxBytes);
  } catch (error) {
    if (error instanceof ProcessError && error.code === "OUTPUT_TOO_LARGE") {
      throw new ClipboardError(
        "CLIPBOARD_TOO_LARGE",
        `the clipboard content exceeds ${maxBytes} bytes`,
      );
    }
    throw new ClipboardError("CLIPBOARD_UNAVAILABLE", messageOf(error));
  }
  if (data.length > maxBytes) {
    throw new ClipboardError("CLIPBOARD_TOO_LARGE", `the clipboard content exceeds ${maxBytes} bytes`);
  }
  return data;
}

function writeArtifact(
  shareDir: string,
  data: Buffer,
  extension: string,
  mime: string,
): ClipboardContent {
  mkdirSync(shareDir, { recursive: true, mode: 0o700 });
  const name = `clipboard-${randomUUID()}.${extension}`;
  const path = join(shareDir, name);
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
  return { kind: "artifact", path, name, mime, size: data.length, owned: true };
}

/** Production clipboard runner backed by `wl-paste`. */
export function waylandClipboardRunner(
  env: Record<string, string | undefined> = process.env,
): ClipboardRunner {
  if (env["WAYLAND_DISPLAY"] === undefined || env["WAYLAND_DISPLAY"].length === 0) {
    throw new ClipboardError("CLIPBOARD_UNAVAILABLE", "no Wayland session; clipboard is unavailable");
  }
  return {
    async listTypes(): Promise<string[]> {
      const result = await runBounded(["wl-paste", "--list-types"], {
        maxBytes: 64 * 1024,
        timeoutMs: 3000,
        env,
      });
      if (result.exitCode !== 0) {
        throw new ClipboardError(
          "CLIPBOARD_UNAVAILABLE",
          `wl-paste failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
        );
      }
      return result.stdout
        .toString("utf8")
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0);
    },
    async read(type: string, maxBytes: number): Promise<Buffer> {
      const result = await runBounded(["wl-paste", "--no-newline", "--type", type], {
        maxBytes,
        timeoutMs: 5000,
        env,
      });
      if (result.exitCode !== 0) {
        throw new ClipboardError(
          "CLIPBOARD_UNAVAILABLE",
          `wl-paste failed: ${result.stderr.trim() || `exit ${result.exitCode}`}`,
        );
      }
      return result.stdout;
    },
  };
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
