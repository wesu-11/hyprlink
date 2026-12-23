import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DaemonMethods,
  EngineGetStatusResultSchema,
  type DaemonStatusResult,
  type EngineHealth,
} from "@hyprlink/protocol";
import { requestUnix } from "../../apps/cli/src/client/unix-client.ts";
import { repoRoot, runBun } from "../fixtures/run.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function waitForFile(path: string, timeoutMs = 5000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return;
    await Bun.sleep(20);
  }
  throw new Error(`${path} did not appear in time`);
}

/**
 * The engine socket does not exist in this test, so the daemon cycles between
 * `connecting` and `disconnected`. Wait until it settles in the expected
 * state instead of assuming one synchronous value.
 */
async function waitForStableEngineHealth(
  socketPath: string,
  timeoutMs = 3000,
): Promise<EngineHealth> {
  const deadline = Date.now() + timeoutMs;
  let last: EngineHealth | undefined;
  while (Date.now() < deadline) {
    const raw = await requestUnix({
      socketPath,
      method: DaemonMethods.EngineGetStatus,
      timeoutMs: 1000,
    });
    last = EngineGetStatusResultSchema.parse(raw).health;
    if (last.state === "disconnected") return last;
    await Bun.sleep(25);
  }
  throw new Error(`engine health did not settle: ${JSON.stringify(last)}`);
}

describe("hyprlinkd end-to-end", () => {
  test(
    "serves status over its socket and exits cleanly on SIGTERM",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "hyprlink-daemon-test-"));
      tempDirs.push(dir);
      const runtime = join(dir, "run");
      mkdirSync(runtime, { recursive: true });
      const socketPath = join(runtime, "hyprlink", "daemon.sock");
      const engineSocket = join(runtime, "hyprlink", "localsend.sock");
      const configPath = join(dir, "config.toml");
      writeFileSync(configPath, "");

      const daemon = Bun.spawn({
        cmd: [
          process.execPath,
          join(repoRoot, "apps/daemon/src/main.ts"),
          "--socket",
          socketPath,
          "--engine-socket",
          engineSocket,
          "--config",
          configPath,
          "--log-level",
          "warn",
        ],
        // The test owns its runtime directory; do not rely on an ambient
        // XDG_RUNTIME_DIR (a clean CI runner has none).
        env: {
          ...process.env,
          XDG_RUNTIME_DIR: runtime,
          XDG_CONFIG_HOME: join(dir, "config"),
          XDG_DATA_HOME: join(dir, "data"),
          XDG_CACHE_HOME: join(dir, "cache"),
          XDG_STATE_HOME: join(dir, "state"),
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      try {
        await waitForFile(socketPath);
        const status = await runBun(
          join(repoRoot, "apps/cli/src/main.ts"),
          ["status", "--socket", socketPath, "--json"],
          {},
        );
        expect(status.exitCode).toBe(0);
        const parsed = JSON.parse(status.stdout) as DaemonStatusResult;
        expect(parsed.socketPath).toBe(socketPath);
        expect(parsed.engine.socketPath).toBe(engineSocket);

        const health = await waitForStableEngineHealth(socketPath);
        expect(health.state).toBe("disconnected");
        expect(health.engineVersion).toBeNull();
        expect(health.protocolVersion).toBeNull();

        const doctor = await runBun(
          join(repoRoot, "apps/cli/src/main.ts"),
          [
            "doctor",
            "--json",
            "--socket",
            socketPath,
            "--engine-socket",
            engineSocket,
            "--config",
            configPath,
          ],
          { XDG_RUNTIME_DIR: runtime },
        );
        const report = JSON.parse(doctor.stdout) as {
          daemon: { reachable: boolean };
          checks: Array<{ id: string; status: string }>;
        };
        expect(report.daemon.reachable).toBe(true);
        expect(report.checks.find((check) => check.id === "daemon")?.status).toBe("ok");
      } finally {
        daemon.kill("SIGTERM");
        const exitCode = await daemon.exited;
        expect(exitCode).toBe(0);
      }
    },
    20000,
  );
});
