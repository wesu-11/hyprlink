import { MAX_FRAME_BYTES } from "./version.ts";

export const PROTOCOL_ERROR_CODES = [
  "BAD_REQUEST",
  "VERSION_MISMATCH",
  "METHOD_NOT_FOUND",
  "FRAME_TOO_LARGE",
  "INTERNAL",
] as const;

export type ProtocolErrorCode = (typeof PROTOCOL_ERROR_CODES)[number];

/** An error detected while decoding or validating a protocol frame. */
export class ProtocolError extends Error {
  readonly code: ProtocolErrorCode;
  /** Request id when it could be recovered from the offending frame. */
  readonly requestId: string | undefined;

  constructor(code: ProtocolErrorCode, message: string, requestId?: string) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
    this.requestId = requestId;
  }
}

/**
 * Throws a {@link ProtocolError} if `frame` (without its trailing newline)
 * exceeds the maximum frame size.
 */
export function assertFrameSize(frame: string, requestId?: string): void {
  // Frames are JSON text; byte length is what the limit is about.
  const bytes = new TextEncoder().encode(frame).byteLength;
  if (bytes > MAX_FRAME_BYTES) {
    throw new ProtocolError(
      "FRAME_TOO_LARGE",
      `frame of ${bytes} bytes exceeds the ${MAX_FRAME_BYTES} byte limit`,
      requestId,
    );
  }
}
