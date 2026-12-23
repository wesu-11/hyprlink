import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DaemonMethods,
  DesktopStateSnapshotSchema,
  PairingOverviewSchema,
} from "@hyprlink/protocol";
import { requestUnix } from "../../apps/cli/src/client/unix-client.ts";
import { repoRoot } from "../fixtures/run.ts";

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

describe("phone daemon IPC", () => {
  test(
    "registers the phone, pairing and Hyprland methods without opening a listener",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "hyprlink-phone-ipc-"));
      tempDirs.push(dir);
      const runtime = join(dir, "run");
      mkdirSync(runtime, { recursive: true });
      const socketPath = join(runtime, "hyprlink", "daemon.sock");
      const configPath = join(dir, "config.toml");
      writeFileSync(configPath, "");

      const daemon = Bun.spawn({
        cmd: [
          process.execPath,
          join(repoRoot, "apps/daemon/src/main.ts"),
          "--socket",
          socketPath,
          "--engine-socket",
          join(runtime, "hyprlink", "localsend.sock"),
          "--config",
          configPath,
          "--log-level",
          "error",
        ],
        env: {
          ...process.env,
          XDG_RUNTIME_DIR: runtime,
          XDG_CONFIG_HOME: join(dir, "config"),
          XDG_DATA_HOME: join(dir, "data"),
          XDG_CACHE_HOME: join(dir, "cache"),
          XDG_STATE_HOME: join(dir, "state"),
          HYPRLAND_INSTANCE_SIGNATURE: "",
          WAYLAND_DISPLAY: "",
        },
        stdout: "pipe",
        stderr: "pipe",
      });

      try {
        await waitForFile(socketPath);

        const phone = PairingOverviewSchema.parse(
          await requestUnix({
            socketPath,
            method: DaemonMethods.PhoneGetStatus,
            timeoutMs: 2000,
          }),
        );
        expect(phone.enabled).toBe(false);
        expect(phone.devices).toEqual([]);
        expect(phone.port).toBe(4443);

        const devices = (await requestUnix({
          socketPath,
          method: DaemonMethods.DevicesListPhones,
          timeoutMs: 2000,
        })) as { devices: unknown[] };
        expect(devices.devices).toEqual([]);

        const desktop = DesktopStateSnapshotSchema.parse(
          await requestUnix({
            socketPath,
            method: DaemonMethods.HyprlandGetSnapshot,
            timeoutMs: 2000,
          }),
        );
        expect(desktop.health.state).toBe("disconnected");

        // A meaningful null result is preserved, not coerced to {}.
        expect(
          await requestUnix({
            socketPath,
            method: DaemonMethods.PhoneGetTlsInfo,
            timeoutMs: 2000,
          }),
        ).toBeNull();

        await expect(
          requestUnix({
            socketPath,
            method: DaemonMethods.PairingStart,
            timeoutMs: 2000,
          }),
        ).rejects.toThrow(/PHONE_API_DISABLED/);

        // No phone listener was started: no TLS material is generated.
        expect(existsSync(join(dir, "state", "hyprlink", "tls"))).toBe(false);
      } finally {
        daemon.kill("SIGTERM");
        expect(await daemon.exited).toBe(0);
      }
    },
    20000,
  );
});
