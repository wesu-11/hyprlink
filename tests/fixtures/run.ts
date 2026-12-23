import { join } from "node:path";

export const repoRoot = join(import.meta.dir, "..", "..");

export interface RunResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

/** Runs a TypeScript entry point with the Bun binary. */
export async function runBun(
  scriptPath: string,
  args: string[],
  env: Record<string, string | undefined> = {},
): Promise<RunResult> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries({ ...process.env, ...env })) {
    if (value !== undefined) merged[key] = value;
  }
  const proc = Bun.spawn({
    cmd: [process.execPath, scriptPath, ...args],
    env: merged,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}
