import { describe, expect, test } from "bun:test";
import {
  LineFramer,
  PROTOCOL_VERSION,
  ProtocolError,
  decodeEnvelope,
  encodeEnvelope,
  makeError,
  makeEvent,
  makeRequest,
  makeResult,
} from "@hyprlink/protocol";

describe("envelope", () => {
  test("request round-trips through a frame", () => {
    const request = makeRequest("req-1", "engine.status", {});
    const frame = encodeEnvelope(request);
    expect(frame.endsWith("\n")).toBe(true);
    expect(decodeEnvelope(frame.trimEnd())).toEqual(request);
  });

  test("success and error responses round-trip", () => {
    for (const response of [makeResult("req-2", { devices: [] }), makeError("req-3", "METHOD_NOT_FOUND", "unknown")]) {
      const frame = encodeEnvelope(response);
      expect(decodeEnvelope(frame.trimEnd())).toEqual(response);
    }
  });

  test("events round-trip", () => {
    const event = makeEvent("transfer.progress", { sentBytes: 1 });
    expect(decodeEnvelope(encodeEnvelope(event).trimEnd())).toEqual(event);
  });

  test("rejects a different protocol version with the request id", () => {
    try {
      decodeEnvelope('{"v":2,"id":"req-9","method":"x","params":{}}');
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ProtocolError);
      expect((error as ProtocolError).code).toBe("VERSION_MISMATCH");
      expect((error as ProtocolError).requestId).toBe("req-9");
    }
  });

  test("rejects a missing protocol version", () => {
    expect(() => decodeEnvelope('{"id":"a","method":"x"}')).toThrow(/protocol version/);
  });

  test("rejects unknown fields on a request", () => {
    expect(() =>
      decodeEnvelope(`{"v":${PROTOCOL_VERSION},"id":"a","method":"x","params":{},"extra":true}`),
    ).toThrow();
  });

  test("rejects non-JSON and non-object frames", () => {
    expect(() => decodeEnvelope("not json")).toThrow();
    expect(() => decodeEnvelope("[]")).toThrow();
    expect(() => decodeEnvelope("null")).toThrow();
  });

  test("name bounds count code points like the Rust protocol", () => {
    const emoji = "😀"; // one code point, two UTF-16 code units
    const frame = (id: string) =>
      JSON.stringify({ v: PROTOCOL_VERSION, id, method: "x", params: {} });
    expect(() => decodeEnvelope(frame(emoji.repeat(128)))).not.toThrow();
    expect(() => decodeEnvelope(frame(emoji.repeat(129)))).toThrow();
  });

  test("rejects an oversized frame", () => {
    const big = JSON.stringify(makeResult("a", "x".repeat(1024 * 1024 + 10)));
    expect(() => decodeEnvelope(big)).toThrow(ProtocolError);
    expect(() => encodeEnvelope(makeResult("a", "x".repeat(1024 * 1024 + 10)))).toThrow(
      ProtocolError,
    );
  });
});

describe("LineFramer", () => {
  test("reassembles a frame split across chunks", () => {
    const framer = new LineFramer();
    expect(framer.push('{"v":1,"event":"a"')).toEqual([]);
    expect(framer.push(',"data":{}}\n')).toEqual(['{"v":1,"event":"a","data":{}}']);
    expect(framer.pending).toBe("");
  });

  test("splits several frames from one chunk and skips empty lines", () => {
    const framer = new LineFramer();
    expect(framer.push('{"v":1,"event":"a"}\n\n{"v":1,"event":"b"}\n')).toEqual([
      '{"v":1,"event":"a"}',
      '{"v":1,"event":"b"}',
    ]);
  });

  test("keeps an unterminated tail pending", () => {
    const framer = new LineFramer();
    expect(framer.push("partial")).toEqual([]);
    expect(framer.pending).toBe("partial");
  });

  test("rejects an oversized frame and drops the buffer", () => {
    const framer = new LineFramer(16);
    expect(() => framer.push("x".repeat(17))).toThrow(ProtocolError);
    expect(framer.pending).toBe("");
  });

  test("rejects an oversized frame even after a newline", () => {
    const framer = new LineFramer(16);
    expect(() => framer.push(`${"x".repeat(17)}\n`)).toThrow(ProtocolError);
  });
});
