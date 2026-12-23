import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repoRoot } from "../fixtures/run.ts";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-install-test-"));
  tempDirs.push(dir);
  return dir;
}

describe("scripts/install.sh", () => {
  test(
    "generated launcher keeps special characters in the checkout path literal",
    async () => {
      const dir = tempDir();
      // Spaces, command substitutions and both quote styles in one path.
      // A backslash is omitted because Bun 1.4.5 itself normalizes `\` to `/`
      // when opening a script path on Linux (the launcher still passes it
      // literally, as `bash -x` shows).
      const specialRoot = join(dir, "hypr link $(touch PWNED) `touch NOPE` \"double\" 'single'");
      mkdirSync(join(specialRoot, "scripts"), { recursive: true });
      mkdirSync(join(specialRoot, "apps", "cli", "src"), { recursive: true });
      writeFileSync(
        join(specialRoot, "scripts", "install.sh"),
        readFileSync(join(repoRoot, "scripts", "install.sh")),
      );
      const probePath = join(specialRoot, "apps", "cli", "src", "main.ts");
      writeFileSync(
        probePath,
        'console.log(JSON.stringify({ path: import.meta.path, args: Bun.argv.slice(2) }));\n',
      );

      const binHome = join(dir, "bin home");
      const install = Bun.spawn({
        cmd: ["bash", join(specialRoot, "scripts", "install.sh")],
        env: { ...process.env, XDG_BIN_HOME: binHome },
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(await install.exited).toBe(0);

      const launcher = join(binHome, "hyprlinkctl");
      expect(existsSync(launcher)).toBe(true);

      const runCwd = join(dir, "run");
      mkdirSync(runCwd);
      const probe = Bun.spawn({
        cmd: [launcher, "arg with space", "$(touch INJECTED)"],
        cwd: runCwd,
        env: process.env,
        stdout: "pipe",
        stderr: "pipe",
      });
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(probe.stdout).text(),
        new Response(probe.stderr).text(),
        probe.exited,
      ]);
      expect(exitCode, stderr).toBe(0);
      const parsed = JSON.parse(stdout.trim()) as { path: string; args: string[] };
      expect(parsed.args).toEqual(["arg with space", "$(touch INJECTED)"]);
      expect(parsed.path).toBe(probePath);
      // Command substitutions embedded in the checkout path must never run.
      expect(existsSync(join(runCwd, "PWNED"))).toBe(false);
      expect(existsSync(join(runCwd, "NOPE"))).toBe(false);
      expect(existsSync(join(runCwd, "INJECTED"))).toBe(false);
    },
    20000,
  );
});
