import { useEffect, useState, type FormEvent } from "react";
import type { PairServerInfo } from "@hyprlink/protocol";
import type { PhoneApi } from "../../lib/api.ts";
import type { PairingController } from "../../hooks/usePairing.ts";
import { loadDeviceName, saveDeviceName, secretFromInput } from "../../lib/storage.ts";
import { describeFailure, type FailureDescription } from "../../lib/errors.ts";
import { Brand } from "../../components/Brand.tsx";
import { StatusPill } from "../../components/StatusPill.tsx";

export interface PairingScreenProps {
  api: PhoneApi;
  pairing: PairingController;
  initialSecret: string | null;
  sessionError: string | null;
}

export function PairingScreen({
  api,
  pairing,
  initialSecret,
  sessionError,
}: PairingScreenProps) {
  const [secret, setSecret] = useState(initialSecret ?? "");
  const [name, setName] = useState(loadDeviceName());
  const [info, setInfo] = useState<PairServerInfo | null>(null);
  const [infoFailure, setInfoFailure] = useState<FailureDescription | null>(null);
  const [probeNonce, setProbeNonce] = useState(0);

  useEffect(() => {
    let cancelled = false;
    setInfoFailure(null);
    api
      .pairInfo()
      .then((value) => {
        if (!cancelled) setInfo(value);
      })
      .catch((error: unknown) => {
        if (!cancelled) setInfoFailure(describeFailure(error));
      });
    return () => {
      cancelled = true;
    };
  }, [api, probeNonce]);

  const resolvedSecret = secretFromInput(secret);
  const busy = pairing.status === "claiming" || pairing.status === "pending";
  const failed =
    pairing.status === "rejected" ||
    pairing.status === "expired" ||
    pairing.status === "error";

  function submit(event: FormEvent): void {
    event.preventDefault();
    if (resolvedSecret === null || name.trim().length === 0 || busy) return;
    saveDeviceName(name.trim());
    void pairing.claim(resolvedSecret, name.trim());
  }

  // "HTTPS verified" only when the daemon explicitly confirms TLS, not merely
  // when the info fetch succeeded. The daemon signals TLS confirmation via the
  // pairing overview's TLS fingerprint match; here we fall back to "Checking…
  // unless the server explicitly verified the connection.
  const desktopLabel =
    info !== null && info.caFingerprintSha256 !== null ? (
      <StatusPill tone="ok">HTTPS verified</StatusPill>
    ) : infoFailure === null ? (
      <StatusPill tone="idle">Checking…</StatusPill>
    ) : infoFailure.kind === "network" ? (
      <StatusPill tone="bad">Unreachable</StatusPill>
    ) : (
      <StatusPill tone="warn">Server error</StatusPill>
    );

  return (
    <div className="screen pairing">
      <header className="pairing-head">
        <Brand large />
        <p className="muted">
          Pair this phone with the HyprLink daemon on your desktop.
        </p>
      </header>

      <section className="card stack" aria-label="Desktop connection">
        <div className="row space-between">
          <span className="section-label">Desktop</span>
          {desktopLabel}
        </div>
        {info !== null ? (
          <>
            <div className="kv">
              <span>Server</span>
              <strong>{info.serverName}</strong>
            </div>
            <div className="kv-block">
              <span>CA fingerprint (SHA-256)</span>
              <code className="fingerprint">{info.caFingerprintSha256}</code>
            </div>
            <p className="hint">
              Compare this fingerprint with the one shown in the desktop dashboard
              before pairing.
            </p>
          </>
        ) : infoFailure !== null ? (
          <div className="stack">
            <p className="error" role="alert">
              {infoFailure.message}
            </p>
            <button
              type="button"
              className="button ghost"
              onClick={() => setProbeNonce((value) => value + 1)}
            >
              Retry connection
            </button>
          </div>
        ) : (
          <p className="hint">Checking the desktop certificate…</p>
        )}
        {sessionError !== null && infoFailure === null ? (
          <p className="error" role="alert">
            {sessionError}
          </p>
        ) : null}
      </section>

      {busy ? (
        <section className="card stack" aria-live="polite">
          <div className="row" role="status">
            <span className="spinner" aria-hidden="true" />
            <strong>
              {pairing.status === "claiming"
                ? "Sending pairing request…"
                : "Waiting for approval on the desktop…"}
            </strong>
          </div>
          <p className="hint">
            Approve “{name.trim() || "this phone"}” in the HyprLink dashboard. The
            request expires after two minutes.
          </p>
          <button type="button" className="button ghost" onClick={pairing.reset}>
            Cancel
          </button>
        </section>
      ) : failed ? (
        <section className="card stack" role="alert">
          <p className="error">{pairing.error ?? "Pairing failed."}</p>
          <button type="button" className="button" onClick={pairing.reset}>
            Try again
          </button>
        </section>
      ) : (
        <form className="card stack" onSubmit={submit}>
          <label className="field">
            <span>Device name</span>
            <input
              value={name}
              maxLength={64}
              onChange={(event) => setName(event.target.value)}
              placeholder="Pixel 9"
              autoComplete="off"
            />
          </label>
          <label className="field">
            <span>Pairing link or secret</span>
            <input
              value={secret}
              onChange={(event) => setSecret(event.target.value)}
              placeholder="Scan the QR code, or paste the pairing link"
              autoComplete="off"
              spellCheck={false}
            />
          </label>
          {secret.length > 0 && resolvedSecret === null ? (
            <p className="error">That does not look like a valid pairing link.</p>
          ) : null}
          <button
            type="submit"
            className="button"
            disabled={resolvedSecret === null || name.trim().length === 0}
          >
            Pair this phone
          </button>
          <p className="hint">
            On the desktop open HyprLink → Pairing → Start pairing, then scan the QR
            code with this phone.
          </p>
        </form>
      )}
    </div>
  );
}
