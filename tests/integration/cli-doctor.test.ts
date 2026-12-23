import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DoctorReport } from "../../apps/cli/src/doctor/doctor.ts";
import { repoRoot, runBun } from "../fixtures/run.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempRuntime(): { dir: string; runtime: string } {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-doctor-test-"));
  tempDirs.push(dir);
  const runtime = join(dir, "run");
  mkdirSync(runtime, { recursive: true });
  return { dir, runtime };
}

const cliPath = join(repoRoot, "apps/cli/src/main.ts");

describe("hyprlinkctl doctor", () => {
  test("reports actual capabilities while the daemon is down", async () => {
    const { dir, runtime } = tempRuntime();
    const result = await runBun(cliPath, ["doctor", "--json"], {
      XDG_RUNTIME_DIR: runtime,
      XDG_CONFIG_HOME: join(dir, "config"),
      WAYLAND_DISPLAY: "",
      HYPRLAND_INSTANCE_SIGNATURE: "",
    });
    expect(result.exitCode).toBe(0);
    const report = JSON.parse(result.stdout) as DoctorReport;
    expect(report.daemon.reachable).toBe(false);
    expect(report.daemon.error).not.toBeNull();
    expect(report.checks.find((check) => check.id === "runtime-dir")?.status).toBe("ok");
    expect(report.checks.find((check) => check.id === "daemon")?.status).toBe("warn");
    expect(report.checks.find((check) => check.id === "engine")?.status).toBe("info");
    expect(report.checks.find((check) => check.id === "uinput")?.status).not.toBe("ok");
    expect(report.summary.fail).toBe(0);
    expect(report.summary.ok + report.summary.warn + report.summary.info).toBe(
      report.checks.length,
    );
  });

  test("reports a missing XDG_RUNTIME_DIR as a failure", async () => {
    const { dir } = tempRuntime();
    const result = await runBun(cliPath, ["doctor", "--json"], {
      XDG_RUNTIME_DIR: "",
      XDG_CONFIG_HOME: join(dir, "config"),
      WAYLAND_DISPLAY: "",
      HYPRLAND_INSTANCE_SIGNATURE: "",
    });
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout) as DoctorReport;
    expect(report.checks.find((check) => check.id === "runtime-dir")?.status).toBe("fail");
  });

  test("reports a relative XDG_RUNTIME_DIR as a failure", async () => {
    const { dir } = tempRuntime();
    const result = await runBun(cliPath, ["doctor", "--json"], {
      XDG_RUNTIME_DIR: "relative-run",
      XDG_CONFIG_HOME: join(dir, "config"),
      WAYLAND_DISPLAY: "",
      HYPRLAND_INSTANCE_SIGNATURE: "",
    });
    expect(result.exitCode).toBe(1);
    const report = JSON.parse(result.stdout) as DoctorReport;
    const runtimeCheck = report.checks.find((check) => check.id === "runtime-dir");
    expect(runtimeCheck?.status).toBe("fail");
    expect(runtimeCheck?.detail).toContain("absolute");
  });

  test("rejects relative path overrides before connecting", async () => {
    const { runtime } = tempRuntime();
    const env = { XDG_RUNTIME_DIR: runtime, WAYLAND_DISPLAY: "", HYPRLAND_INSTANCE_SIGNATURE: "" };

    const doctorSocket = await runBun(cliPath, ["doctor", "--json", "--socket", "relative.sock"], env);
    expect(doctorSocket.exitCode).toBe(2);
    expect(doctorSocket.stderr).toContain("must be an absolute path");

    const doctorEngine = await runBun(
      cliPath,
      ["doctor", "--json", "--engine-socket", "relative.sock"],
      env,
    );
    expect(doctorEngine.exitCode).toBe(2);
    expect(doctorEngine.stderr).toContain("must be an absolute path");
  });

  test("prints human-readable output and help", async () => {
    const { dir, runtime } = tempRuntime();
    const result = await runBun(cliPath, ["doctor"], {
      XDG_RUNTIME_DIR: runtime,
      XDG_CONFIG_HOME: join(dir, "config"),
      WAYLAND_DISPLAY: "",
      HYPRLAND_INSTANCE_SIGNATURE: "",
    });
    expect(result.stdout).toContain("HyprLink doctor");
    expect(result.stdout).toContain("summary:");

    const help = await runBun(cliPath, ["doctor", "--help"], {});
    expect(help.exitCode).toBe(0);
    expect(help.stdout).toContain("Usage: hyprlinkctl doctor");
  });
});

describe("hyprlinkctl status", () => {
  test("fails cleanly when the daemon is not running", async () => {
    const { runtime } = tempRuntime();
    const result = await runBun(
      cliPath,
      ["status", "--socket", join(runtime, "hyprlink", "daemon.sock")],
      {},
    );
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("daemon unavailable");
  });

  test("rejects a relative --socket", async () => {
    const result = await runBun(cliPath, ["status", "--socket", "relative.sock"], {});
    expect(result.exitCode).toBe(2);
    expect(result.stderr).toContain("must be an absolute path");
  });
});
