import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ArtifactRegistry } from "./artifacts.ts";
import {
  ClipboardError,
  materializeClipboard,
  parseUriList,
  type ClipboardRunner,
} from "./clipboard.ts";
import { isInsideRoot, resolveDownloadsDir, readXdgDownloadDir } from "./roots.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-quick-share-test-"));
  tempDirs.push(dir);
  return dir;
}

function fakeRunner(
  types: string[],
  data: Record<string, Buffer>,
): ClipboardRunner & { readCalls: string[] } {
  const readCalls: string[] = [];
  return {
    readCalls,
    async listTypes() {
      return types;
    },
    async read(type: string) {
      readCalls.push(type);
      return data[type] ?? Buffer.alloc(0);
    },
  };
}

describe("quick-share roots", () => {
  test("a configured Downloads directory wins and is canonicalized", () => {
    const dir = tempDir();
    const downloads = join(dir, "Downloads");
    mkdirSync(downloads);
    const resolved = resolveDownloadsDir(downloads, { HOME: dir });
    expect(resolved.dir).toBe(downloads);
    expect(resolved.reason).toBeNull();
  });

  test("the XDG user-dirs entry is expanded when nothing is configured", () => {
    const dir = tempDir();
    const downloads = join(dir, "Downloads");
    mkdirSync(downloads);
    mkdirSync(join(dir, ".config"), { recursive: true });
    writeFileSync(
      join(dir, ".config", "user-dirs.dirs"),
      `# comment\nXDG_DOWNLOAD_DIR="$HOME/Downloads"\n`,
    );
    expect(readXdgDownloadDir({ HOME: dir })).toBe(downloads);
    expect(resolveDownloadsDir("", { HOME: dir }).dir).toBe(downloads);
  });

  test("the home directory itself and missing directories are rejected", () => {
    const dir = tempDir();
    expect(resolveDownloadsDir(dir, { HOME: dir }).dir).toBeNull();
    expect(resolveDownloadsDir(join(dir, "missing"), { HOME: dir }).dir).toBeNull();
    expect(resolveDownloadsDir("", { HOME: dir }).reason).toContain("could not be resolved");
  });

  test("containment uses real paths, not string prefixes", () => {
    const dir = tempDir();
    const root = join(dir, "root");
    const sibling = join(dir, "root2");
    mkdirSync(root);
    mkdirSync(sibling);
    const inside = join(root, "a.txt");
    const outside = join(sibling, "a.txt");
    writeFileSync(inside, "x");
    writeFileSync(outside, "x");
    expect(isInsideRoot(inside, root)).toBe(true);
    expect(isInsideRoot(outside, root)).toBe(false);
    expect(isInsideRoot(root, root)).toBe(true);
  });
});

describe("artifact registry", () => {
  test("ids are opaque, metadata never contains paths, and the db is private", () => {
    const dir = tempDir();
    const shareDir = join(dir, "share");
    mkdirSync(shareDir);
    const file = join(shareDir, "shot.png");
    writeFileSync(file, "png");
    const registry = ArtifactRegistry.open(join(dir, "state", "hyprlink.sqlite"), {
      ownedRoot: shareDir,
    });
    try {
      const record = registry.create({
        source: "screenshot",
        path: file,
        name: "shot.png",
        size: 3,
      });
      expect(record.id).toMatch(/^qs_[0-9a-f]{32}$/);
      const list = registry.list();
      expect(list).toHaveLength(1);
      expect(JSON.stringify(list)).not.toContain(file);
      const dbMode = statSync(join(dir, "state", "hyprlink.sqlite")).mode & 0o777;
      expect(dbMode).toBe(0o600);
    } finally {
      registry.close();
    }
  });

  test("expired owned artifacts are deleted with their files", () => {
    const dir = tempDir();
    const shareDir = join(dir, "share");
    mkdirSync(shareDir);
    const file = join(shareDir, "clip.txt");
    writeFileSync(file, "data");
    let now = 1_000_000;
    const registry = ArtifactRegistry.open(join(dir, "hyprlink.sqlite"), {
      ownedRoot: shareDir,
      now: () => now,
    });
    try {
      const record = registry.create({
        source: "clipboard",
        path: file,
        name: "clip.txt",
        size: 4,
        owned: true,
      });
      expect(registry.get(record.id)).not.toBeNull();
      now += 10 * 60 * 1000 + 1;
      expect(registry.get(record.id)).toBeNull();
      expect(() => statSync(file)).toThrow();
    } finally {
      registry.close();
    }
  });

  test("owned files outside the owned root are never unlinked", () => {
    const dir = tempDir();
    const shareDir = join(dir, "share");
    mkdirSync(shareDir);
    const outside = join(dir, "outside.txt");
    writeFileSync(outside, "keep");
    let now = 0;
    const registry = ArtifactRegistry.open(join(dir, "hyprlink.sqlite"), {
      ownedRoot: shareDir,
      now: () => now,
    });
    try {
      registry.create({
        source: "clipboard",
        path: outside,
        name: "outside.txt",
        size: 4,
        owned: true,
      });
      now += 10 * 60 * 1000 + 1;
      registry.prune();
      expect(statSync(outside).size).toBe(4);
    } finally {
      registry.close();
    }
  });

  test("expiring one source keeps the others", () => {
    const dir = tempDir();
    const shareDir = join(dir, "share");
    mkdirSync(shareDir);
    for (const name of ["a.txt", "b.png"]) writeFileSync(join(shareDir, name), "x");
    const registry = ArtifactRegistry.open(join(dir, "hyprlink.sqlite"), {
      ownedRoot: shareDir,
    });
    try {
      registry.create({ source: "download", path: join(shareDir, "a.txt"), name: "a.txt", size: 1 });
      registry.create({ source: "screenshot", path: join(shareDir, "b.png"), name: "b.png", size: 1 });
      expect(registry.expireSource("download")).toBe(1);
      const remaining = registry.list();
      expect(remaining).toHaveLength(1);
      expect(remaining[0]!.source).toBe("screenshot");
    } finally {
      registry.close();
    }
  });
});

describe("clipboard materialization", () => {
  test("sensitive content is refused before any data is read", async () => {
    const runner = fakeRunner(["text/plain", "x-kde-passwordManagerHint"], {
      "text/plain": Buffer.from("secret"),
    });
    await expect(
      materializeClipboard({ runner, shareDir: tempDir() }),
    ).rejects.toMatchObject({ code: "CLIPBOARD_SENSITIVE" });
    expect(runner.readCalls).toEqual([]);
  });

  test("plain text becomes a 0600 artifact", async () => {
    const shareDir = join(tempDir(), "share");
    const runner = fakeRunner(["text/plain;charset=utf-8"], {
      "text/plain;charset=utf-8": Buffer.from("hello clipboard"),
    });
    const content = await materializeClipboard({ runner, shareDir });
    if (content.kind !== "artifact") throw new Error("expected an artifact");
    expect(content.path.startsWith(shareDir)).toBe(true);
    expect(statSync(content.path).mode & 0o777).toBe(0o600);
    expect(await Bun.file(content.path).text()).toBe("hello clipboard");
    expect(content.mime).toBe("text/plain");
  });

  test("an image becomes a .png artifact", async () => {
    const shareDir = join(tempDir(), "share");
    const runner = fakeRunner(["image/png"], { "image/png": Buffer.from([0x89, 0x50, 0x4e]) });
    const content = await materializeClipboard({ runner, shareDir });
    if (content.kind !== "artifact") throw new Error("expected an artifact");
    expect(content.name.endsWith(".png")).toBe(true);
    expect(content.size).toBe(3);
  });

  test("a file list is parsed into canonical local paths", async () => {
    const dir = tempDir();
    const first = join(dir, "one.txt");
    const second = join(dir, "two.txt");
    writeFileSync(first, "1");
    writeFileSync(second, "2");
    const runner = fakeRunner(["text/uri-list"], {
      "text/uri-list": Buffer.from(
        `# copied files\nfile://${first}\nfile://${second}\n`,
      ),
    });
    const content = await materializeClipboard({ runner, shareDir: join(dir, "share") });
    if (content.kind !== "files") throw new Error("expected files");
    expect(content.paths).toEqual([first, second]);
  });

  test("non-local URIs, directories and symlinks are refused", () => {
    const dir = tempDir();
    const file = join(dir, "real.txt");
    writeFileSync(file, "x");
    const link = join(dir, "link.txt");
    symlinkSync(file, link);
    for (const line of [
      "https://example.com/file.txt",
      `file:///`,
      `file://${dir}`,
      `file://${link}`,
    ]) {
      expect(() => parseUriList(line)).toThrow(ClipboardError);
    }
  });

  test("unsupported and oversized content fails with a clear code", async () => {
    await expect(
      materializeClipboard({
        runner: fakeRunner(["text/html"], { "text/html": Buffer.from("<p>x</p>") }),
        shareDir: tempDir(),
      }),
    ).rejects.toMatchObject({ code: "CLIPBOARD_UNSUPPORTED" });

    await expect(
      materializeClipboard({
        runner: fakeRunner(["text/plain"], {
          "text/plain": Buffer.alloc(1024 * 1024 + 1, 0x61),
        }),
        shareDir: tempDir(),
      }),
    ).rejects.toMatchObject({ code: "CLIPBOARD_TOO_LARGE" });

    await expect(
      materializeClipboard({ runner: fakeRunner([], {}), shareDir: tempDir() }),
    ).rejects.toMatchObject({ code: "CLIPBOARD_EMPTY" });
  });
});
