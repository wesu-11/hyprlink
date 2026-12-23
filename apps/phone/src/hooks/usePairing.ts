import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, PhoneApi } from "../lib/api.ts";
import { describeFailure } from "../lib/errors.ts";

/**
 * Pairing flow: claim the QR secret, wait for the explicit desktop approval,
 * then hand control back to the session hook (the daemon sets the cookie).
 */

export type PairingStatus =
  | "idle"
  | "claiming"
  | "pending"
  | "approved"
  | "rejected"
  | "expired"
  | "error";

export interface PairingController {
  status: PairingStatus;
  error: string | null;
  claim(secret: string, deviceName: string): Promise<void>;
  reset(): void;
}

const POLL_INTERVAL_MS = 1500;

export function usePairing(onPaired: () => void, client?: PhoneApi): PairingController {
  const api = client ?? new PhoneApi();
  const [status, setStatus] = useState<PairingStatus>("idle");
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const claimId = useRef<string | null>(null);
  const expiresAt = useRef(0);
  const paired = useRef(onPaired);
  paired.current = onPaired;

  const stop = useCallback(() => {
    if (timer.current !== undefined) {
      clearTimeout(timer.current);
      timer.current = undefined;
    }
    claimId.current = null;
  }, []);

  useEffect(() => stop, [stop]);

  const poll = useCallback(() => {
    const id = claimId.current;
    if (id === null) return;
    if (Date.now() > expiresAt.current) {
      stop();
      setStatus("expired");
      setError("The pairing request expired. Start a new pairing on the desktop.");
      return;
    }
    api
      .claimStatus(id)
      .then((result) => {
        if (claimId.current !== id) return;
        if (result.status === "approved") {
          stop();
          setStatus("approved");
          paired.current();
          return;
        }
        if (result.status === "rejected") {
          stop();
          setStatus("rejected");
          setError("The desktop rejected this pairing request.");
          return;
        }
        timer.current = setTimeout(poll, POLL_INTERVAL_MS);
      })
      .catch((cause: unknown) => {
        if (claimId.current !== id) return;
        if (cause instanceof ApiError && cause.code === "PAIRING_EXPIRED") {
          stop();
          setStatus("expired");
          setError("The pairing request expired. Start a new pairing on the desktop.");
          return;
        }
        if (cause instanceof ApiError && cause.status === 401) {
          stop();
          setStatus("expired");
          setError("The pairing request is no longer valid.");
          return;
        }
        setError(describeFailure(cause).message);
        timer.current = setTimeout(poll, POLL_INTERVAL_MS * 2);
      });
  }, [api, stop]);

  const claim = useCallback(
    async (secret: string, deviceName: string) => {
      stop();
      setError(null);
      setStatus("claiming");
      try {
        const result = await api.claimPairing({ secret, deviceName });
        claimId.current = result.claimId;
        expiresAt.current = result.expiresAtEpochMs;
        setStatus("pending");
        timer.current = setTimeout(poll, POLL_INTERVAL_MS);
      } catch (cause) {
        setStatus("error");
        setError(describeFailure(cause).message);
      }
    },
    [api, poll, stop],
  );

  const reset = useCallback(() => {
    stop();
    setStatus("idle");
    setError(null);
  }, [stop]);

  return { status, error, claim, reset };
}
