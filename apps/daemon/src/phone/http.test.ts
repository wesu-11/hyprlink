import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DesktopStateSnapshotSchema,
  SESSION_COOKIE_NAME,
  type DesktopStateSnapshot,
  type PhoneWsServerMessage,
} from "@hyprlink/protocol";
import { DeviceStore } from "../auth/devices.ts";
import { PairingManager } from "../auth/pairing.ts";
import { HyprlandActionService, type ActionIpc } from "../hyprland/actions.ts";
import { Logger } from "../util/log.ts";
import { TokenBucketRateLimiter } from "../util/rate-limit.ts";
import { PhoneHttpServer } from "./http.ts";
import { PhoneWsHub } from "./ws.ts";
import { TlsManager } from "./tls.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-http-"));
  tempDirs.push(dir);
  return dir;
}

function snapshot(revision = 5): DesktopStateSnapshot {
  return DesktopStateSnapshotSchema.parse({
    revision,
    health: {
      state: "connected",
      socketDir: "/run/user/1000/hypr/sig",
      compositorVersion: "0.57.2",
      lastError: null,
      lastConnectedAt: 1000,
      reconnectAttempt: 0,
    },
    activeWorkspaceId: 1,
    activeWorkspaceName: "1",
    focusedWindowAddress: null,
    workspaces: [],
    windows: [],
    monitors: [],
    updatedAtEpochMs: 1000,
  });
}

interface SetupOptions {
  staticDir?: string | null;
  claimLimiter?: TokenBucketRateLimiter;
  now?: () => number;
}

async function setup(options: SetupOptions = {}) {
  const dir = tempDir();
  const now = options.now ?? (() => Date.now());
  const logger = new Logger({ level: "error", sink: () => {} });
  const tls = new TlsManager({
    directory: join(dir, "tls"),
    hostname: "testhost",
    addresses: ["127.0.0.1"],
  }).ensure();
  const devices = DeviceStore.open(join(dir, "hyprlink.sqlite"), { now });
  const pairing = new PairingManager({
    devices,
    logger,
    now,
    ...(options.claimLimiter === undefined ? {} : { claimLimiter: options.claimLimiter }),
  });
  const hub = new PhoneWsHub({ logger, snapshot: () => snapshot(), now });
  const dispatches: string[] = [];
  const ipc: ActionIpc = {
    health: {
      state: "connected",
      socketDir: "/run/user/1000/hypr/sig",
      compositorVersion: "0.57.2",
      lastError: null,
      lastConnectedAt: 1000,
      reconnectAttempt: 0,
    },
    request: async (command: string) => {
      dispatches.push(command);
      return "ok";
    },
  };
  const actions = new HyprlandActionService({
    ipc,
    logger,
    mode: "lua",
    enabled: () => true,
  });
  const http = new PhoneHttpServer({
    tls,
    bindAddress: "127.0.0.1",
    port: 0,
    publicHost: "127.0.0.1",
    hostname: "testhost",
    devices,
    pairing,
    ws: hub,
    snapshot: () => snapshot(),
    executeAction: (request, actor) =>
      actions.execute(request, { actor, windowExists: () => true }),
    staticDir: options.staticDir ?? null,
    logger,
    now,
  });
  http.start();
  const port = http.port!;
  const origin = `https://127.0.0.1:${port}`;
  const ca = tls.caCertPem;

  interface ApiOptions {
    method?: string;
    body?: unknown;
    cookie?: string;
    origin?: string | null;
    headers?: Record<string, string>;
    rawBody?: string;
  }

  async function api(path: string, options: ApiOptions = {}): Promise<Response> {
    const headers: Record<string, string> = { ...(options.headers ?? {}) };
    if (options.body !== undefined || options.rawBody !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (options.cookie !== undefined) headers["cookie"] = `${SESSION_COOKIE_NAME}=${options.cookie}`;
    const originValue = options.origin === undefined ? origin : options.origin;
    if (originValue !== null && (options.method ?? "GET") !== "GET") {
      headers["origin"] = originValue;
    }
    const body =
      options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
    const init: RequestInit & { tls: { ca: string } } = {
      method: options.method ?? "GET",
      headers,
      tls: { ca },
    };
    if (body !== undefined) init.body = body;
    return await fetch(`${origin}${path}`, init);
  }

  function cookieOf(response: Response): string {
    const header = response.headers.get("set-cookie");
    if (header === null) throw new Error("response has no Set-Cookie");
    const match = new RegExp(`^${SESSION_COOKIE_NAME}=([^;]+)`).exec(header);
    if (match === null) throw new Error("unexpected Set-Cookie");
    return match[1]!;
  }

  async function pairPhone(name = "Pixel 9"): Promise<{ cookie: string; deviceId: string }> {
    const challenge = pairing.createChallenge();
    const claimResponse = await api("/api/v1/pair/claim", {
      method: "POST",
      body: { secret: challenge.secret, deviceName: name, deviceModel: "Pixel" },
    });
    expect(claimResponse.status).toBe(200);
    const claim = (await claimResponse.json()) as { claimId: string };
    pairing.approve(claim.claimId);
    const statusResponse = await api("/api/v1/pair/status", {
      method: "POST",
      body: { claimId: claim.claimId },
    });
    expect(statusResponse.status).toBe(200);
    const cookie = cookieOf(statusResponse);
    const me = await api("/api/v1/auth", { cookie });
    const auth = (await me.json()) as { device: { deviceId: string } };
    return { cookie, deviceId: auth.device.deviceId };
  }

  return {
    dir,
    http,
    tls,
    devices,
    pairing,
    hub,
    dispatches,
    origin,
    port,
    ca,
    api,
    cookieOf,
    pairPhone,
    now,
    close: () => {
      hub.closeAll();
      http.stop();
      devices.close();
    },
  };
}

interface WsConnection {
  ws: WebSocket;
  messages: string[];
  closed: Promise<{ code: number; reason: string }>;
}

async function openWs(
  url: string,
  options: { ca: string; cookie: string; origin: string },
): Promise<WsConnection> {
  return await new Promise<WsConnection>((resolve, reject) => {
    const BunWebSocket = WebSocket as unknown as new (
      url: string,
      options: Record<string, unknown>,
    ) => WebSocket;
    const ws = new BunWebSocket(url, {
      tls: { ca: options.ca },
      headers: { cookie: `${SESSION_COOKIE_NAME}=${options.cookie}`, origin: options.origin },
    });
    const messages: string[] = [];
    let resolveClosed!: (value: { code: number; reason: string }) => void;
    const closed = new Promise<{ code: number; reason: string }>((done) => {
      resolveClosed = done;
    });
    ws.addEventListener("message", (event) => messages.push(String(event.data)));
    ws.addEventListener("close", (event) => resolveClosed({ code: event.code, reason: event.reason }));
    ws.addEventListener("open", () => resolve({ ws, messages, closed }));
    ws.addEventListener("error", () => reject(new Error("WebSocket connection failed")));
  });
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 3000): Promise<T> {
  const start = Date.now();
  for (;;) {
    const value = fn();
    if (value !== undefined) return value;
    if (Date.now() - start > timeoutMs) throw new Error("timed out");
    await Bun.sleep(10);
  }
}

function parsed(messages: string[]): PhoneWsServerMessage[] {
  return messages.map((entry) => JSON.parse(entry) as PhoneWsServerMessage);
}

describe("Phone HTTPS API", () => {
  test("serves only minimal unauthenticated pairing info", async () => {
    const ctx = await setup();
    try {
      const info = await ctx.api("/api/v1/pair/info");
      expect(info.status).toBe(200);
      const body = (await info.json()) as Record<string, unknown>;
      expect(body).toEqual({
        apiVersion: 1,
        serverName: "HyprLink",
        caFingerprintSha256: ctx.tls.caFingerprintSha256,
      });
      expect(JSON.stringify(body)).not.toContain("device");
      expect(info.headers.get("x-content-type-options")).toBe("nosniff");
      expect(info.headers.get("cache-control")).toBe("no-store");

      const unauth = await ctx.api("/api/v1/state");
      expect(unauth.status).toBe(401);
      const unknown = await ctx.api("/api/v1/nope");
      expect(unknown.status).toBe(401); // no route information to unauthenticated clients
    } finally {
      ctx.close();
    }
  });

  test("validates Host and Origin headers", async () => {
    const ctx = await setup();
    try {
      const badOrigin = await ctx.api("/api/v1/pair/claim", {
        method: "POST",
        origin: "https://evil.example",
        body: { secret: "A".repeat(43), deviceName: "Phone" },
      });
      expect(badOrigin.status).toBe(403);
      expect(((await badOrigin.json()) as { error: { code: string } }).error.code).toBe(
        "BAD_ORIGIN",
      );

      const noOrigin = await ctx.api("/api/v1/pair/claim", {
        method: "POST",
        origin: null,
        body: { secret: "A".repeat(43), deviceName: "Phone" },
      });
      expect(noOrigin.status).toBe(403);

      const badHost = await ctx.api("/api/v1/pair/info", {
        headers: { host: "evil.example" },
      });
      expect(badHost.status).toBe(421);
    } finally {
      ctx.close();
    }
  });

  test("completes pairing, sets an HttpOnly cookie and authenticates", async () => {
    const ctx = await setup();
    try {
      const challenge = ctx.pairing.createChallenge();
      const claim = await ctx.api("/api/v1/pair/claim", {
        method: "POST",
        body: { secret: challenge.secret, deviceName: "Pixel 9", deviceModel: "Pixel" },
      });
      expect(claim.status).toBe(200);
      const { claimId } = (await claim.json()) as { claimId: string };

      const pending = await ctx.api("/api/v1/pair/status", {
        method: "POST",
        body: { claimId },
      });
      expect(await pending.json()).toEqual({ status: "pending", device: null });
      expect(pending.headers.get("set-cookie")).toBeNull();

      ctx.pairing.approve(claimId);
      const approved = await ctx.api("/api/v1/pair/status", {
        method: "POST",
        body: { claimId },
      });
      expect(approved.status).toBe(200);
      const body = (await approved.json()) as { status: string; device: { name: string } };
      expect(body.status).toBe("approved");
      expect(body.device.name).toBe("Pixel 9");
      expect(JSON.stringify(body)).not.toContain("hl1_");
      const setCookie = approved.headers.get("set-cookie")!;
      expect(setCookie).toContain("HttpOnly");
      expect(setCookie).toContain("Secure");
      expect(setCookie).toContain("SameSite=Strict");
      expect(setCookie).toContain("Path=/");
      const cookie = ctx.cookieOf(approved);

      const state = await ctx.api("/api/v1/state", { cookie });
      expect(state.status).toBe(200);
      expect(await state.json()).toMatchObject({ revision: 5 });
      const auth = await ctx.api("/api/v1/auth", { cookie });
      expect(((await auth.json()) as { device: { permissions: string[] } }).device.permissions).toEqual(
        ["state.read"],
      );
    } finally {
      ctx.close();
    }
  });

  test("rejects bad claims, expired claims and replayed secrets", async () => {
    let now = 1000;
    const ctx = await setup({ now: () => now });
    try {
      const challenge = ctx.pairing.createChallenge();
      const wrong = await ctx.api("/api/v1/pair/claim", {
        method: "POST",
        body: { secret: "A".repeat(43), deviceName: "Phone" },
      });
      expect(wrong.status).toBe(401);

      const claim = await ctx.api("/api/v1/pair/claim", {
        method: "POST",
        body: { secret: challenge.secret, deviceName: "Phone" },
      });
      expect(claim.status).toBe(200);
      const reuse = await ctx.api("/api/v1/pair/claim", {
        method: "POST",
        body: { secret: challenge.secret, deviceName: "Phone" },
      });
      expect(reuse.status).toBe(401);

      const { claimId } = (await claim.json()) as { claimId: string };
      now += 2 * 60 * 1000 + 1;
      const expired = await ctx.api("/api/v1/pair/status", {
        method: "POST",
        body: { claimId },
      });
      expect(expired.status).toBe(410);
      expect(((await expired.json()) as { error: { code: string } }).error.code).toBe(
        "PAIRING_EXPIRED",
      );
    } finally {
      ctx.close();
    }
  });

  test("limits body size, content type and malformed JSON", async () => {
    const ctx = await setup();
    try {
      const tooLarge = await ctx.api("/api/v1/pair/claim", {
        method: "POST",
        rawBody: JSON.stringify({ secret: "A".repeat(43), deviceName: "P", pad: "x".repeat(70_000) }),
      });
      expect(tooLarge.status).toBe(413);

      const badJson = await ctx.api("/api/v1/pair/claim", {
        method: "POST",
        rawBody: "{not json",
      });
      expect(badJson.status).toBe(400);

      const badType = await fetch(`${ctx.origin}/api/v1/pair/claim`, {
        method: "POST",
        headers: { origin: ctx.origin, "content-type": "text/plain" },
        body: "hello",
        tls: { ca: ctx.ca },
      });
      expect(badType.status).toBe(415);
    } finally {
      ctx.close();
    }
  });

  test("rate-limits pairing claims", async () => {
    let now = 0;
    const limiter = new TokenBucketRateLimiter({
      capacity: 1,
      refillPerSecond: 1,
      now: () => now,
    });
    const ctx = await setup({ claimLimiter: limiter, now: () => now });
    try {
      const first = ctx.pairing.createChallenge();
      const second = ctx.pairing.createChallenge();
      expect(
        (
          await ctx.api("/api/v1/pair/claim", {
            method: "POST",
            body: { secret: first.secret, deviceName: "Phone" },
          })
        ).status,
      ).toBe(200);
      const limited = await ctx.api("/api/v1/pair/claim", {
        method: "POST",
        body: { secret: second.secret, deviceName: "Phone" },
      });
      expect(limited.status).toBe(429);
      now = 1000;
      expect(
        (
          await ctx.api("/api/v1/pair/claim", {
            method: "POST",
            body: { secret: second.secret, deviceName: "Phone" },
          })
        ).status,
      ).toBe(200);
    } finally {
      ctx.close();
    }
  });

  test("enforces action permissions and validates action payloads", async () => {
    const ctx = await setup();
    try {
      const { cookie } = await ctx.pairPhone();
      const denied = await ctx.api("/api/v1/actions", {
        method: "POST",
        cookie,
        body: { action: "workspace.focus", args: { workspaceId: 2 } },
      });
      expect(denied.status).toBe(403);
      expect(((await denied.json()) as { error: { code: string } }).error.code).toBe(
        "PERMISSION_DENIED",
      );
      expect(ctx.dispatches).toEqual([]);

      const me = await ctx.api("/api/v1/auth", { cookie });
      const deviceId = ((await me.json()) as { device: { deviceId: string } }).device.deviceId;
      ctx.devices.setPermissions(deviceId, ["state.read", "desktop.actions"]);

      const allowed = await ctx.api("/api/v1/actions", {
        method: "POST",
        cookie,
        body: { action: "workspace.focus", args: { workspaceId: 2 } },
      });
      expect(allowed.status).toBe(200);
      expect(await allowed.json()).toEqual({ action: "workspace.focus", dispatched: true });
      expect(ctx.dispatches).toEqual(["dispatch hl.dsp.focus({ workspace = 2 })"]);

      const unknown = await ctx.api("/api/v1/actions", {
        method: "POST",
        cookie,
        body: { action: "system.exec", args: { command: "id" } },
      });
      expect(unknown.status).toBe(400);
      const injection = await ctx.api("/api/v1/actions", {
        method: "POST",
        cookie,
        body: { action: "window.close", args: { address: '0x1" }) hl.dsp.exit() --' } },
      });
      expect(injection.status).toBe(400);
    } finally {
      ctx.close();
    }
  });

  test("a device without state.read cannot read state or open a WebSocket", async () => {
    const ctx = await setup();
    try {
      const { cookie, deviceId } = await ctx.pairPhone();
      ctx.devices.setPermissions(deviceId, ["desktop.actions"]);
      expect((await ctx.api("/api/v1/state", { cookie })).status).toBe(403);
      expect((await ctx.api("/api/v1/ws/ticket", { method: "POST", cookie })).status).toBe(403);
    } finally {
      ctx.close();
    }
  });

  test("a phone can only see and revoke itself", async () => {
    const ctx = await setup();
    try {
      const first = await ctx.pairPhone("First");
      const second = await ctx.pairPhone("Second");
      const list = await ctx.api("/api/v1/devices", { cookie: second.cookie });
      const devices = ((await list.json()) as { devices: { deviceId: string }[] }).devices;
      expect(devices.map((device) => device.deviceId)).toEqual([second.deviceId]);

      const forbidden = await ctx.api(`/api/v1/devices/${first.deviceId}`, {
        method: "DELETE",
        cookie: second.cookie,
      });
      expect(forbidden.status).toBe(403);
      expect(ctx.devices.get(first.deviceId)).not.toBeNull();

      const self = await ctx.api(`/api/v1/devices/${second.deviceId}`, {
        method: "DELETE",
        cookie: second.cookie,
      });
      expect(self.status).toBe(200);
      expect(ctx.devices.get(second.deviceId)).toBeNull();
      const after = await ctx.api("/api/v1/state", { cookie: second.cookie });
      expect(after.status).toBe(401);
    } finally {
      ctx.close();
    }
  });

  test("serves the PWA shell with a CSP and refuses traversal", async () => {
    const staticDir = join(tempDir(), "dist");
    mkdirSync(staticDir, { recursive: true });
    writeFileSync(join(staticDir, "index.html"), "<!doctype html><title>HyprLink</title>");
    writeFileSync(join(staticDir, "app.js"), "console.log('app')");
    const ctx = await setup({ staticDir });
    try {
      const root = await ctx.api("/");
      expect(root.status).toBe(200);
      expect(root.headers.get("content-type")).toContain("text/html");
      expect(root.headers.get("content-security-policy")).toContain("default-src 'self'");
      expect(await root.text()).toContain("HyprLink");

      const spa = await ctx.api("/pair");
      expect(spa.status).toBe(200);
      expect(await spa.text()).toContain("HyprLink");

      const js = await ctx.api("/app.js");
      expect(js.status).toBe(200);
      expect(js.headers.get("content-type")).toContain("text/javascript");

      const traversal = await fetch(`${ctx.origin}/%2e%2e%2f%2e%2e%2fetc%2fpasswd`, {
        tls: { ca: ctx.ca },
      });
      expect(traversal.status).toBe(404);
    } finally {
      ctx.close();
    }
  }, 20_000);
});

describe("Phone WebSocket", () => {
  test("authenticates with a ticket, streams state and survives revocation", async () => {
    const ctx = await setup();
    try {
      const { cookie, deviceId } = await ctx.pairPhone();

      const ticketResponse = await ctx.api("/api/v1/ws/ticket", { method: "POST", cookie });
      expect(ticketResponse.status).toBe(200);
      const ticket = (await ticketResponse.json()) as { ticket: string; path: string };
      expect(ticket.ticket).toMatch(/^wst_[0-9a-f]{32}$/);
      expect(ticket.path).toBe("/api/v1/ws");

      const connection = await openWs(
        `wss://127.0.0.1:${ctx.port}/api/v1/ws?ticket=${ticket.ticket}`,
        { ca: ctx.ca, cookie, origin: ctx.origin },
      );
      await waitFor(() => (connection.messages.length >= 1 ? true : undefined));
      expect(parsed(connection.messages)[0]?.type).toBe("state.snapshot");

      const delta = {
        revision: 6,
        type: "activeWorkspace" as const,
        workspaceId: 2,
        workspaceName: "2",
      };
      ctx.hub.broadcastDelta(delta);
      await waitFor(() =>
        parsed(connection.messages).some((message) => message.type === "state.delta")
          ? true
          : undefined,
      );
      expect(parsed(connection.messages).at(-1)).toEqual({ type: "state.delta", delta });

      connection.ws.send(JSON.stringify({ type: "ping" }));
      await waitFor(() =>
        parsed(connection.messages).some((message) => message.type === "pong")
          ? true
          : undefined,
      );

      // A second connection for the same device is independent.
      const secondTicket = await ctx.api("/api/v1/ws/ticket", { method: "POST", cookie });
      const second = await openWs(
        `wss://127.0.0.1:${ctx.port}/api/v1/ws?ticket=${
          ((await secondTicket.json()) as { ticket: string }).ticket
        }`,
        { ca: ctx.ca, cookie, origin: ctx.origin },
      );
      await waitFor(() => (second.messages.length >= 1 ? true : undefined));

      ctx.devices.revoke(deviceId);
      ctx.hub.closeDevice(deviceId, "device revoked");
      const closed = await connection.closed;
      expect(closed.code).toBe(4001);
      expect(parsed(connection.messages).at(-1)?.type).toBe("session.revoked");
      expect((await second.closed).code).toBe(4001);
    } finally {
      ctx.close();
    }
  }, 20_000);

  test("rejects missing cookies, invalid tickets and unauthenticated requests", async () => {
    const ctx = await setup();
    try {
      const { cookie } = await ctx.pairPhone();
      const noCookie = await ctx.api(`/api/v1/ws?ticket=wst_${"0".repeat(32)}`, {
        headers: { origin: ctx.origin },
      });
      expect(noCookie.status).toBe(401);

      const badTicket = await ctx.api("/api/v1/ws?ticket=wst_" + "0".repeat(32), {
        cookie,
        headers: { origin: ctx.origin },
      });
      expect(badTicket.status).toBe(401);

      // A ticket is single use: the upgrade consumes it.
      const ticketResponse = await ctx.api("/api/v1/ws/ticket", { method: "POST", cookie });
      const { ticket } = (await ticketResponse.json()) as { ticket: string };
      const first = await openWs(
        `wss://127.0.0.1:${ctx.port}/api/v1/ws?ticket=${ticket}`,
        { ca: ctx.ca, cookie, origin: ctx.origin },
      );
      await waitFor(() => (first.messages.length >= 1 ? true : undefined));
      const replay = await ctx.api(`/api/v1/ws?ticket=${ticket}`, {
        cookie,
        headers: { origin: ctx.origin },
      });
      expect(replay.status).toBe(401);
      first.ws.close();
    } finally {
      ctx.close();
    }
  }, 20_000);
});
