import { describe, expect, test } from "bun:test";
import { EngineEvents } from "@hyprlink/protocol";
import { engineHealth, engineSnapshot, deviceView, incomingOffer, transferRecord, FP_A } from "../testing/localsend-fixtures.ts";
import { LocalSendState, parseEngineEvent } from "./state.ts";

describe("LocalSendState", () => {
  test("a snapshot replaces the projection and bumps the revision", () => {
    const state = new LocalSendState(engineHealth({ state: "connecting" }));
    const before = state.revision;
    expect(state.applySnapshot(engineSnapshot({ incoming: [incomingOffer()] }))).toBe(true);
    expect(state.revision).toBeGreaterThan(before);
    const snapshot = state.snapshot();
    expect(snapshot.devices).toHaveLength(1);
    expect(snapshot.incoming).toHaveLength(1);
    expect(snapshot.status?.listener.state).toBe("listening");
  });

  test("events update only their own slice and always increase the revision", () => {
    const state = new LocalSendState(engineHealth());
    state.applySnapshot(engineSnapshot());
    const revisions: number[] = [state.revision];
    expect(
      state.applyEvent(EngineEvents.DeviceDiscovered, deviceView({ fingerprint: FP_A, alias: "New" })),
    ).toBe(true);
    revisions.push(state.revision);
    expect(
      state.applyEvent(EngineEvents.IncomingRequest, incomingOffer({ requestId: "r1" })),
    ).toBe(true);
    revisions.push(state.revision);
    expect(
      state.applyEvent(EngineEvents.IncomingResolved, {
        requestId: "r1",
        decision: "declined",
        reason: "test",
      }),
    ).toBe(true);
    revisions.push(state.revision);
    expect(
      state.applyEvent(EngineEvents.TransferProgress, transferRecord({ transferId: "t1" })),
    ).toBe(true);
    revisions.push(state.revision);
    for (let index = 1; index < revisions.length; index += 1) {
      expect(revisions[index]!).toBeGreaterThan(revisions[index - 1]!);
    }
    expect(state.incomingResult().offers).toHaveLength(0);
    expect(state.transfersResult().transfers).toHaveLength(1);
  });

  test("invalid and unknown events are dropped without touching state", () => {
    const state = new LocalSendState(engineHealth());
    state.applySnapshot(engineSnapshot());
    const revision = state.revision;
    expect(state.applyEvent("localsend.unknown", { anything: true })).toBe(false);
    expect(state.applyEvent(EngineEvents.DeviceDiscovered, { fingerprint: "short" })).toBe(false);
    expect(state.applyEvent(EngineEvents.TransferProgress, { transferId: 1 })).toBe(false);
    expect(state.revision).toBe(revision);
  });

  test("a disconnected engine clears volatile state but keeps transfer history", () => {
    const state = new LocalSendState(engineHealth());
    state.applySnapshot(engineSnapshot({ transfers: [transferRecord()] }));
    const health = engineHealth({ state: "disconnected", engineVersion: null, protocolVersion: null });
    expect(state.markEngineDisconnected(health)).toBe(true);
    const snapshot = state.snapshot();
    expect(snapshot.status).toBeNull();
    expect(snapshot.devices).toHaveLength(0);
    expect(snapshot.incoming).toHaveLength(0);
    expect(snapshot.transfers).toHaveLength(1);
    expect(snapshot.engine.state).toBe("disconnected");
  });

  test("parseEngineEvent tags payloads for safe forwarding", () => {
    const parsed = parseEngineEvent(EngineEvents.IncomingRequest, incomingOffer());
    expect(parsed?.kind).toBe("incoming");
    if (parsed?.kind === "incoming") expect(parsed.offer.requestId).toBe("req-1");
    expect(parseEngineEvent(EngineEvents.DeviceExpired, { fingerprint: FP_A })).toEqual({
      kind: "expired",
      fingerprint: FP_A,
    });
    expect(parseEngineEvent(EngineEvents.DeviceExpired, { fingerprint: "nope" })).toBeNull();
  });
});
