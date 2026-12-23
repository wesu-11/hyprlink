import {
  DesktopActionResultSchema,
  DesktopActionRequestSchema,
  PairClaimResultSchema,
  PairClaimStatusSchema,
  PairServerInfoSchema,
  PhoneApiErrorSchema,
  PhoneAuthInfoSchema,
  PhoneCapabilitiesSchema,
  PhoneDeviceListSchema,
  PhoneSelfRevokeResultSchema,
  PhoneStateResponseSchema,
  WsTicketSchema,
  type DesktopActionRequest,
  type DesktopActionResult,
  type PairClaimStatus,
  type PairServerInfo,
  type PhoneAuthInfo,
  type PhoneCapabilities,
  type PhoneDeviceList,
  type PhoneStateResponse,
  type WsTicket,
} from "@hyprlink/protocol";

/** A REST failure with the daemon's stable error code. */
export class ApiError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
  }
}

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

async function parseError(response: Response): Promise<ApiError> {
  let code = `HTTP_${response.status}`;
  let message = response.statusText || "request failed";
  try {
    const parsed = PhoneApiErrorSchema.safeParse(await response.json());
    if (parsed.success) {
      code = parsed.data.error.code;
      message = parsed.data.error.message;
    }
  } catch {
    // Keep the generic message; never surface raw response bodies.
  }
  return new ApiError(response.status, code, message);
}

/**
 * Typed client for the daemon's phone API.
 *
 * The device credential is an HttpOnly cookie managed by the browser: this
 * client never sees or stores it. Every response is re-validated with the
 * shared protocol schema.
 */
export class PhoneApi {
  readonly #baseUrl: string;
  readonly #fetch: FetchLike;

  constructor(baseUrl = "", fetchImpl?: FetchLike) {
    this.#baseUrl = baseUrl.replace(/\/$/, "");
    // Never store a bare `window.fetch` and call it as `this.#fetch(...)`:
    // that invokes it with this PhoneApi as receiver, and Chrome rejects it
    // with "Illegal invocation". Binding to globalThis keeps the Window
    // receiver for the browser implementation (and is harmless for fakes).
    this.#fetch = (fetchImpl ?? globalThis.fetch).bind(globalThis);
  }

  async #request<T>(
    path: string,
    init: RequestInit,
    parse: (value: unknown) => T,
  ): Promise<T> {
    const response = await this.#fetch(`${this.#baseUrl}${path}`, {
      credentials: "include",
      ...init,
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw await parseError(response);
    if (response.status === 204) return parse(undefined);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new ApiError(response.status, "BAD_RESPONSE", "the daemon sent invalid JSON");
    }
    try {
      return parse(body);
    } catch {
      throw new ApiError(response.status, "BAD_RESPONSE", "the daemon sent an unexpected response");
    }
  }

  #json(body: unknown): RequestInit {
    return {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    };
  }

  pairInfo(): Promise<PairServerInfo> {
    return this.#request("/api/v1/pair/info", { method: "GET" }, (value) =>
      PairServerInfoSchema.parse(value),
    );
  }

  claimPairing(input: {
    secret: string;
    deviceName: string;
    deviceModel?: string;
  }): Promise<{ claimId: string; expiresAtEpochMs: number }> {
    return this.#request(
      "/api/v1/pair/claim",
      this.#json({
        secret: input.secret,
        deviceName: input.deviceName,
        ...(input.deviceModel === undefined ? {} : { deviceModel: input.deviceModel }),
      }),
      (value) => PairClaimResultSchema.parse(value),
    );
  }

  claimStatus(claimId: string): Promise<PairClaimStatus> {
    return this.#request("/api/v1/pair/status", this.#json({ claimId }), (value) =>
      PairClaimStatusSchema.parse(value),
    );
  }

  auth(): Promise<PhoneAuthInfo> {
    return this.#request("/api/v1/auth", { method: "GET" }, (value) =>
      PhoneAuthInfoSchema.parse(value),
    );
  }

  capabilities(): Promise<PhoneCapabilities> {
    return this.#request("/api/v1/capabilities", { method: "GET" }, (value) =>
      PhoneCapabilitiesSchema.parse(value),
    );
  }

  state(): Promise<PhoneStateResponse> {
    return this.#request("/api/v1/state", { method: "GET" }, (value) =>
      PhoneStateResponseSchema.parse(value),
    );
  }

  ticket(): Promise<WsTicket> {
    return this.#request("/api/v1/ws/ticket", { method: "POST" }, (value) =>
      WsTicketSchema.parse(value),
    );
  }

  action(request: DesktopActionRequest): Promise<DesktopActionResult> {
    const validated = DesktopActionRequestSchema.parse(request);
    return this.#request("/api/v1/actions", this.#json(validated), (value) =>
      DesktopActionResultSchema.parse(value),
    );
  }

  devices(): Promise<PhoneDeviceList> {
    return this.#request("/api/v1/devices", { method: "GET" }, (value) =>
      PhoneDeviceListSchema.parse(value),
    );
  }

  revokeSelf(deviceId: string): Promise<{ revoked: boolean }> {
    return this.#request(
      `/api/v1/devices/${encodeURIComponent(deviceId)}`,
      { method: "DELETE" },
      (value) => PhoneSelfRevokeResultSchema.parse(value),
    );
  }
}

/** WebSocket URL for a ticket on the current origin. */
export function webSocketUrl(ticket: string, location: Location = window.location): string {
  const scheme = location.protocol === "https:" ? "wss:" : "ws:";
  return `${scheme}//${location.host}/api/v1/ws?ticket=${encodeURIComponent(ticket)}`;
}
