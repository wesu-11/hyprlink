import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LineFramer } from "@hyprlink/protocol";
import { repoRoot, runBun } from "../fixtures/run.ts";

const tempDirs: string[] = [];
const servers: Bun.UnixSocketListener<unknown>[] = [];

afterEach(() => {
  for (const server of servers.splice(0)) server.stop(true);
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-cli-quickshare-"));
  tempDirs.push(dir);
  return dir;
}

const cliPath = join(repoRoot, "apps/cli/src/main.ts");

interface Data {
  framer: LineFramer;
  decoder: TextDecoder;
}

interface Recorded {
  method: string;
  params: Record<string, unknown>;
}

function startFakeDaemon(
  socketPath: string,
  respond: (request: Recorded) => { ok: true; result: unknown } | { ok: false; code: string; message: string },
): Recorded[] {
  const recorded: Recorded[] = [];
  const server = Bun.listen<Data>({
    unix: socketPath,
    socket: {
      open: (socket) => {
        socket.data = { framer: new LineFramer(), decoder: new TextDecoder() };
      },
      data: (socket, data) => {
        const frames = socket.data.framer.push(socket.data.decoder.decode(data, { stream: true }));
        for (const frame of frames) {
          const message = JSON.parse(frame) as {
            v: number;
            id: string;
            method: string;
            params: Record<string, unknown>;
          };
          const request = { method: message.method, params: message.params };
          recorded.push(request);
          const response = respond(request);
          socket.write(
            JSON.stringify(
              response.ok
                ? { v: 1, id: message.id, ok: true, result: response.result }
                : { v: 1, id: message.id, ok: false, error: { code: response.code, message: response.message } },
            ) + "\n",
          );
        }
      },
      close: () => {},
      error: () => {},
    },
  });
  servers.push(server as unknown as Bun.UnixSocketListener<unknown>);
  return recorded;
}

const QUICK_SHARE_RESULT = {
  sent: true,
  transferId: "t-1",
  peer: { fingerprint: "A".repeat(64), alias: "Phone" },
  artifact: {
    id: `qs_${"0".repeat(32)}`,
    source: "clipboard",
    name: "clip.txt",
    size: 4,
    createdAtEpochMs: 1,
    expiresAtEpochMs: 2,
  },
  files: 1,
};

describe("hyprlinkctl quick-share", () => {
  test("prints the Hyprland Lua keybind snippet", async () => {
    const result = await runBun(cliPath, ["quick-share", "keybind-snippet"]);
    expect(result.exitCode).toBe(0);
    for (const source of ["clipboard", "screenshot", "recent-download"]) {
      expect(result.stdout).toContain(`hyprlinkctl quick-share ${source}`);
    }
    expect(result.stdout).toContain("hl.bind(");
  });

  test("rejects an unknown source and a relative socket", async () => {
    const unknown = await runBun(cliPath, ["quick-share", "wallpaper"]);
    expect(unknown.exitCode).toBe(2);
    expect(unknown.stderr).toContain("unknown quick-share source");

    const relative = await runBun(cliPath, ["quick-share", "clipboard", "--socket", "relative.sock"]);
    expect(relative.exitCode).toBe(2);
    expect(relative.stderr).toContain("must be an absolute path");
  });

  test("sends clipboard content through the daemon", async () => {
    const dir = tempDir();
    const socketPath = join(dir, "daemon.sock");
    const recorded = startFakeDaemon(socketPath, () => ({ ok: true, result: QUICK_SHARE_RESULT }));
    const result = await runBun(cliPath, ["quick-share", "clipboard", "--socket", socketPath]);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("Sent clip.txt to Phone");
    expect(recorded[0]?.method).toBe("localsend.quickShareClipboard");
  });

  test("maps screenshot and recent-download to the recent RPC", async () => {
    const dir = tempDir();
    const socketPath = join(dir, "daemon.sock");
    const recorded = startFakeDaemon(socketPath, () => ({ ok: true, result: QUICK_SHARE_RESULT }));
    for (const [source, expected] of [
      ["screenshot", "screenshot"],
      ["recent-download", "recent-download"],
    ] as const) {
      const result = await runBun(cliPath, ["quick-share", source, "--socket", socketPath]);
      expect(result.exitCode).toBe(0);
      const request = recorded.at(-1)!;
      expect(request.method).toBe("localsend.quickShareRecent");
      expect(request.params).toEqual({ source: expected });
    }
  });

  test("reports a daemon refusal as a failure", async () => {
    const dir = tempDir();
    const socketPath = join(dir, "daemon.sock");
    startFakeDaemon(socketPath, () => ({
      ok: false,
      code: "QUICK_SHARE_DISABLED",
      message: "local quick-share is disabled in the desktop settings",
    }));
    const result = await runBun(cliPath, ["quick-share", "clipboard", "--socket", socketPath]);
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("QUICK_SHARE_DISABLED");
  });
});
