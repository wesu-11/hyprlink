/** Bounded subprocess helper: no shell, a hard output cap and a timeout. */

export class ProcessError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "ProcessError";
    this.code = code;
  }
}

export interface RunBoundedOptions {
  /** Maximum bytes kept from stdout; exceeding it kills the process. */
  maxBytes?: number;
  /** Maximum bytes kept from stderr. */
  maxStderrBytes?: number;
  timeoutMs?: number;
  env?: Record<string, string | undefined>;
}

export interface RunBoundedResult {
  stdout: Buffer;
  stderr: string;
  exitCode: number;
}

const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 5000;

async function readLimited(
  stream: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  onExceeded: () => void,
): Promise<Buffer> {
  if (stream === null) return Buffer.alloc(0);
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        onExceeded();
        throw new ProcessError(
          "OUTPUT_TOO_LARGE",
          `command output exceeded ${maxBytes} bytes`,
        );
      }
      chunks.push(value);
    }
  } finally {
    try {
      await reader.cancel();
    } catch {
      // already closed
    }
  }
  return Buffer.concat(chunks);
}

/**
 * Runs `command` without a shell and returns its output.
 *
 * Output beyond `maxBytes` and wall-clock time beyond `timeoutMs` kill the
 * process; both are reported as {@link ProcessError}, never truncated
 * silently.
 */
export async function runBounded(
  command: string[],
  options: RunBoundedOptions = {},
): Promise<RunBoundedResult> {
  if (command.length === 0) {
    throw new ProcessError("INVALID_COMMAND", "command must not be empty");
  }
  const maxBytes = options.maxBytes ?? DEFAULT_MAX_BYTES;
  const maxStderr = options.maxStderrBytes ?? 8192;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;

  const proc = Bun.spawn({
    cmd: command,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: options.env ?? process.env,
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // already exited
    }
  }, timeoutMs);

  try {
    const [stdout, stderr] = await Promise.all([
      readLimited(proc.stdout as ReadableStream<Uint8Array> | null, maxBytes, () =>
        proc.kill(),
      ),
      readLimited(proc.stderr as ReadableStream<Uint8Array> | null, maxStderr, () =>
        proc.kill(),
      ),
    ]);
    const exitCode = await proc.exited;
    if (timedOut) {
      throw new ProcessError("TIMEOUT", `${command[0]} did not finish within ${timeoutMs}ms`);
    }
    return { stdout, stderr: stderr.toString("utf8"), exitCode };
  } finally {
    clearTimeout(timer);
  }
}
