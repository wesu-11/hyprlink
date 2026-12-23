import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../fixtures/run.ts";

/**
 * M-1 regression: peer-controlled strings must render as literal text and must
 * never trigger resource loads.
 *
 * Two layers:
 *  1. A static invariant: every Text element in the dashboard forces
 *     Text.PlainText.
 *  2. Real Quickshell runs: a hostile string with HTML and an <img> pointing at
 *     a local HTTP endpoint produces no request, and a control run proves the
 *     same setup would detect rich-text rendering.
 */

const quickshellAvailable =
  Bun.which("quickshell") !== null && (process.env["WAYLAND_DISPLAY"] ?? "") !== "";
const testIf = quickshellAvailable ? test : test.skip;

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-qml-richtext-"));
  tempDirs.push(dir);
  return dir;
}

function qmlFiles(dir: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(dir)) {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) result.push(...qmlFiles(path));
    else if (entry.endsWith(".qml")) result.push(path);
  }
  return result;
}

interface ProbeRun {
  requests: string[];
  log: string;
  plainWidth: number;
  richWidth: number;
  escapedWidth: number;
  unicodeWidth: number;
}

async function runProbe(options: { autoText: boolean }): Promise<ProbeRun> {
  const requests: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push(new URL(request.url).pathname);
      return new Response("x", { headers: { "content-type": "image/png" } });
    },
  });
  const dir = tempDir();
  try {
    const hostile = `<b>bold</b> <img src="http://127.0.0.1:${server.port}/probe.png"> end`;
    const escaped = hostile
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
    const quote = (value: string): string => JSON.stringify(value);
    const probe = `
import QtQuick
import Quickshell

ShellRoot {
    FloatingWindow {
        id: win
        visible: true
        implicitWidth: 900
        implicitHeight: 300
        property string hostile: ${quote(hostile)}
        property string escaped: ${quote(escaped)}

        Text {
            id: plain
            anchors.fill: parent
            textFormat: Text.PlainText
            text: win.hostile
            font.pixelSize: 14
        }
        Text {
            id: rich
            anchors.fill: parent
            textFormat: ${options.autoText ? "Text.AutoText" : "Text.PlainText"}
            text: win.hostile
            font.pixelSize: 14
        }
        Text {
            id: escapedText
            anchors.fill: parent
            textFormat: Text.AutoText
            text: win.escaped
            font.pixelSize: 14
        }
        Text {
            id: unicode
            anchors.fill: parent
            textFormat: Text.PlainText
            text: "résumé 世界 (1).txt"
            font.pixelSize: 14
        }
        Component.onCompleted: {
            console.log("PLAIN_WIDTH=" + plain.implicitWidth);
            console.log("RICH_WIDTH=" + rich.implicitWidth);
            console.log("ESCAPED_WIDTH=" + escapedText.implicitWidth);
            console.log("UNICODE_WIDTH=" + unicode.implicitWidth);
        }
        Timer { interval: 900; running: true; onTriggered: Qt.quit() }
    }
}
`;
    writeFileSync(join(dir, "shell.qml"), probe);
    const proc = Bun.spawn({
      cmd: ["quickshell", "--path", dir],
      env: { ...process.env },
      stdout: "pipe",
      stderr: "pipe",
    });
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // already exited
      }
    }, 8000);
    const [stdout, stderr] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    clearTimeout(timer);
    const log = stdout + stderr;
    const width = (name: string): number => {
      const match = new RegExp(`${name}=(-?[0-9.]+)`).exec(log);
      return match === null ? Number.NaN : Number(match[1]);
    };
    return {
      requests,
      log,
      plainWidth: width("PLAIN_WIDTH"),
      richWidth: width("RICH_WIDTH"),
      escapedWidth: width("ESCAPED_WIDTH"),
      unicodeWidth: width("UNICODE_WIDTH"),
    };
  } finally {
    server.stop(true);
  }
}

describe("untrusted text rendering", () => {
  test("every Text element in the dashboard forces plain text", () => {
    const files = qmlFiles(join(repoRoot, "quickshell"));
    expect(files.length).toBeGreaterThan(10);
    for (const file of files) {
      const source = readFileSync(file, "utf8");
      const texts = (source.match(/\bText\s*\{/g) ?? []).length;
      const plain = (source.match(/textFormat:\s*Text\.PlainText/g) ?? []).length;
      expect({
        file: file.slice(repoRoot.length + 1),
        texts,
        plain,
      }).toEqual({ file: file.slice(repoRoot.length + 1), texts, plain: texts });
    }
  });

  testIf(
    "markup is literal, no HTTP request is made, and Unicode still renders",
    async () => {
      const run = await runProbe({ autoText: false });
      expect(run.requests).toEqual([]);
      expect(Number.isFinite(run.plainWidth)).toBe(true);
      expect(run.plainWidth).toBeGreaterThan(0);
      // PlainText and AutoText-with-escaped-entities display the same literal
      // string, so their natural widths agree (rich text may differ by a
      // fraction of a pixel).
      expect(Math.abs(run.plainWidth - run.escapedWidth)).toBeLessThanOrEqual(2);
      // Normal Unicode file names render with a real width.
      expect(run.unicodeWidth).toBeGreaterThan(0);
    },
    30000,
  );

  testIf(
    "control: the same probe detects rich-text rendering",
    async () => {
      const run = await runProbe({ autoText: true });
      // The control Text parses <img>, so it must request the endpoint. This
      // proves the no-request assertion above is meaningful.
      expect(run.requests.length).toBeGreaterThan(0);
      expect(Math.abs(run.richWidth - run.escapedWidth)).toBeGreaterThan(2);
    },
    30000,
  );
});
