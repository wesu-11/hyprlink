import { runBounded, ProcessError, type RunBoundedResult } from "../util/process.ts";

/**
 * Fixed-execution runtime for Phase 4 desktop tools.
 *
 * Every action maps to a fixed executable + argv table. There is no shell,
 * no string interpolation of phone input into a command line, and no
 * environment-based command construction.
 */

export interface CommandResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}

export interface ToolExecutor {
  /** Tool presence check (PATH lookup). */
  available(name: string): boolean;
  /** Runs a fixed argv without a shell. */
  execute(command: string[], options?: { timeoutMs?: number }): Promise<CommandResult>;
  /**
   * Starts a fixed argv detached (for long-running tools like hyprsunset
   * that must outlive the request). Returns false when the binary is absent.
   */
  spawnDetached(command: string[]): boolean;
}

export function detectTool(name: string): boolean {
  return Bun.which(name) !== null;
}

function toCommandResult(result: RunBoundedResult): CommandResult {
  return {
    ok: result.exitCode === 0,
    exitCode: result.exitCode,
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr,
  };
}

export function createToolExecutor(): ToolExecutor {
  return {
    available: detectTool,
    execute: async (command, options) => {
      if (command.length === 0) throw new Error("command must not be empty");
      try {
        return toCommandResult(
          await runBounded(command, { timeoutMs: options?.timeoutMs ?? 5000 }),
        );
      } catch (error) {
        if (error instanceof ProcessError) {
          return { ok: false, exitCode: null, stdout: "", stderr: error.message };
        }
        throw error;
      }
    },
    spawnDetached: (command) => {
      if (command.length === 0) return false;
      if (Bun.which(command[0]!) === null) return false;
      const proc = Bun.spawn({
        cmd: command,
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
        // Detach so the child survives the request (e.g. hyprsunset).
        detached: true,
      });
      proc.unref();
      return true;
    },
  };
}
