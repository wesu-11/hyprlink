import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  PAIRING_TTL_MS,
  type PairingClaimView,
  type PhoneDevice,
} from "@hyprlink/protocol";
import { RequestError } from "../ipc/errors.ts";
import type { Logger } from "../util/log.ts";
import type { TokenBucketRateLimiter } from "../util/rate-limit.ts";
import type { DeviceStore } from "./devices.ts";

/**
 * Phone pairing lifecycle.
 *
 * 1. The desktop creates a challenge; only its hash is kept in memory.
 * 2. The phone claims it with the one-time secret; the challenge is consumed.
 * 3. The desktop approves or rejects the pending claim explicitly.
 * 4. Approval creates the device credential; the token is handed to the phone
 *    exactly once when it polls the claim status.
 *
 * Challenges and claims live in memory, are two-minute single-use values and
 * fail closed. Paired devices (hashed tokens) are the only persisted part.
 */

const CLAIM_ID = /^clm_[0-9a-f]{32}$/;
const SECRET_PATTERN = /^[A-Za-z0-9_-]{43}$/;

interface ChallengeRecord {
  challengeId: string;
  secretHash: Buffer;
  createdAtMs: number;
  expiresAtMs: number;
}

interface ClaimRecord {
  claimId: string;
  challengeId: string;
  deviceName: string;
  deviceModel: string | null;
  requestedAtMs: number;
  expiresAtMs: number;
  status: "pending" | "approved" | "rejected";
  device: PhoneDevice | null;
  /** Undelivered credential; cleared as soon as the phone polls it. */
  token: string | null;
  /** Source IP that created this claim; validated on each poll. */
  remoteKey: string;
}

export interface PairingManagerOptions {
  devices: DeviceStore;
  logger: Logger;
  now?: () => number;
  ttlMs?: number;
  maxChallenges?: number;
  maxClaims?: number;
  claimLimiter?: TokenBucketRateLimiter;
  pollLimiter?: TokenBucketRateLimiter;
  /** Notified when a phone creates a pending claim (desktop UI refresh). */
  onClaim?: () => void;
}

function hashSecret(secret: string): Buffer {
  return createHash("sha256").update(secret, "utf8").digest();
}

export interface PairingClaimInput {
  secret: string;
  deviceName: string;
  deviceModel?: string;
  /** Rate-limit key (remote address); never logged with the secret. */
  remoteKey: string;
}

export interface PairingPollResult {
  status: "pending" | "approved" | "rejected";
  device: PhoneDevice | null;
  /** Present exactly once, on the approved response. */
  token: string | null;
}

export class PairingManager {
  readonly #devices: DeviceStore;
  readonly #logger: Logger;
  readonly #now: () => number;
  readonly #ttlMs: number;
  readonly #maxChallenges: number;
  readonly #maxClaims: number;
  readonly #claimLimiter: TokenBucketRateLimiter | undefined;
  readonly #pollLimiter: TokenBucketRateLimiter | undefined;
  readonly #onClaim: (() => void) | undefined;
  readonly #challenges = new Map<string, ChallengeRecord>();
  readonly #claims = new Map<string, ClaimRecord>();

  constructor(options: PairingManagerOptions) {
    this.#devices = options.devices;
    this.#logger = options.logger;
    this.#now = options.now ?? Date.now;
    this.#ttlMs = options.ttlMs ?? PAIRING_TTL_MS;
    this.#maxChallenges = options.maxChallenges ?? 4;
    this.#maxClaims = options.maxClaims ?? 8;
    this.#claimLimiter = options.claimLimiter;
    this.#pollLimiter = options.pollLimiter;
    this.#onClaim = options.onClaim;
  }

  /** Creates a challenge; the secret is returned once and never stored. */
  createChallenge(): { challengeId: string; secret: string; expiresAtEpochMs: number } {
    this.expire();
    if (this.#challenges.size >= this.#maxChallenges) {
      throw new RequestError(
        "PAIRING_BUSY",
        "too many pairing challenges; finish or cancel one first",
      );
    }
    const secret = randomBytes(32).toString("base64url");
    const now = this.#now();
    const record: ChallengeRecord = {
      challengeId: `prc_${randomBytes(8).toString("hex")}`,
      secretHash: hashSecret(secret),
      createdAtMs: now,
      expiresAtMs: now + this.#ttlMs,
    };
    this.#challenges.set(record.challengeId, record);
    return {
      challengeId: record.challengeId,
      secret,
      expiresAtEpochMs: record.expiresAtMs,
    };
  }

  hasChallenge(): boolean {
    this.expire();
    return this.#challenges.size > 0;
  }

  /** Consumes a challenge and creates a pending claim for desktop approval. */
  claim(input: PairingClaimInput): { claimId: string; expiresAtEpochMs: number } {
    if (this.#claimLimiter !== undefined && !this.#claimLimiter.tryConsume(input.remoteKey)) {
      throw new RequestError("RATE_LIMITED", "too many pairing attempts; wait and try again");
    }
    if (!SECRET_PATTERN.test(input.secret)) {
      throw new RequestError("PAIRING_INVALID", "the pairing secret is not valid");
    }
    if (input.deviceName.length < 1 || input.deviceName.length > 64) {
      throw new RequestError("BAD_REQUEST", "device name must be 1-64 characters");
    }
    if (input.deviceModel !== undefined && input.deviceModel.length > 128) {
      throw new RequestError("BAD_REQUEST", "device model is too long");
    }

    const presented = hashSecret(input.secret);
    let matched: ChallengeRecord | null = null;
    // Compare against every live challenge with constant-time equality so the
    // loop does not reveal which entry matched by timing.
    for (const record of this.#challenges.values()) {
      const equal =
        record.secretHash.length === presented.length &&
        timingSafeEqual(record.secretHash, presented);
      if (equal) matched = record;
    }
    if (matched === null) {
      throw new RequestError("PAIRING_INVALID", "the pairing challenge is invalid or used");
    }
    if (matched.expiresAtMs <= this.#now()) {
      this.#challenges.delete(matched.challengeId);
      throw new RequestError("PAIRING_EXPIRED", "the pairing challenge expired");
    }

    if (this.#claims.size >= this.#maxClaims) {
      throw new RequestError("PAIRING_BUSY", "too many pending pairing requests");
    }
    this.#challenges.delete(matched.challengeId);
    const claim: ClaimRecord = {
      claimId: `clm_${randomBytes(16).toString("hex")}`,
      challengeId: matched.challengeId,
      deviceName: input.deviceName,
      deviceModel: input.deviceModel ?? null,
      requestedAtMs: this.#now(),
      expiresAtMs: matched.expiresAtMs,
      status: "pending",
      device: null,
      token: null,
      remoteKey: input.remoteKey,
    };
    this.#claims.set(claim.claimId, claim);
    this.#logger.info("pairing claim pending", {
      claimId: claim.claimId,
      deviceName: claim.deviceName,
    });
    this.#onClaim?.();
    return { claimId: claim.claimId, expiresAtEpochMs: claim.expiresAtMs };
  }

  pendingClaims(): PairingClaimView[] {
    this.expire();
    return [...this.#claims.values()]
      .filter((claim) => claim.status === "pending")
      .sort((left, right) => left.requestedAtMs - right.requestedAtMs)
      .map((claim) => ({
        claimId: claim.claimId,
        deviceName: claim.deviceName,
        deviceModel: claim.deviceModel,
        requestedAtEpochMs: claim.requestedAtMs,
        expiresAtEpochMs: claim.expiresAtMs,
      }));
  }

  /** Desktop-side explicit approval; the phone cannot call this. */
  approve(claimId: string): PhoneDevice {
    const claim = this.#pendingClaim(claimId);
    const created = this.#devices.create({
      name: claim.deviceName,
      model: claim.deviceModel,
      permissions: ["state.read"],
    });
    claim.status = "approved";
    claim.device = created.device;
    claim.token = created.token;
    this.#logger.info("pairing approved", {
      claimId: claim.claimId,
      deviceId: created.device.deviceId,
    });
    return created.device;
  }

  /** Desktop-side explicit rejection. */
  reject(claimId: string): void {
    const claim = this.#pendingClaim(claimId);
    claim.status = "rejected";
    this.#logger.info("pairing rejected", { claimId: claim.claimId });
  }

  /**
   * Polls a claim. An approved claim returns the device and its credential
   * exactly once; the caller must deliver the token as a cookie and never log
   * it. Rejected and delivered claims are removed.
   */
  poll(claimId: string, remoteKey: string): PairingPollResult {
    if (this.#pollLimiter !== undefined && !this.#pollLimiter.tryConsume(remoteKey)) {
      throw new RequestError("RATE_LIMITED", "too many pairing status requests");
    }
    if (!CLAIM_ID.test(claimId)) {
      throw new RequestError("PAIRING_INVALID", "unknown pairing request");
    }
    const claim = this.#claims.get(claimId);
    if (claim === undefined) {
      throw new RequestError("PAIRING_INVALID", "unknown or expired pairing request");
    }
    // Origin binding: ensure the poll originates from the same remote key
    // that created the claim, preventing cross-device claim hijacking.
    if (claim.remoteKey !== remoteKey) {
      throw new RequestError("PAIRING_INVALID", "pairing status request from untrusted origin");
    }
    if (claim.expiresAtMs <= this.#now()) {
      this.expire();
      throw new RequestError("PAIRING_EXPIRED", "the pairing request expired");
    }
    if (claim.status === "pending") {
      return { status: "pending", device: null, token: null };
    }
    if (claim.status === "rejected") {
      this.#claims.delete(claimId);
      return { status: "rejected", device: null, token: null };
    }
    const result: PairingPollResult = {
      status: "approved",
      device: claim.device,
      token: claim.token,
    };
    this.#claims.delete(claimId);
    return result;
  }

  /** Cancels live challenges and rejects undelivered approvals. */
  cancelAll(): void {
    this.#challenges.clear();
    for (const claim of [...this.#claims.values()]) {
      if (claim.status === "pending") {
        claim.status = "rejected";
      } else if (claim.status === "approved" && claim.device !== null) {
        // The credential never reached the phone: do not leave it valid.
        this.#devices.revoke(claim.device.deviceId);
        this.#claims.delete(claim.claimId);
      }
    }
  }

  /** Removes expired challenges/claims; revokes undelivered credentials. */
  expire(): number {
    const now = this.#now();
    let removed = 0;
    for (const [id, challenge] of this.#challenges) {
      if (challenge.expiresAtMs <= now) {
        this.#challenges.delete(id);
        removed += 1;
      }
    }
    for (const [id, claim] of this.#claims) {
      if (claim.expiresAtMs <= now) {
        if (claim.status === "approved" && claim.device !== null) {
          this.#devices.revoke(claim.device.deviceId);
          this.#logger.warn("revoked an undelivered paired credential", {
            claimId: claim.claimId,
            deviceId: claim.device.deviceId,
          });
        }
        this.#claims.delete(id);
        removed += 1;
      }
    }
    return removed;
  }

  #pendingClaim(claimId: string): ClaimRecord {
    if (!CLAIM_ID.test(claimId)) {
      throw new RequestError("PAIRING_INVALID", "unknown pairing request");
    }
    const claim = this.#claims.get(claimId);
    if (claim === undefined || claim.status !== "pending") {
      throw new RequestError("PAIRING_INVALID", "unknown or already resolved pairing request");
    }
    if (claim.expiresAtMs <= this.#now()) {
      this.expire();
      throw new RequestError("PAIRING_EXPIRED", "the pairing request expired");
    }
    return claim;
  }
}
