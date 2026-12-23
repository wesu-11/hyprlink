import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PairingManager } from "./pairing.ts";
import { DeviceStore } from "./devices.ts";
import { Logger } from "../util/log.ts";
import { TokenBucketRateLimiter } from "../util/rate-limit.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function setup(options: { now?: () => number; claimLimiter?: TokenBucketRateLimiter } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-pairing-"));
  tempDirs.push(dir);
  const devices = DeviceStore.open(join(dir, "hyprlink.sqlite"), {
    now: options.now ?? (() => 1000),
  });
  const pairing = new PairingManager({
    devices,
    logger: new Logger({ level: "error", sink: () => {} }),
    now: options.now ?? (() => 1000),
    ...(options.claimLimiter === undefined ? {} : { claimLimiter: options.claimLimiter }),
  });
  return { devices, pairing };
}

const claimInput = (secret: string) => ({
  secret,
  deviceName: "Pixel 9",
  deviceModel: "Pixel",
  remoteKey: "192.0.2.10",
});

describe("PairingManager", () => {
  test("completes the full lifecycle and delivers the token exactly once", () => {
    const { devices, pairing } = setup();
    const { secret, challengeId } = pairing.createChallenge();
    expect(challengeId).toMatch(/^prc_[0-9a-f]{16}$/);

    const { claimId } = pairing.claim(claimInput(secret));
    expect(claimId).toMatch(/^clm_[0-9a-f]{32}$/);
    expect(pairing.pendingClaims()).toHaveLength(1);
    expect(pairing.poll(claimId, "192.0.2.10")).toEqual({
      status: "pending",
      device: null,
      token: null,
    });

    const approved = pairing.approve(claimId);
    expect(approved.permissions).toEqual(["state.read"]);
    const result = pairing.poll(claimId, "192.0.2.10");
    expect(result.status).toBe("approved");
    expect(result.device?.deviceId).toBe(approved.deviceId);
    expect(result.token).toMatch(/^hl1_/);
    expect(devices.authenticate(result.token!)).not.toBeNull();

    // The claim and its credential were consumed.
    expect(() => pairing.poll(claimId, "192.0.2.10")).toThrow(/unknown/);
    expect(pairing.pendingClaims()).toEqual([]);
    devices.close();
  });

  test("rejects a wrong or reused secret", () => {
    const { devices, pairing } = setup();
    const { secret } = pairing.createChallenge();
    expect(() => pairing.claim(claimInput("A".repeat(43)))).toThrow(/invalid or used/);
    pairing.claim(claimInput(secret));
    expect(() => pairing.claim(claimInput(secret))).toThrow(/invalid or used/);
    devices.close();
  });

  test("expires challenges and claims", () => {
    let now = 1000;
    const { devices, pairing } = setup({ now: () => now });
    const { secret } = pairing.createChallenge();
    now = 1000 + 2 * 60 * 1000 + 1;
    expect(() => pairing.claim(claimInput(secret))).toThrow(/expired/);

    const second = pairing.createChallenge();
    const { claimId } = pairing.claim(claimInput(second.secret));
    now += 2 * 60 * 1000 + 1;
    expect(() => pairing.poll(claimId, "192.0.2.10")).toThrow(/expired/);
    expect(pairing.pendingClaims()).toEqual([]);
    devices.close();
  });

  test("rejection is reported once and then forgotten", () => {
    const { devices, pairing } = setup();
    const { secret } = pairing.createChallenge();
    const { claimId } = pairing.claim(claimInput(secret));
    pairing.reject(claimId);
    expect(pairing.poll(claimId, "192.0.2.10").status).toBe("rejected");
    expect(() => pairing.poll(claimId, "192.0.2.10")).toThrow(/unknown/);
    devices.close();
  });

  test("an approved but undelivered credential is revoked on expiry", () => {
    let now = 1000;
    const { devices, pairing } = setup({ now: () => now });
    const { secret } = pairing.createChallenge();
    const { claimId } = pairing.claim(claimInput(secret));
    const device = pairing.approve(claimId);
    now += 2 * 60 * 1000 + 1;
    pairing.expire();
    expect(devices.get(device.deviceId)).toBeNull();
    devices.close();
  });

  test("cancelAll rejects pending claims and revokes undelivered approvals", () => {
    const { devices, pairing } = setup();
    const first = pairing.createChallenge();
    const second = pairing.createChallenge();
    pairing.claim(claimInput(first.secret));
    const approvedClaim = pairing.claim(claimInput(second.secret));
    const device = pairing.approve(approvedClaim.claimId);
    pairing.cancelAll();
    expect(pairing.pendingClaims()).toEqual([]);
    expect(devices.get(device.deviceId)).toBeNull();
    devices.close();
  });

  test("bounds live challenges", () => {
    const { devices, pairing } = setup();
    for (let i = 0; i < 4; i++) pairing.createChallenge();
    expect(() => pairing.createChallenge()).toThrow(/too many pairing challenges/);
    devices.close();
  });

  test("rate-limits pairing attempts", () => {
    let now = 0;
    const limiter = new TokenBucketRateLimiter({
      capacity: 1,
      refillPerSecond: 1,
      now: () => now,
    });
    const { devices, pairing } = setup({ claimLimiter: limiter });
    const first = pairing.createChallenge();
    pairing.claim(claimInput(first.secret));
    const second = pairing.createChallenge();
    expect(() => pairing.claim(claimInput(second.secret))).toThrow(/too many pairing attempts/);
    now = 1000;
    expect(pairing.claim(claimInput(second.secret)).claimId).toMatch(/^clm_/);
    devices.close();
  });
});
