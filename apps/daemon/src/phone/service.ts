import { join } from "node:path";
import { networkInterfaces, hostname as osHostname } from "node:os";
import {
  DaemonEvents,
  type DesktopActionRequest,
  type DesktopActionResult,
  type DesktopDelta,
  type DesktopStateSnapshot,
  type PairingChallenge,
  type PairingOverview,
  type PhoneDevice,
  type PhoneTlsInfo,
  type PresenterTimer,
  type DevicePermission,
} from "@hyprlink/protocol";
import type { DaemonConfig } from "../config/schema.ts";
import type { PathLayout } from "../util/paths.ts";
import type { Logger } from "../util/log.ts";
import { TokenBucketRateLimiter } from "../util/rate-limit.ts";
import { RequestError } from "../ipc/errors.ts";
import { DeviceStore } from "../auth/devices.ts";
import { PairingManager } from "../auth/pairing.ts";
import type { ActionActor } from "../hyprland/actions.ts";
import { encodeQr } from "../qr/qr.ts";
import { PhoneHttpServer } from "./http.ts";
import { PhoneWsHub } from "./ws.ts";
import { TlsManager, type TlsMaterial } from "./tls.ts";

/**
 * The phone-facing surface: pairing, authentication, HTTPS and WebSocket.
 *
 * Disabled by default. Enabling it starts a TLS listener, so it is an explicit
 * user action (`phone.setEnabled` from the dashboard or `[phone] enabled` in
 * the configuration) and never happens silently.
 */

export interface PhoneServiceOptions {
  config: () => DaemonConfig;
  paths: PathLayout;
  logger: Logger;
  snapshot: () => DesktopStateSnapshot;
  executeAction: (
    request: DesktopActionRequest,
    actor: ActionActor,
  ) => Promise<DesktopActionResult>;
  staticDir: string | null;
  onEvent: (event: string, data: Record<string, unknown>) => void;
  now?: () => number;
  hostname?: string;
  addresses?: string[];
  /** Test overrides; the daemon uses the configuration values. */
  bindAddress?: string;
  port?: number;
  extraHosts?: string[];
}

function firstLanAddress(addresses: string[]): string | null {
  for (const address of addresses) {
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(address) && !address.startsWith("127.")) return address;
  }
  return null;
}

function localAddresses(): string[] {
  const result: string[] = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      const address = entry.address.split("%")[0];
      if (address !== undefined) result.push(address);
    }
  }
  return result;
}

export class PhoneService {
  readonly #config: () => DaemonConfig;
  readonly #logger: Logger;
  readonly #snapshot: () => DesktopStateSnapshot;
  readonly #executeAction: PhoneServiceOptions["executeAction"];
  readonly #onEvent: (event: string, data: Record<string, unknown>) => void;
  readonly #now: () => number;
  readonly #hostname: string;
  readonly #addresses: string[];
  readonly #staticDir: string | null;
  readonly #bindAddressOverride: string | undefined;
  readonly #portOverride: number | undefined;
  readonly #extraHosts: string[];

  readonly #devices: DeviceStore;
  readonly #pairing: PairingManager;
  readonly #ws: PhoneWsHub;
  readonly #tlsManager: TlsManager;
  #tls: TlsMaterial | null = null;
  #http: PhoneHttpServer | null = null;
  #challenge: PairingChallenge | null = null;
  #enabled = false;
  #lastError: string | null = null;
  #broadcasting = false;
  #expiryTimer: ReturnType<typeof setInterval> | undefined;

  constructor(options: PhoneServiceOptions) {
    this.#config = options.config;
    this.#logger = options.logger;
    this.#snapshot = options.snapshot;
    this.#executeAction = options.executeAction;
    this.#onEvent = options.onEvent;
    this.#now = options.now ?? Date.now;
    this.#hostname = options.hostname ?? osHostname();
    this.#addresses = options.addresses ?? localAddresses();
    this.#staticDir = options.staticDir;
    this.#bindAddressOverride = options.bindAddress;
    this.#portOverride = options.port;
    this.#extraHosts = options.extraHosts ?? [];

    this.#devices = DeviceStore.open(join(options.paths.dataDir, "hyprlink.sqlite"), {
      now: this.#now,
    });
    this.#pairing = new PairingManager({
      devices: this.#devices,
      logger: this.#logger.child("pairing"),
      now: this.#now,
      claimLimiter: new TokenBucketRateLimiter({
        capacity: 10,
        refillPerSecond: 10 / 60,
        now: this.#now,
      }),
      pollLimiter: new TokenBucketRateLimiter({
        capacity: 60,
        refillPerSecond: 1,
        now: this.#now,
      }),
      onClaim: () => this.#broadcastOverview(),
    });
    this.#ws = new PhoneWsHub({
      logger: this.#logger.child("ws"),
      snapshot: this.#snapshot,
      now: this.#now,
    });
    this.#tlsManager = new TlsManager({
      directory: join(options.paths.stateDir, "tls"),
      logger: this.#logger.child("tls"),
      hostname: this.#hostname,
      addresses: this.#addresses,
    });
  }

  get enabled(): boolean {
    return this.#enabled && this.#http?.running === true;
  }

  get devices(): DeviceStore {
    return this.#devices;
  }

  /** Starts the API when the configuration enables it. Never binds by itself. */
  start(): void {
    if (this.#config().phone.enabled) {
      try {
        this.setEnabled(true);
      } catch (error) {
        this.#logger.error("phone API could not start", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
    if (this.#expiryTimer === undefined) {
      this.#expiryTimer = setInterval(() => {
        if (this.#prune()) this.#broadcastOverview();
      }, 30_000);
      (this.#expiryTimer as { unref?: () => void }).unref?.();
    }
  }

  stop(): void {
    if (this.#expiryTimer !== undefined) {
      clearInterval(this.#expiryTimer);
      this.#expiryTimer = undefined;
    }
    this.#pairing.cancelAll();
    this.#challenge = null;
    this.#ws.closeAll();
    this.#http?.stop();
    this.#http = null;
    this.#enabled = false;
    this.#devices.close();
  }

  /** Runtime enable/disable boundary; the caller persists the setting. */
  setEnabled(enabled: boolean): PairingOverview {
    if (enabled === this.#enabled) return this.overview();
    if (!enabled) {
      this.#pairing.cancelAll();
      this.#challenge = null;
      this.#ws.closeAll();
      this.#http?.stop();
      this.#http = null;
      this.#enabled = false;
      this.#lastError = null;
      this.#broadcastOverview();
      return this.overview();
    }

    try {
      this.#tls = this.#tlsManager.ensure();
    } catch (error) {
      this.#lastError = `TLS setup failed: ${error instanceof Error ? error.message : String(error)}`;
      throw new RequestError("TLS_UNAVAILABLE", this.#lastError);
    }
    const config = this.#config();
    const bindAddress = this.#bindAddressOverride ?? config.phone.bind_address;
    const port = this.#portOverride ?? config.phone.port;
    const publicHost =
      config.phone.public_host !== ""
        ? config.phone.public_host
        : (firstLanAddress(this.#addresses) ?? `${this.#hostname}.local`);
    const http = new PhoneHttpServer({
      tls: this.#tls,
      bindAddress,
      port,
      publicHost,
      hostname: this.#hostname,
      extraHosts: this.#extraHosts,
      devices: this.#devices,
      pairing: this.#pairing,
      ws: this.#ws,
      snapshot: this.#snapshot,
      executeAction: this.#executeAction,
      staticDir: this.#staticDir,
      logger: this.#logger.child("http"),
      now: this.#now,
    });
    try {
      http.start();
    } catch (error) {
      this.#lastError = `HTTPS listener failed: ${error instanceof Error ? error.message : String(error)}`;
      throw new RequestError("PHONE_API_UNAVAILABLE", this.#lastError);
    }
    this.#http = http;
    this.#enabled = true;
    this.#lastError = null;
    this.#broadcastOverview();
    return this.overview();
  }

  overview(): PairingOverview {
    this.#prune();
    const config = this.#config();
    return {
      enabled: this.enabled,
      challenge: this.#challenge,
      claims: this.#pairing.pendingClaims(),
      devices: this.#devices.list(),
      addresses: this.#http?.urls() ?? [],
      port: this.#http?.port ?? this.#portOverride ?? config.phone.port,
      caFingerprintSha256: this.#tls?.caFingerprintSha256 ?? null,
      serverFingerprintSha256: this.#tls?.serverFingerprintSha256 ?? null,
      caCertificatePath: this.#tls?.caCertificatePath ?? null,
      lastError: this.#lastError,
    };
  }

  tlsInfo(): PhoneTlsInfo | null {
    if (this.#tls === null) return null;
    return {
      caFingerprintSha256: this.#tls.caFingerprintSha256,
      serverFingerprintSha256: this.#tls.serverFingerprintSha256,
      caCertificatePath: this.#tls.caCertificatePath,
      serverCertificatePath: this.#tls.serverCertificatePath,
      subjectAltNames: this.#tls.subjectAltNames,
      notAfterEpochMs: this.#tls.notAfterEpochMs,
    };
  }

  /** Creates a one-time challenge and renders its URL as a QR matrix. */
  startPairing(): PairingChallenge {
    if (!this.enabled || this.#http === null || this.#tls === null) {
      throw new RequestError("PHONE_API_DISABLED", "enable the phone API first");
    }
    this.#prune();
    if (this.#challenge !== null) return this.#challenge;
    const created = this.#pairing.createChallenge();
    const baseUrl = this.#http.baseUrl;
    if (baseUrl === null) throw new RequestError("PHONE_API_UNAVAILABLE", "the API is not listening");
    const url = `${baseUrl}/pair#${created.secret}`;
    const qr = encodeQr(url);
    this.#challenge = {
      challengeId: created.challengeId,
      url,
      expiresAtEpochMs: created.expiresAtEpochMs,
      caFingerprintSha256: this.#tls.caFingerprintSha256,
      qr: { size: qr.size, rows: qr.rows },
    };
    this.#broadcastOverview();
    return this.#challenge;
  }

  cancelPairing(): void {
    this.#pairing.cancelAll();
    this.#challenge = null;
    this.#broadcastOverview();
  }

  approveClaim(claimId: string): PhoneDevice {
    const device = this.#pairing.approve(claimId);
    this.#challenge = null;
    this.#onEvent(DaemonEvents.PhoneDevicePaired, device);
    this.#broadcastOverview();
    return device;
  }

  rejectClaim(claimId: string): void {
    this.#pairing.reject(claimId);
    this.#broadcastOverview();
  }

  listDevices(): PhoneDevice[] {
    return this.#devices.list();
  }

  revokeDevice(deviceId: string): boolean {
    const revoked = this.#devices.revoke(deviceId);
    if (revoked) {
      this.#ws.closeDevice(deviceId, "device revoked");
      this.#onEvent(DaemonEvents.PhoneDeviceRevoked, { deviceId });
      this.#broadcastOverview();
    }
    return revoked;
  }

  setPermissions(deviceId: string, permissions: DevicePermission[]): PhoneDevice {
    const device = this.#devices.setPermissions(deviceId, permissions);
    if (!device.permissions.includes("state.read")) {
      this.#ws.closeDevice(deviceId, "state.read permission removed");
    }
    this.#broadcastOverview();
    return device;
  }

  broadcastDesktopSnapshot(snapshot: DesktopStateSnapshot): void {
    this.#ws.broadcastSnapshot(snapshot);
  }

  broadcastDesktopDelta(delta: DesktopDelta): void {
    this.#ws.broadcastDelta(delta);
  }

  broadcastPresenter(presenter: PresenterTimer): void {
    this.#ws.broadcastPresenter(presenter);
  }

  #prune(): boolean {
    const expiredChallenge =
      this.#challenge !== null && this.#challenge.expiresAtEpochMs <= this.#now();
    const removed = this.#pairing.expire();
    if (expiredChallenge) this.#challenge = null;
    return removed > 0 || expiredChallenge;
  }

  #broadcastOverview(): void {
    // overview() may trigger expiry bookkeeping that calls back here.
    if (this.#broadcasting) return;
    this.#broadcasting = true;
    try {
      this.#onEvent(DaemonEvents.PairingOverview, this.overview());
    } finally {
      this.#broadcasting = false;
    }
  }
}
