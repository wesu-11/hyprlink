/**
 * A request failure with a stable machine-readable code.
 *
 * The IPC server turns these into `{ok: false, error: {code, message}}`.
 * Anything else becomes an opaque INTERNAL error without leaking details.
 */
export class RequestError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "RequestError";
    this.code = code;
  }
}
