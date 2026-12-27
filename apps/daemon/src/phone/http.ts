import { resolve } from "node:path";
import {
  DesktopActionRequestSchema,
  DeviceIdSchema,
  PhoneApiErrorSchema,
  PhoneAuthInfoSchema,
  PhoneCapabilitiesSchema,
  PhoneDeviceListSchema,
  PhoneSelfRevokeResultSchema,
  PairClaimRequestSchema,
  PairClaimResultSchema,
  PairClaimStatusSchema,
  PairServerInfoSchema,
  SESSION_COOKIE_MAX_AGE_SECONDS,
  SESSION_COOKIE_NAME,
  DesktopActionNames,
  Phase4ActionNames,
  PHONE_API_VERSION,
  type DesktopActionRequest,
  type DesktopActionResult,
  type DesktopStateSnapshot,
  type PhoneDevice,
} from "@hyprlink/protocol";
import { RequestError } from "../ipc/errors.ts";
import type { Logger } from "../util/log.ts";
import { TokenBucketRateLimiter } from "../util/rate-limit.ts";
import type { DeviceStore } from "../auth/devices.ts";
import type { PairingManager } from "../auth/pairing.ts";
import type { ActionActor } from "../hyprland/actions.ts";
import type { WsClientData } from "./ws.ts";
import { PhoneWsHub, MAX_WS_CLIENT_MESSAGE_BYTES } from "./ws.ts";
import type { TlsMaterial } from "./tls.ts";
import { networkInterfaces } from "node:os";

/**
 * HTTPS REST + WebSocket server for paired phones.
 *
 * TLS is mandatory: there is no plaintext fallback. Every request validates
 * the `Host` header (DNS rebinding) and unsafe requests plus WebSocket
 * upgrades validate `Origin` (CSRF). The device credential is an HttpOnly
 * cookie; the daemon enforces permissions on every route.
 */

const MAX_BODY_BYTES = 64 * 1024;
const PAIRING_STATUS_BODY_LIMIT = 4 * 1024;

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    // PhoneApiErrorSchema bounds messages to 512 chars; validation errors for
    // discriminated unions can be far longer. Truncate here so error
    // rendering in #json() can never turn a 400 into a 500.
    const bounded = message.length > 512 ? `${message.slice(0, 509)}...` : message;
    super(bounded);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

function fromRequestError(error: RequestError): ApiError {
  switch (error.code) {
    case "PERMISSION_DENIED":
      return new ApiError(403, error.code, error.message);
    case "RATE_LIMITED":
      return new ApiError(429, error.code, error.message);
    case "PAIRING_INVALID":
      return new ApiError(401, error.code, error.message);
    case "PAIRING_EXPIRED":
      return new ApiError(410, error.code, error.message);
    case "PAIRING_BUSY":
      return new ApiError(409, error.code, error.message);
    case "HYPRLAND_UNAVAILABLE":
    case "ENGINE_UNAVAILABLE":
      return new ApiError(503, error.code, error.message);
    case "ACTIONS_DISABLED":
      return new ApiError(403, error.code, error.message);
    case "WINDOW_NOT_FOUND":
      return new ApiError(404, error.code, error.message);
    case "DISPATCH_FAILED":
      return new ApiError(502, error.code, "Hyprland rejected the action");
    case "BAD_REQUEST":
      return new ApiError(400, error.code, error.message);
    default:
      return new ApiError(400, error.code, error.message);
  }
}

function toApiError(error: unknown): ApiError {
  if (error instanceof ApiError) return error;
  if (error instanceof RequestError) return fromRequestError(error);
  return new ApiError(500, "INTERNAL", "internal error");
}

function hostWithPort(host: string, port: number): string {
  const trimmed = host.trim().toLowerCase();
  if (trimmed.startsWith("[")) return `${trimmed}:${port}`;
  return trimmed.includes(":") ? `[${trimmed}]:${port}` : `${trimmed}:${port}`;
}

function cookieValue(req: Request, name: string): string | null {
  const header = req.headers.get("cookie");
  if (header === null) return null;
  for (const part of header.split(";")) {
    const index = part.indexOf("=");
    if (index === -1) continue;
    if (part.slice(0, index).trim() === name) return part.slice(index + 1).trim();
  }
  return null;
}

function sessionCookie(token: string): string {
  return [
    `${SESSION_COOKIE_NAME}=${token}`,
    "Path=/",
    `Max-Age=${SESSION_COOKIE_MAX_AGE_SECONDS}`,
    "HttpOnly",
    "Secure",
    "SameSite=Strict",
  ].join("; ");
}

async function readBody(req: Request, limit: number): Promise<Uint8Array> {
  const declared = req.headers.get("content-length");
  if (declared !== null) {
    const length = Number(declared);
    if (!Number.isFinite(length) || length < 0) {
      throw new ApiError(400, "BAD_REQUEST", "invalid Content-Length");
    }
    if (length > limit) {
      throw new ApiError(413, "PAYLOAD_TOO_LARGE", `request body exceeds ${limit} bytes`);
    }
  }
  const reader = req.body?.getReader();
  if (reader === undefined || reader === null) return new Uint8Array();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new ApiError(413, "PAYLOAD_TOO_LARGE", `request body exceeds ${limit} bytes`);
    }
    chunks.push(value);
  }
  const joined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return joined;
}

async function readJson(req: Request, limit = MAX_BODY_BYTES): Promise<unknown> {
  const bytes = await readBody(req, limit);
  if (bytes.byteLength === 0) return {};
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "expected application/json");
  }
  try {
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new ApiError(400, "BAD_REQUEST", "request body is not valid JSON");
  }
}

function requireJson(req: Request): void {
  const contentType = req.headers.get("content-type") ?? "";
  if (!contentType.toLowerCase().startsWith("application/json")) {
    throw new ApiError(415, "UNSUPPORTED_MEDIA_TYPE", "expected application/json");
  }
}

export interface PhoneHttpServerOptions {
  tls: TlsMaterial;
  bindAddress: string;
  port: number;
  publicHost: string;
  hostname: string;
  /** Extra names that may appear in Host/Origin (tests, reverse proxies). */
  extraHosts?: string[];
  devices: DeviceStore;
  pairing: PairingManager;
  ws: PhoneWsHub;
  snapshot: () => DesktopStateSnapshot;
  executeAction: (
    request: DesktopActionRequest,
    actor: ActionActor,
  ) => Promise<DesktopActionResult>;
  staticDir: string | null;
  logger: Logger;
  now?: () => number;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
};

const CSP =
  "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'";

export class PhoneHttpServer {
  readonly #options: PhoneHttpServerOptions;
  readonly #now: () => number;
  readonly #apiLimiter: TokenBucketRateLimiter;
  #server: Bun.Server<WsClientData> | undefined;

  constructor(options: PhoneHttpServerOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#apiLimiter = new TokenBucketRateLimiter({
      capacity: 240,
      refillPerSecond: 4,
      now: this.#now,
    });
  }

  get port(): number | null {
    return this.#server?.port ?? null;
  }

  get running(): boolean {
    return this.#server !== undefined;
  }

  /** Base URL advertised in the pairing QR. */
  get baseUrl(): string | null {
    const port = this.port;
    if (port === null) return null;
    return `https://${hostWithPort(this.#options.publicHost, port)}`;
  }

  /** Every URL the server is reachable at, for the desktop UI. */
  urls(): string[] {
    const port = this.port;
    if (port === null) return [];
    return [...this.#allowedHosts()]
      .filter((host) => !host.startsWith("localhost"))
      .map((host) => `https://${host}`)
      .slice(0, 16);
  }

  start(): void {
    if (this.#server !== undefined) return;
    const logger = this.#options.logger;
    this.#server = Bun.serve<WsClientData>({
      hostname: this.#options.bindAddress,
      port: this.#options.port,
      tls: {
        cert: this.#options.tls.certPem,
        key: this.#options.tls.keyPem,
      },
      development: false,
      idleTimeout: 30,
      fetch: (req, server) => this.#handle(req, server),
      websocket: {
        open: (ws) => {
          if (!this.#options.ws.register(ws)) {
            ws.close(1013, "too many connections");
            return;
          }
          this.#options.ws.sendSnapshot(ws);
        },
        message: (ws, message) => {
          this.#options.ws.handleMessage(ws, message);
        },
        close: (ws) => {
          this.#options.ws.unregister(ws);
        },
        maxPayloadLength: MAX_WS_CLIENT_MESSAGE_BYTES,
        idleTimeout: 120,
        backpressureLimit: 2 * 1024 * 1024,
        closeOnBackpressureLimit: true,
      },
    });
    logger.info("phone HTTPS API listening", {
      bind: this.#options.bindAddress,
      port: this.#server.port,
      baseUrl: this.baseUrl,
    });
  }

  stop(): void {
    const server = this.#server;
    this.#server = undefined;
    if (server !== undefined) server.stop(true);
  }

  // ----- transport helpers -----

  #allowedHosts(): Set<string> {
    const port = this.port ?? this.#options.port;
    const names = new Set<string>([
      this.#options.publicHost,
      this.#options.hostname,
      `${this.#options.hostname}.local`,
      "localhost",
      "127.0.0.1",
      "::1",
      this.#options.bindAddress,
      ...(this.#options.extraHosts ?? []),
    ]);
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) names.add(entry.address.split("%")[0] ?? "");
    }
    return new Set(
      [...names]
        .map((name) => name.trim().toLowerCase())
        .filter((name) => name.length > 0 && name !== "0.0.0.0" && name !== "::")
        .map((name) => hostWithPort(name, port)),
    );
  }

  #assertHost(req: Request): void {
    const host = req.headers.get("host");
    if (host === null || !this.#allowedHosts().has(host.toLowerCase())) {
      throw new ApiError(421, "BAD_HOST", "unexpected Host header");
    }
  }

  #assertOrigin(req: Request, required: boolean): void {
    const origin = req.headers.get("origin");
    if (origin === null) {
      if (required) throw new ApiError(403, "BAD_ORIGIN", "missing Origin header");
      return;
    }
    let parsed: URL;
    try {
      parsed = new URL(origin);
    } catch {
      throw new ApiError(403, "BAD_ORIGIN", "invalid Origin header");
    }
    if (parsed.protocol !== "https:" || !this.#allowedHosts().has(parsed.host.toLowerCase())) {
      throw new ApiError(403, "BAD_ORIGIN", "cross-origin request rejected");
    }
  }

  #remoteKey(req: Request, server: Bun.Server<WsClientData>): string {
    return server.requestIP(req)?.address ?? "unknown";
  }

  async #handle(req: Request, server: Bun.Server<WsClientData>): Promise<Response | undefined> {
    let pathname = "/";
    try {
      const url = new URL(req.url);
      pathname = url.pathname;
      this.#assertHost(req);
      if (pathname.startsWith("/api/")) {
        return await this.#handleApi(req, url, server);
      }
      return await this.#serveStatic(pathname);
    } catch (error) {
      const apiError = toApiError(error);
      if (apiError.status >= 500) {
        this.#options.logger.error("phone API request failed", {
          path: pathname,
          error: apiError.message,
        });
      }
      return this.#json(
        { error: { code: apiError.code, message: apiError.message } },
        apiError.status,
      );
    }
  }

  async #handleApi(
    req: Request,
    url: URL,
    server: Bun.Server<WsClientData>,
  ): Promise<Response | undefined> {
    const path = url.pathname;
    const method = req.method.toUpperCase();
    const remote = this.#remoteKey(req, server);
    if (!this.#apiLimiter.tryConsume(remote)) {
      throw new ApiError(429, "RATE_LIMITED", "too many requests");
    }
    const unsafe = method === "POST" || method === "PUT" || method === "PATCH" || method === "DELETE";
    this.#assertOrigin(req, unsafe || path === "/api/v1/ws");

    // --- unauthenticated pairing bootstrap ---
    if (path === "/api/v1/pair/info" && method === "GET") {
      const info = PairServerInfoSchema.parse({
        apiVersion: PHONE_API_VERSION,
        serverName: "HyprLink",
        caFingerprintSha256: this.#options.tls.caFingerprintSha256,
      });
      return this.#json(info, 200);
    }
    if (path === "/api/v1/pair/claim" && method === "POST") {
      requireJson(req);
      const body = PairClaimRequestSchema.parse(await readJson(req));
      const result = this.#options.pairing.claim({
        secret: body.secret,
        deviceName: body.deviceName,
        ...(body.deviceModel === undefined ? {} : { deviceModel: body.deviceModel }),
        remoteKey: remote,
      });
      return this.#json(PairClaimResultSchema.parse(result), 200);
    }
    if (path === "/api/v1/pair/status" && method === "POST") {
      requireJson(req);
      const body = await readJson(req, PAIRING_STATUS_BODY_LIMIT);
      const claimId =
        typeof body === "object" && body !== null && "claimId" in body
          ? (body as { claimId?: unknown }).claimId
          : undefined;
      if (typeof claimId !== "string") {
        throw new ApiError(400, "BAD_REQUEST", "claimId is required");
      }
      const polled = this.#options.pairing.poll(claimId, remote);
      const status = PairClaimStatusSchema.parse({
        status: polled.status,
        device: polled.device,
      });
      const headers = new Headers();
      if (polled.status === "approved" && polled.token !== null) {
        headers.set("set-cookie", sessionCookie(polled.token));
      }
      return this.#json(status, 200, headers);
    }

    // --- authenticated API ---
    const device = this.#authenticate(req);
    if (device === null) {
      throw new ApiError(401, "UNAUTHENTICATED", "pair this device first");
    }

    if (path === "/api/v1/auth" && method === "GET") {
      return this.#json(
        PhoneAuthInfoSchema.parse({ device, serverTimeEpochMs: this.#now() }),
        200,
      );
    }
    if (path === "/api/v1/capabilities" && method === "GET") {
      // Advertise only actions this device may actually invoke; the daemon
      // re-checks permissions server-side on every operation regardless.
      const perms = new Set<string>(device.permissions);
      const desktopActions: string[] = [];
      if (perms.has("desktop.actions")) {
        desktopActions.push(...DesktopActionNames);
        desktopActions.push(
          ...Phase4ActionNames.filter(
            (a) =>
              a.startsWith("audio.") ||
              a.startsWith("display.") ||
              a.startsWith("presenter."),
          ),
        );
      }
      if (perms.has("power")) desktopActions.push("power.action");
      if (perms.has("input")) {
        desktopActions.push(
          ...Phase4ActionNames.filter((a) => a.startsWith("input.") && a !== "input.setEnabled" && a !== "input.emergencyDisable"),
        );
      }
      return this.#json(
        PhoneCapabilitiesSchema.parse({
          apiVersion: PHONE_API_VERSION,
          desktopState: true,
          websocket: true,
          desktopActions,
          permissions: device.permissions,
        }),
        200,
      );
    }
    if (path === "/api/v1/state" && method === "GET") {
      this.#requirePermission(device, "state.read");
      return this.#json(this.#options.snapshot(), 200);
    }
    if (path === "/api/v1/actions" && method === "POST") {
      requireJson(req);
      const parsed = DesktopActionRequestSchema.safeParse(await readJson(req));
      if (!parsed.success) {
        throw new ApiError(
          400,
          "BAD_REQUEST",
          parsed.error.issues.map((issue) => issue.message).join("; "),
        );
      }
      const result = await this.#options.executeAction(parsed.data, {
        kind: "phone",
        deviceId: device.deviceId,
        permissions: device.permissions,
      });
      return this.#json(result, 200);
    }
    if (path === "/api/v1/devices" && method === "GET") {
      // A phone sees its own device only: no enumeration of other pairings.
      return this.#json(PhoneDeviceListSchema.parse({ devices: [device] }), 200);
    }
    if (path.startsWith("/api/v1/devices/") && method === "DELETE") {
      const deviceId = DeviceIdSchema.safeParse(path.slice("/api/v1/devices/".length));
      if (!deviceId.success) {
        throw new ApiError(400, "BAD_REQUEST", "invalid device id");
      }
      if (deviceId.data !== device.deviceId) {
        throw new ApiError(403, "FORBIDDEN", "a phone may only revoke itself");
      }
      const revoked = this.#options.devices.revoke(device.deviceId);
      this.#options.ws.closeDevice(device.deviceId, "device revoked by the phone");
      return this.#json(PhoneSelfRevokeResultSchema.parse({ revoked }), 200);
    }
    if (path === "/api/v1/ws/ticket" && method === "POST") {
      this.#requirePermission(device, "state.read");
      if (!this.#options.ws.canRegister(device.deviceId)) {
        throw new ApiError(409, "TOO_MANY_CONNECTIONS", "too many active WebSocket sessions");
      }
      return this.#json(this.#options.ws.issueTicket(device.deviceId), 200);
    }
    if (path === "/api/v1/ws" && method === "GET") {
      this.#requirePermission(device, "state.read");
      return this.#upgrade(req, server, device, url);
    }

    throw new ApiError(404, "NOT_FOUND", "unknown route");
  }

  #upgrade(
    req: Request,
    server: Bun.Server<WsClientData>,
    device: PhoneDevice,
    url: URL,
  ): Response | undefined {
    const ticket = url.searchParams.get("ticket");
    if (ticket === null || !this.#options.ws.redeemTicket(ticket, device.deviceId)) {
      throw new ApiError(401, "UNAUTHENTICATED", "invalid or expired WebSocket ticket");
    }
    if (!this.#options.ws.canRegister(device.deviceId)) {
      throw new ApiError(409, "TOO_MANY_CONNECTIONS", "too many active WebSocket sessions");
    }
    const data: WsClientData = {
      deviceId: device.deviceId,
      snapshotSent: false,
      pendingDeltas: [],
      invalidMessages: 0,
      connectedAtMs: this.#now(),
    };
    if (server.upgrade(req, { data })) return undefined;
    throw new ApiError(400, "UPGRADE_FAILED", "WebSocket upgrade failed");
  }

  #authenticate(req: Request): PhoneDevice | null {
    const token = cookieValue(req, SESSION_COOKIE_NAME);
    if (token === null) return null;
    return this.#options.devices.authenticate(token);
  }

  #requirePermission(device: PhoneDevice, permission: "state.read" | "desktop.actions"): void {
    if (!device.permissions.includes(permission)) {
      throw new ApiError(403, "PERMISSION_DENIED", `this device lacks ${permission}`);
    }
  }

  // ----- static PWA -----

  async #serveStatic(pathname: string): Promise<Response> {
    const staticDir = this.#options.staticDir;
    if (staticDir === null) {
      return this.#text(
        "HyprLink PWA is not built. Run the phone build (see apps/phone/README.md).",
        503,
      );
    }
    let decoded: string;
    try {
      decoded = decodeURIComponent(pathname);
    } catch {
      throw new ApiError(400, "BAD_REQUEST", "invalid path");
    }
    const segments = decoded.split("/").filter((segment) => segment.length > 0);
    if (segments.some((segment) => segment === "." || segment === ".." || segment.includes("\0"))) {
      throw new ApiError(404, "NOT_FOUND", "not found");
    }
    let relative = segments.join("/");
    if (relative === "" || !relative.includes(".")) relative = "index.html";
    const full = resolve(staticDir, relative);
    const root = resolve(staticDir);
    if (full !== root && !full.startsWith(`${root}/`)) {
      throw new ApiError(404, "NOT_FOUND", "not found");
    }
    const file = Bun.file(full);
    if (!(await file.exists())) {
      throw new ApiError(404, "NOT_FOUND", "not found");
    }
    const extension = full.slice(full.lastIndexOf("."));
    const headers = this.#securityHeaders();
    headers.set("content-type", CONTENT_TYPES[extension] ?? file.type ?? "application/octet-stream");
    headers.set("cache-control", "no-cache");
    if (extension === ".html") headers.set("content-security-policy", CSP);
    return new Response(file, { headers });
  }

  // ----- responses -----

  #securityHeaders(): Headers {
    const headers = new Headers();
    headers.set("x-content-type-options", "nosniff");
    headers.set("referrer-policy", "no-referrer");
    headers.set("x-frame-options", "DENY");
    headers.set("cross-origin-resource-policy", "same-origin");
    headers.set("cross-origin-opener-policy", "same-origin");
    headers.set("permissions-policy", "camera=(), microphone=(), geolocation=()");
    // HSTS: tell browsers to only connect via HTTPS for the next year.
    // The daemon serves HTTPS only; HSTS prevents downgrade attacks if a
    // client ever accesses via HTTP.
    headers.set("strict-transport-security", "max-age=31536000; includeSubDomains; preload");
    return headers;
  }

  #json(value: unknown, status: number, extra?: Headers): Response {
    const headers = this.#securityHeaders();
    headers.set("content-type", "application/json; charset=utf-8");
    headers.set("cache-control", "no-store");
    if (extra !== undefined) for (const [key, value] of extra) headers.set(key, value);
    // Validate our own error envelope shape without ever echoing internals.
    const body =
      typeof value === "object" && value !== null && "error" in value
        ? PhoneApiErrorSchema.parse(value)
        : value;
    return new Response(JSON.stringify(body), { status, headers });
  }

  #text(message: string, status: number): Response {
    const headers = this.#securityHeaders();
    headers.set("content-type", "text/plain; charset=utf-8");
    headers.set("cache-control", "no-store");
    return new Response(message, { status, headers });
  }
}

export { CONTENT_TYPES, CSP };
