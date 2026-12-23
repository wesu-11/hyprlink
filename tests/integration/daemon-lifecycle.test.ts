import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../fixtures/run.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-lifecycle-test-"));
  tempDirs.push(dir);
  return dir;
}

async function waitForFile(path: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await Bun.sleep(20);
  }
  throw new Error(`${path} did not appear in time`);
}

function spawnDaemon(
  args: string[],
  options: { cwd?: string; env?: Record<string, string> } = {},
): Bun.Subprocess {
  return Bun.spawn({
    cmd: [process.execPath, join(repoRoot, "apps/daemon/src/main.ts"), ...args],
    cwd: options.cwd ?? repoRoot,
    env: { ...process.env, ...options.env },
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function exitWithin(proc: Bun.Subprocess, timeoutMs: number): Promise<number | "timeout"> {
  return await Promise.race([proc.exited, Bun.sleep(timeoutMs).then(() => "timeout" as const)]);
}

describe("hyprlinkd lifecycle", () => {
  test(
    "a second daemon exits nonzero instead of staying alive on an occupied socket",
    async () => {
      const dir = tempDir();
      const runtime = join(dir, "run");
      mkdirSync(runtime, { recursive: true });
      const socketPath = join(runtime, "hyprlink", "daemon.sock");
      const engineSocket = join(runtime, "hyprlink", "localsend.sock");
      const configPath = join(dir, "config.toml");
      writeFileSync(configPath, "");
      const args = [
        "--socket",
        socketPath,
        "--engine-socket",
        engineSocket,
        "--config",
        configPath,
        "--log-level",
        "error",
      ];
      const env = {
        XDG_RUNTIME_DIR: runtime,
        XDG_CONFIG_HOME: join(dir, "config"),
        XDG_DATA_HOME: join(dir, "data"),
        XDG_CACHE_HOME: join(dir, "cache"),
        XDG_STATE_HOME: join(dir, "state"),
      };

      const first = spawnDaemon(args, { env });
      try {
        await waitForFile(socketPath);
        const second = spawnDaemon(args, { env });
        const code = await exitWithin(second, 5000);
        if (code === "timeout") {
          second.kill("SIGKILL");
          await second.exited;
        }
        expect(code).not.toBe("timeout");
        expect(code).not.toBe(0);
      } finally {
        first.kill("SIGTERM");
        expect(await first.exited).toBe(0);
      }
    },
    20000,
  );

  test("relative paths are rejected before any filesystem effect", async () => {
    const dir = tempDir();
    const runtime = join(dir, "run");
    mkdirSync(runtime, { recursive: true });
    const cwd = join(dir, "cwd");
    mkdirSync(cwd);
    const configPath = join(dir, "config.toml");
    writeFileSync(configPath, "");

    for (const args of [
      ["--socket", "relative.sock"],
      ["--engine-socket", "relative.sock"],
    ]) {
      const proc = spawnDaemon([...args, "--config", configPath, "--log-level", "error"], {
        cwd,
        env: {
          XDG_RUNTIME_DIR: runtime,
          XDG_CONFIG_HOME: join(dir, "config"),
          XDG_DATA_HOME: join(dir, "data"),
          XDG_CACHE_HOME: join(dir, "cache"),
          XDG_STATE_HOME: join(dir, "state"),
        },
      });
      expect(await proc.exited).toBe(2);
      expect(existsSync(join(cwd, "relative.sock"))).toBe(false);
      // Rejected before the runtime directory is created or chmodded.
      expect(existsSync(join(runtime, "hyprlink"))).toBe(false);
    }

    // A relative XDG_RUNTIME_DIR is rejected the same way.
    const proc = spawnDaemon(["--config", configPath, "--log-level", "error"], {
      cwd,
      env: { XDG_RUNTIME_DIR: "relative-run" },
    });
    expect(await proc.exited).toBe(2);
    expect(existsSync(join(cwd, "relative-run"))).toBe(false);
  }, 20000);
});
