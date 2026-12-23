import {
  LineFramer,
  decodeEnvelope,
  encodeEnvelope,
  makeRequest,
} from "@hyprlink/protocol";

export interface UnixRequestOptions {
  socketPath: string;
  method: string;
  params?: Record<string, unknown>;
  timeoutMs?: number;
  requestId?: string;
}

let requestCounter = 0;

/**
 * Sends one versioned NDJSON request over a Unix socket and resolves with
 * the matching response result.
 *
 * Fails closed: connection errors, malformed frames and timeouts reject
 * instead of returning partial data.
 */
export async function requestUnix(options: UnixRequestOptions): Promise<unknown> {
  const { socketPath, method, params = {}, timeoutMs = 1500 } = options;
  const id = options.requestId ?? `cli-${process.pid}-${++requestCounter}`;
  const framer = new LineFramer();
  const decoder = new TextDecoder();
  const frame = encodeEnvelope(makeRequest(id, method, params));

  return await new Promise<unknown>((resolve, reject) => {
    let socket: Bun.Socket<undefined> | undefined;
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const finish = (error?: Error, value?: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      socket?.end();
      if (error !== undefined) reject(error);
      else resolve(value);
    };

    timer = setTimeout(() => {
      finish(new Error(`no answer from ${socketPath} within ${timeoutMs}ms`));
    }, timeoutMs);

    Bun.connect({
      unix: socketPath,
      socket: {
        open: (connected) => {
          socket = connected;
          connected.write(frame);
        },
        data: (_connected, data) => {
          let frames: string[];
          try {
            frames = framer.push(decoder.decode(data, { stream: true }));
          } catch (error) {
            finish(error instanceof Error ? error : new Error(String(error)));
            return;
          }
          for (const incoming of frames) {
            let envelope;
            try {
              envelope = decodeEnvelope(incoming);
            } catch (error) {
              finish(error instanceof Error ? error : new Error(String(error)));
              return;
            }
            if (!("id" in envelope) || envelope.id !== id) continue;
            if (!("ok" in envelope)) continue;
            if (envelope.ok) {
              finish(undefined, envelope.result);
            } else {
              finish(new Error(`${envelope.error.code}: ${envelope.error.message}`));
            }
          }
        },
        close: () => {
          finish(new Error(`connection to ${socketPath} closed before a response arrived`));
        },
        error: (_connected, error) => {
          finish(error);
        },
      },
    }).catch((error: unknown) => {
      finish(error instanceof Error ? error : new Error(String(error)));
    });
  });
}

/** Structural validator; Zod schemas from @hyprlink/protocol satisfy it. */
export interface Validator<T> {
  parse(value: unknown): T;
}
