import { z } from "zod";
import { assertFrameSize, ProtocolError, type ProtocolErrorCode } from "./errors.ts";
import { MAX_NAME_LENGTH, PROTOCOL_VERSION } from "./version.ts";

const RequestIdSchema = z.string().min(1).max(MAX_NAME_LENGTH);
const MethodSchema = z.string().min(1).max(MAX_NAME_LENGTH);
const ParamsSchema = z.record(z.string(), z.unknown());
const JsonObjectSchema = z.record(z.string(), z.unknown());

/** `{"v":1,"id":"req-001","method":"devices.list","params":{}}` */
export const RequestEnvelopeSchema = z
  .object({
    v: z.literal(PROTOCOL_VERSION),
    id: RequestIdSchema,
    method: MethodSchema,
    params: ParamsSchema.default({}),
  })
  .strict();

/** `{"v":1,"id":"req-001","ok":true,"result":{}}` */
export const SuccessResponseEnvelopeSchema = z
  .object({
    v: z.literal(PROTOCOL_VERSION),
    id: RequestIdSchema,
    ok: z.literal(true),
    result: z.unknown(),
  })
  .strict();

export const ErrorResponseBodySchema = z
  .object({
    code: z.string().min(1).max(MAX_NAME_LENGTH),
    message: z.string().min(1).max(2048),
  })
  .strict();

/** `{"v":1,"id":"req-001","ok":false,"error":{"code":"...","message":"..."}}` */
export const ErrorResponseEnvelopeSchema = z
  .object({
    v: z.literal(PROTOCOL_VERSION),
    id: RequestIdSchema,
    ok: z.literal(false),
    error: ErrorResponseBodySchema,
  })
  .strict();

export const ResponseEnvelopeSchema = z.union([
  SuccessResponseEnvelopeSchema,
  ErrorResponseEnvelopeSchema,
]);

/** `{"v":1,"event":"transfer.progress","data":{}}` */
export const EventEnvelopeSchema = z
  .object({
    v: z.literal(PROTOCOL_VERSION),
    event: z.string().min(1).max(MAX_NAME_LENGTH),
    data: JsonObjectSchema.default({}),
  })
  .strict();

export const EnvelopeSchema = z.union([
  RequestEnvelopeSchema,
  ResponseEnvelopeSchema,
  EventEnvelopeSchema,
]);

export type RequestEnvelope = z.infer<typeof RequestEnvelopeSchema>;
export type ResponseEnvelope = z.infer<typeof ResponseEnvelopeSchema>;
export type EventEnvelope = z.infer<typeof EventEnvelopeSchema>;
export type Envelope = z.infer<typeof EnvelopeSchema>;

function requestIdOf(raw: unknown): string | undefined {
  if (typeof raw !== "object" || raw === null) return undefined;
  const id = (raw as Record<string, unknown>)["id"];
  return typeof id === "string" && id.length > 0 && id.length <= MAX_NAME_LENGTH ? id : undefined;
}

function describeIssues(error: z.ZodError): string {
  return error.issues
    .map((issue) => `${issue.path.length > 0 ? issue.path.join(".") : "<root>"}: ${issue.message}`)
    .join("; ");
}

/**
 * Parses one newline-delimited JSON frame (without the trailing newline).
 *
 * Rejects unknown protocol versions before shape validation so callers can
 * answer with a `VERSION_MISMATCH` error instead of a generic bad request.
 */
export function decodeEnvelope(frame: string): Envelope {
  assertFrameSize(frame);
  let raw: unknown;
  try {
    raw = JSON.parse(frame);
  } catch {
    throw new ProtocolError("BAD_REQUEST", "frame is not valid JSON");
  }
  const id = requestIdOf(raw);
  const version =
    typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>)["v"] : undefined;
  if (version !== PROTOCOL_VERSION) {
    throw new ProtocolError(
      "VERSION_MISMATCH",
      `unsupported protocol version: ${typeof version === "undefined" ? "missing" : String(version)}`,
      id,
    );
  }
  const parsed = EnvelopeSchema.safeParse(raw);
  if (!parsed.success) {
    throw new ProtocolError("BAD_REQUEST", describeIssues(parsed.error), id);
  }
  return parsed.data;
}

/** Serializes an envelope as one frame, including the trailing newline. */
export function encodeEnvelope(envelope: Envelope): string {
  const line = JSON.stringify(envelope);
  assertFrameSize(line);
  return `${line}\n`;
}

export function makeRequest(
  id: string,
  method: string,
  params: Record<string, unknown> = {},
): RequestEnvelope {
  return { v: PROTOCOL_VERSION, id, method, params };
}

export function makeResult(id: string, result: unknown): ResponseEnvelope {
  return { v: PROTOCOL_VERSION, id, ok: true, result };
}

export function makeError(
  id: string,
  code: ProtocolErrorCode | string,
  message: string,
): ResponseEnvelope {
  return { v: PROTOCOL_VERSION, id, ok: false, error: { code, message } };
}

export function makeEvent(event: string, data: Record<string, unknown> = {}): EventEnvelope {
  return { v: PROTOCOL_VERSION, event, data };
}
