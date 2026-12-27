import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  PhoneWsServerMessageSchema,
  type DesktopStateSnapshot,
  type PhoneCapabilities,
  type PhoneDevice,
  type PresenterTimer,
} from "@hyprlink/protocol";
import { ApiError, PhoneApi, webSocketUrl } from "../lib/api.ts";
import { describeFailure } from "../lib/errors.ts";
import { applyDelta } from "../lib/store.ts";

/**
 * Connection lifecycle for the phone PWA.
 *
 * Authenticates with the HttpOnly cookie, loads the initial desktop snapshot,
 * keeps an authenticated WebSocket open and resynchronizes from a snapshot
 * whenever the revision stream breaks. Nothing is cached across a logout.
 */

export type ConnectionStatus = "offline" | "connecting" | "online";
export type SessionPhase = "loading" | "unpaired" | "paired";

export interface HyprLinkSession {
  phase: SessionPhase;
  device: PhoneDevice | null;
  capabilities: PhoneCapabilities | null;
  desktop: DesktopStateSnapshot | null;
  presenter: PresenterTimer | null;
  connection: ConnectionStatus;
  error: string | null;
  refresh(): void;
  logout(): Promise<void>;
  clearError(): void;
}

function messageOf(error: unknown): string {
  return describeFailure(error).message;
}

export function useHyprLink(client?: PhoneApi): HyprLinkSession {
  const api = useMemo(() => client ?? new PhoneApi(), [client]);
  const [phase, setPhase] = useState<SessionPhase>("loading");
  const [device, setDevice] = useState<PhoneDevice | null>(null);
  const [capabilities, setCapabilities] = useState<PhoneCapabilities | null>(null);
  const [desktop, setDesktop] = useState<DesktopStateSnapshot | null>(null);
  const [presenter, setPresenter] = useState<PresenterTimer | null>(null);
  const [connection, setConnection] = useState<ConnectionStatus>("offline");
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const attempt = useRef(0);

  useEffect(() => {
    let cancelled = false;
    api
      .auth()
      .then((info) => {
        if (cancelled) return;
        setDevice(info.device);
        setPhase("paired");
      })
      .catch((cause: unknown) => {
        if (cancelled) return;
        setDevice(null);
        setPhase("unpaired");
        if (!(cause instanceof ApiError && cause.status === 401)) setError(messageOf(cause));
      });
    return () => {
      cancelled = true;
    };
  }, [api, nonce]);

  useEffect(() => {
    if (device === null) return;
    let cancelled = false;
    let socket: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | undefined;

    const scheduleReconnect = (): void => {
      if (cancelled) return;
      attempt.current += 1;
      const delay = Math.min(1000 * 2 ** (attempt.current - 1), 30_000);
      reconnectTimer = setTimeout(() => {
        if (!cancelled) setNonce((value) => value + 1);
      }, delay);
    };

    const handleMessage = (raw: string): void => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        return;
      }
      const message = PhoneWsServerMessageSchema.safeParse(parsed);
      if (!message.success) return;
      switch (message.data.type) {
        case "state.snapshot":
          setDesktop(message.data.snapshot);
          attempt.current = 0;
          break;
        case "state.delta": {
          const delta = message.data.delta;
          setDesktop((current) => {
            if (current === null) return current;
            const result = applyDelta({ snapshot: current }, delta);
            if (result.resync && socket !== null && socket.readyState === WebSocket.OPEN) {
              socket.send(JSON.stringify({ type: "state.refresh" }));
            }
            return result.store.snapshot;
          });
          break;
        }
        case "presenter.changed":
          setPresenter(message.data.presenter);
          break;
        case "session.revoked":
          socket?.close();
          setDevice(null);
          setPhase("unpaired");
          setDesktop(null);
          setPresenter(null);
          setCapabilities(null);
          setError("This phone was unpaired from the desktop.");
          break;
        case "error":
          setError(message.data.message);
          break;
        case "pong":
          break;
      }
    };

    const connect = async (): Promise<void> => {
      if (cancelled) return;
      setConnection("connecting");
      try {
        const [nextCapabilities, nextState, ticket] = await Promise.all([
          api.capabilities(),
          api.state(),
          api.ticket(),
        ]);
        if (cancelled) return;
        setCapabilities(nextCapabilities);
        setDesktop(nextState);
        socket = new WebSocket(webSocketUrl(ticket.ticket));
        socket.addEventListener("open", () => {
          if (cancelled) return;
          attempt.current = 0;
          setConnection("online");
          setError(null);
        });
        socket.addEventListener("message", (event) => handleMessage(String(event.data)));
        socket.addEventListener("close", () => {
          if (cancelled) return;
          setConnection("offline");
          scheduleReconnect();
        });
        socket.addEventListener("error", () => {
          // A close event follows; reconnect is handled there.
        });
      } catch (cause) {
        if (cancelled) return;
        if (cause instanceof ApiError && cause.status === 401) {
          setDevice(null);
          setPhase("unpaired");
          return;
        }
        setConnection("offline");
        setError(messageOf(cause));
        scheduleReconnect();
      }
    };

    void connect();
    return () => {
      cancelled = true;
      if (reconnectTimer !== undefined) clearTimeout(reconnectTimer);
      socket?.close();
    };
  }, [api, device, nonce]);

  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState === "visible" && device !== null) {
        setNonce((value) => value + 1);
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => document.removeEventListener("visibilitychange", onVisible);
  }, [device]);

  const refresh = useCallback(() => setNonce((value) => value + 1), []);

  const logout = useCallback(async () => {
    if (device !== null) {
      try {
        await api.revokeSelf(device.deviceId);
        setError(null);
      } catch {
        // Revoke failed; keep error state for UI to display, but still drop local state.
      }
    }
    setDevice(null);
    setPhase("unpaired");
    setDesktop(null);
    setPresenter(null);
    setCapabilities(null);
    setConnection("offline");
  }, [api, device]);

  const clearError = useCallback(() => setError(null), []);

  return { phase, device, capabilities, desktop, presenter, connection, error, refresh, logout, clearError };
}
