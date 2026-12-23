import { describe, expect, test } from "bun:test";
import { ApiError, PhoneApi } from "./api.ts";

interface Call {
  url: string;
  init: RequestInit | undefined;
}

function fakeFetch(
  handler: (url: string, init: RequestInit | undefined) => Response | Promise<Response>,
): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    return await handler(url, init);
  }) as typeof fetch;
  return { fetch: impl, calls };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

const DEVICE = {
  deviceId: `dev_${"ab".repeat(8)}`,
  name: "Pixel",
  model: null,
  createdAtEpochMs: 1,
  lastSeenEpochMs: null,
  permissions: ["state.read"],
};

describe("PhoneApi", () => {
  test("claims a pairing secret with JSON and credentials", async () => {
    const { fetch, calls } = fakeFetch(() =>
      json({ claimId: `clm_${"12".repeat(16)}`, expiresAtEpochMs: 99 }),
    );
    const api = new PhoneApi("https://hyprlink.local:4443", fetch);
    const result = await api.claimPairing({ secret: "A".repeat(43), deviceName: "Pixel" });
    expect(result.claimId).toBe(`clm_${"12".repeat(16)}`);
    expect(calls[0]?.url).toBe("https://hyprlink.local:4443/api/v1/pair/claim");
    expect(calls[0]?.init?.method).toBe("POST");
    expect(calls[0]?.init?.credentials).toBe("include");
    expect((calls[0]?.init?.headers as Record<string, string>)["content-type"]).toBe(
      "application/json",
    );
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      secret: "A".repeat(43),
      deviceName: "Pixel",
    });
  });

  test("maps daemon errors to ApiError with the stable code", async () => {
    const { fetch } = fakeFetch(() =>
      json({ error: { code: "UNAUTHENTICATED", message: "pair this device first" } }, 401),
    );
    const api = new PhoneApi("", fetch);
    const failure = api.auth().catch((error: unknown) => error);
    const error = await failure;
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ status: 401, code: "UNAUTHENTICATED" });
  });

  test("rejects responses that do not match the shared schema", async () => {
    const { fetch } = fakeFetch(() => json({ device: { name: "no id" } }));
    const api = new PhoneApi("", fetch);
    await expect(api.auth()).rejects.toMatchObject({ code: "BAD_RESPONSE" });
  });

  test("parses auth, state and tickets", async () => {
    const { fetch } = fakeFetch((url) => {
      if (url.endsWith("/auth")) return json({ device: DEVICE, serverTimeEpochMs: 5 });
      if (url.endsWith("/ws/ticket")) {
        return json({ ticket: `wst_${"0".repeat(32)}`, expiresAtEpochMs: 10, path: "/api/v1/ws" });
      }
      return json({});
    });
    const api = new PhoneApi("", fetch);
    expect((await api.auth()).device.name).toBe("Pixel");
    expect((await api.ticket()).path).toBe("/api/v1/ws");
  });

  test("validates actions locally before sending", async () => {
    const { fetch, calls } = fakeFetch(() => json({ action: "workspace.focus", dispatched: true }));
    const api = new PhoneApi("", fetch);
    expect(
      await api.action({ action: "workspace.focus", args: { workspaceId: 2 } }),
    ).toEqual({ action: "workspace.focus", dispatched: true });
    expect(calls).toHaveLength(1);
    expect(() =>
      api.action({ action: "workspace.focus", args: { workspaceId: 0 } }),
    ).toThrow();
    expect(() =>
      api.action({ action: "system.exec", args: { command: "id" } } as never),
    ).toThrow();
    expect(calls).toHaveLength(1);
  });

  test("revokes itself through an encoded device id", async () => {
    const { fetch, calls } = fakeFetch(() => json({ revoked: true }));
    const api = new PhoneApi("", fetch);
    expect(await api.revokeSelf(DEVICE.deviceId)).toEqual({ revoked: true });
    expect(calls[0]?.url).toBe(`/api/v1/devices/${DEVICE.deviceId}`);
    expect(calls[0]?.init?.method).toBe("DELETE");
  });

  test("keeps the Window receiver when calling the global fetch", async () => {
    // Chrome brand-checks Window.fetch: calling a detached reference as a
    // method of another object throws "Illegal invocation". Bun does not care,
    // so this test enforces the receiver explicitly.
    const original = globalThis.fetch;
    const calls: string[] = [];
    function brandChecked(this: unknown, input: RequestInfo | URL): Promise<Response> {
      if (this !== globalThis) {
        throw new TypeError("Failed to execute 'fetch' on 'Window': Illegal invocation");
      }
      calls.push(String(input));
      return Promise.resolve(
        json({
          apiVersion: 1,
          serverName: "HyprLink",
          caFingerprintSha256: "a".repeat(64),
        }),
      );
    }
    (globalThis as { fetch: unknown }).fetch = brandChecked;
    try {
      const api = new PhoneApi("");
      const info = await api.pairInfo();
      expect(info.serverName).toBe("HyprLink");
      expect(calls).toEqual(["/api/v1/pair/info"]);
    } finally {
      (globalThis as { fetch: unknown }).fetch = original;
    }
  });
});
