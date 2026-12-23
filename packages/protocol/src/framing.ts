import { ProtocolError } from "./errors.ts";
import { MAX_FRAME_BYTES } from "./version.ts";

/**
 * Incremental decoder for newline-delimited JSON frames.
 *
 * A socket read is not a frame: chunks may contain several frames or half a
 * frame. Feed every chunk to {@link push} and handle the complete frames it
 * returns. A trailing frame without a newline is never emitted: it is
 * incomplete and must be discarded when the connection ends.
 */
export class LineFramer {
  readonly #maxFrameBytes: number;
  #buffer = "";

  constructor(maxFrameBytes: number = MAX_FRAME_BYTES) {
    this.#maxFrameBytes = maxFrameBytes;
  }

  /** Bytes received but not yet terminated by a newline. */
  get pending(): string {
    return this.#buffer;
  }

  push(chunk: string): string[] {
    this.#buffer += chunk;
    const frames: string[] = [];
    for (;;) {
      const index = this.#buffer.indexOf("\n");
      if (index === -1) break;
      const line = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 1);
      this.#checkSize(line);
      if (line.length > 0) frames.push(line);
    }
    this.#checkSize(this.#buffer);
    return frames;
  }

  reset(): void {
    this.#buffer = "";
  }

  #checkSize(frame: string): void {
    const bytes = new TextEncoder().encode(frame).byteLength;
    if (bytes > this.#maxFrameBytes) {
      this.#buffer = "";
      throw new ProtocolError(
        "FRAME_TOO_LARGE",
        `frame of ${bytes} bytes exceeds the ${this.#maxFrameBytes} byte limit`,
      );
    }
  }
}
