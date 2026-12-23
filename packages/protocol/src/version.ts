/**
 * Version of the HyprLink local IPC protocol.
 *
 * Both the daemon <-> CLI/Quickshell protocol and the daemon <-> engine
 * protocol use this version in every envelope (`"v": 1`). A breaking change
 * to an envelope or method payload requires a new version; unknown versions
 * must be rejected, never guessed at.
 */
export const PROTOCOL_VERSION = 1 as const;

/** Maximum size of a single newline-delimited JSON frame, in bytes. */
export const MAX_FRAME_BYTES = 1024 * 1024;

/** Maximum length of a request id, method name or event name. */
export const MAX_NAME_LENGTH = 128;
