import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  SESSION_COOKIE_NAME,
  type DesktopStateSnapshot,
  type HyprlandHealth,
  type PhoneWsServerMessage,
} from "@hyprlink/protocol";
import { DaemonConfigSchema, type DaemonConfig } from "../../apps/daemon/src/config/schema.ts";
import { HyprlandService, type HyprlandIpcLink } from "../../apps/daemon/src/hyprland/service.ts";
import type {
  HyprlandConnectionListener,
  HyprlandEvent,
  HyprlandEventListener,
} from "../../apps/daemon/src/hyprland/ipc.ts";
import { PhoneService } from "../../apps/daemon/src/phone/service.ts";
import { Logger } from "../../apps/daemon/src/util/log.ts";
import { resolvePaths } from "../../apps/daemon/src/util/paths.ts";

const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "hyprlink-phone-e2e-"));
  tempDirs.push(dir);
  return dir;
}

function health(state: "connected" | "disconnected" = "connected"): HyprlandHealth {
  return {
    state,
    socketDir: state === "connected" ? "/run/user/1000/hypr/sig" : null,
    compositorVersion: state === "connected" ? "0.57.2" : null,
    lastError: null,
    lastConnectedAt: state === "connected" ? 1 : null,
    reconnectAttempt: 0,
  };
}

const WORKSPACES = [
  { id: 1, name: "1", monitor: "eDP-1", windows: 0, hasfullscreen: false, lastwindow: "", lastwindowtitle: "" },
  { id: 2, name: "2", monitor: "eDP-1", windows: 0, hasfullscreen: false, lastwindow: "", lastwindowtitle: "" },
];

class FakeIpc implements HyprlandIpcLink {
  health: HyprlandHealth = health();
  commands: string[] = [];
  workspaces: unknown[] = [...WORKSPACES];
  #events = new Set<HyprlandEventListener>();
  #connections = new Set<HyprlandConnectionListener>();

  onEvent(listener: HyprlandEventListener): () => void {
    this.#events.add(listener);
    return () => this.#events.delete(listener);
  }

  onConnectionChange(listener: HyprlandConnectionListener): () => void {
    this.#connections.add(listener);
    return () => this.#connections.delete(listener);
  }

  start(): void {
    for (const listener of this.#connections) listener(this.health);
  }

  stop(): void {
    this.health = health("disconnected");
    for (const listener of this.#connections) listener(this.health);
  }

  request(command: string): Promise<string> {
    this.commands.push(command);
    switch (command) {
      case "j/workspaces":
        return Promise.resolve(JSON.stringify(this.workspaces));
      case "j/clients":
        return Promise.resolve("[]");
      case "j/monitors":
        return Promise.resolve("[]");
      case "j/activeworkspace":
        return Promise.resolve(JSON.stringify({ id: 1, name: "1" }));
      case "j/activewindow":
        return Promise.resolve("{}");
      case "version":
        return Promise.resolve("Hyprland 0.57.2");
      default:
        if (command.startsWith("dispatch ")) return Promise.resolve("ok");
        return Promise.reject(new Error(`unexpected command ${command}`));
    }
  }

  emit(event: HyprlandEvent): void {
    for (const listener of this.#events) listener(event);
  }
}

interface Harness {
  phone: PhoneService;
  hyprland: HyprlandService;
  ipc: FakeIpc;
  config: DaemonConfig;
  paths: ReturnType<typeof resolvePaths>;
  events: { event: string; data: Record<string, unknown> }[];
  ca: string;
  origin: string;
  port: number;
  api: (path: string, options?: {
    method?: string;
    body?: unknown;
    cookie?: string;
    origin?: string | null;
    rawBody?: string;
  }) => Promise<Response>;
  cookieOf: (response: Response) => string;
  close: () => void;
}

function setup(dir: string): Harness {
  const env = {
    HOME: join(dir, "home"),
    XDG_RUNTIME_DIR: join(dir, "run"),
    XDG_CONFIG_HOME: join(dir, "config"),
    XDG_DATA_HOME: join(dir, "data"),
    XDG_CACHE_HOME: join(dir, "cache"),
    XDG_STATE_HOME: join(dir, "state"),
  };
  for (const value of Object.values(env)) mkdirSync(value, { recursive: true, mode: 0o700 });
  const hyprDir = join(env.XDG_CONFIG_HOME, "hypr");
  mkdirSync(hyprDir, { recursive: true });
  writeFileSync(join(hyprDir, "hyprland.lua"), "-- test config\n");

  const paths = resolvePaths(env);
  const logger = new Logger({ level: "error", sink: () => {} });
  const config: DaemonConfig = DaemonConfigSchema.parse({
    phone: {
      enabled: false,
      bind_address: "127.0.0.1",
      port: 4443,
      public_host: "127.0.0.1",
      static_dir: "",
    },
    hyprland: { actions_enabled: true, dispatch_mode: "auto" },
  });

  const ipc = new FakeIpc();
  const events: { event: string; data: Record<string, unknown> }[] = [];
  let phone: PhoneService;
  const hyprland = new HyprlandService({
    env: {},
    logger,
    hyprlandConfigDir: hyprDir,
    dispatchMode: "auto",
    actionsEnabled: () => true,
    onSnapshot: (snapshot) => phone.broadcastDesktopSnapshot(snapshot),
    onDelta: (delta) => phone.broadcastDesktopDelta(delta),
    ipc,
    refreshDelayMs: 5,
  });
  phone = new PhoneService({
    config: () => config,
    paths,
    logger,
    snapshot: () => hyprland.snapshot,
    executeAction: (request, actor) => hyprland.executeAction(request, actor),
    staticDir: null,
    onEvent: (event, data) => events.push({ event, data }),
    addresses: ["127.0.0.1"],
    hostname: "testhost",
    bindAddress: "127.0.0.1",
    port: 0,
  });

  hyprland.start();
  phone.setEnabled(true);
  const port = phone.overview().port;
  const origin = `https://127.0.0.1:${port}`;
  const ca = readFileSync(phone.tlsInfo()!.caCertificatePath, "utf8");

  const api: Harness["api"] = async (path, options = {}) => {
    const headers: Record<string, string> = {};
    if (options.body !== undefined || options.rawBody !== undefined) {
      headers["content-type"] = "application/json";
    }
    if (options.cookie !== undefined) {
      headers["cookie"] = `${SESSION_COOKIE_NAME}=${options.cookie}`;
    }
    const originHeader = options.origin === undefined ? origin : options.origin;
    if (originHeader !== null && (options.method ?? "GET") !== "GET") {
      headers["origin"] = originHeader;
    }
    const init: RequestInit & { tls: { ca: string } } = {
      method: options.method ?? "GET",
      headers,
      tls: { ca },
    };
    const body =
      options.rawBody ?? (options.body === undefined ? undefined : JSON.stringify(options.body));
    if (body !== undefined) init.body = body;
    return await fetch(`${origin}${path}`, init);
  };

  const cookieOf = (response: Response): string => {
    const header = response.headers.get("set-cookie");
    if (header === null) throw new Error("missing Set-Cookie");
    const match = new RegExp(`^${SESSION_COOKIE_NAME}=([^;]+)`).exec(header);
    if (match === null) throw new Error("unexpected Set-Cookie");
    return match[1]!;
  };

  return {
    phone,
    hyprland,
    ipc,
    config,
    paths,
    events,
    ca,
    origin,
    port,
    api,
    cookieOf,
    close: () => {
      phone.stop();
      hyprland.stop();
    },
  };
}

interface WsClient {
  ws: WebSocket;
  messages: string[];
  closed: Promise<{ code: number; reason: string }>;
}

async function openWs(harness: Harness, cookie: string): Promise<WsClient> {
  const ticketResponse = await harness.api("/api/v1/ws/ticket", {
    method: "POST",
    cookie,
  });
  expect(ticketResponse.status).toBe(200);
  const ticket = (await ticketResponse.json()) as { ticket: string };
  return await new Promise<WsClient>((resolve, reject) => {
    const BunWebSocket = WebSocket as unknown as new (
      url: string,
      options: Record<string, unknown>,
    ) => WebSocket;
    const ws = new BunWebSocket(`wss://127.0.0.1:${harness.port}/api/v1/ws?ticket=${ticket.ticket}`, {
      tls: { ca: harness.ca },
      headers: { cookie: `${SESSION_COOKIE_NAME}=${cookie}`, origin: harness.origin },
    });
    const messages: string[] = [];
    let resolveClosed!: (value: { code: number; reason: string }) => void;
    const closed = new Promise<{ code: number; reason: string }>((done) => {
      resolveClosed = done;
    });
    ws.addEventListener("message", (event) => messages.push(String(event.data)));
    ws.addEventListener("close", (event) =>
      resolveClosed({ code: event.code, reason: event.reason }),
    );
    ws.addEventListener("open", () => resolve({ ws, messages, closed }));
    ws.addEventListener("error", () => reject(new Error("WebSocket failed")));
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

function wsMessages(client: WsClient): PhoneWsServerMessage[] {
  return client.messages.map((entry) => JSON.parse(entry) as PhoneWsServerMessage);
}

/** Pairs a phone through the real HTTP flow and returns its cookie. */
async function pair(harness: Harness, name: string): Promise<{ cookie: string; deviceId: string }> {
  const challenge = harness.phone.startPairing();
  const secret = new URL(challenge.url).hash.slice(1);
  const claim = await harness.api("/api/v1/pair/claim", {
    method: "POST",
    body: { secret, deviceName: name, deviceModel: "Test" },
  });
  expect(claim.status).toBe(200);
  const { claimId } = (await claim.json()) as { claimId: string };
  // The desktop UI is pushed the pending request without polling.
  expect(
    harness.events.some((event) => {
      if (event.event !== "pairing.overview") return false;
      const claims = (event.data as { claims?: unknown[] }).claims;
      return Array.isArray(claims) && claims.length === 1;
    }),
  ).toBe(true);
  const device = harness.phone.approveClaim(claimId);
  const status = await harness.api("/api/v1/pair/status", {
    method: "POST",
    body: { claimId },
  });
  expect(status.status).toBe(200);
  return { cookie: harness.cookieOf(status), deviceId: device.deviceId };
}

describe("phone remote-control foundation end to end", () => {
  test(
    "pairing, snapshot, WebSocket updates, typed actions, revocation and restart persistence",
    async () => {
      const dir = tempDir();
      let harness = setup(dir);
      try {
        const { cookie, deviceId } = await pair(harness, "Pixel 9");
        expect(harness.events.some((event) => event.event === "phone.device.paired")).toBe(true);
        expect(harness.events.some((event) => event.event === "pairing.overview")).toBe(true);

        // The phone gets a complete initial snapshot without having seen events.
        const stateResponse = await harness.api("/api/v1/state", { cookie });
        expect(stateResponse.status).toBe(200);
        const state = (await stateResponse.json()) as DesktopStateSnapshot;
        expect(state.workspaces.map((workspace) => workspace.name)).toEqual(["1", "2"]);
        expect(state.health.state).toBe("connected");

        // HyprLink phone credentials are separate from LocalSend trust.
        expect(existsSync(harness.paths.localsendStateDir)).toBe(false);

        const client = await openWs(harness, cookie);
        await waitFor(() => (client.messages.length >= 1 ? true : undefined));
        expect(wsMessages(client)[0]?.type).toBe("state.snapshot");

        // A Hyprland event reaches the phone as a delta.
        harness.ipc.workspaces = [
          ...WORKSPACES,
          { id: 3, name: "3", monitor: "eDP-1", windows: 0, hasfullscreen: false, lastwindow: "", lastwindowtitle: "" },
        ];
        harness.ipc.emit({ name: "createworkspace", data: "3" });
        await waitFor(() =>
          wsMessages(client).some(
            (message) => message.type === "state.delta" && message.delta.type === "workspace",
          )
            ? true
            : undefined,
        );

        // Desired action without the grant is refused by the daemon.
        const denied = await harness.api("/api/v1/actions", {
          method: "POST",
          cookie,
          body: { action: "workspace.focus", args: { workspaceId: 2 } },
        });
        expect(denied.status).toBe(403);

        harness.phone.setPermissions(deviceId, ["state.read", "desktop.actions"]);
        const allowed = await harness.api("/api/v1/actions", {
          method: "POST",
          cookie,
          body: { action: "workspace.focus", args: { workspaceId: 2 } },
        });
        expect(allowed.status).toBe(200);
        expect(await allowed.json()).toEqual({ action: "workspace.focus", dispatched: true });
        expect(harness.ipc.commands).toContain("dispatch hl.dsp.focus({ workspace = 2 })");

        // Revocation reaches the live socket and the stored credential.
        expect(harness.phone.revokeDevice(deviceId)).toBe(true);
        await waitFor(() =>
          wsMessages(client).some((message) => message.type === "session.revoked")
            ? true
            : undefined,
        );
        expect((await client.closed).code).toBe(4001);
        expect((await harness.api("/api/v1/state", { cookie })).status).toBe(401);

        // A second phone survives a daemon restart because only hashes persist.
        const second = await pair(harness, "Tablet");
        harness.close();
        harness = setup(dir);
        const afterRestart = await harness.api("/api/v1/auth", { cookie: second.cookie });
        expect(afterRestart.status).toBe(200);
        const me = (await afterRestart.json()) as { device: { deviceId: string } };
        expect(me.device.deviceId).toBe(second.deviceId);
        // The revoked phone stays revoked.
        expect((await harness.api("/api/v1/state", { cookie })).status).toBe(401);
      } finally {
        harness.close();
      }
    },
    30_000,
  );

  test(
    "unpaired and malformed clients cannot read desktop state",
    async () => {
      const harness = setup(tempDir());
      try {
        expect((await harness.api("/api/v1/state")).status).toBe(401);
        expect(
          (
            await harness.api("/api/v1/pair/claim", {
              method: "POST",
              body: { secret: "A".repeat(43), deviceName: "Intruder" },
            })
          ).status,
        ).toBe(401);
        const challenge = harness.phone.startPairing();
        expect(challenge.qr.rows.length).toBe(challenge.qr.size);
        expect(challenge.url).toContain("/pair#");
        // The reusable credential is never in the QR URL.
        expect(challenge.url).not.toContain("hl1_");
      } finally {
        harness.close();
      }
    },
    20_000,
  );
});
