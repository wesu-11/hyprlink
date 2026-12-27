import { useState } from "react";
import type { DevicePermission, PhoneCapabilities, PhoneDevice } from "@hyprlink/protocol";
import type { ConnectionStatus } from "../../hooks/useHyprLink.ts";
import { Brand } from "../../components/Brand.tsx";
import { StatusPill } from "../../components/StatusPill.tsx";

export interface DeviceScreenProps {
  device: PhoneDevice;
  capabilities: PhoneCapabilities | null;
  connection: ConnectionStatus;
  onLogout: () => Promise<void>;
}

const PERMISSION_LABELS: Record<DevicePermission, string> = {
  "state.read": "View desktop state",
  "desktop.actions": "Control workspaces and windows",
  "power": "Control power and audio",
  "input": "Remote pointer and keyboard",
};

function formatTime(value: number | null): string {
  if (value === null) return "Never";
  return new Date(value).toLocaleString();
}

export function DeviceScreen({
  device,
  capabilities,
  connection,
  onLogout,
}: DeviceScreenProps) {
  const [confirming, setConfirming] = useState(false);

  const connectionLabel =
    connection === "online" ? (
      <StatusPill tone="ok">Live</StatusPill>
    ) : connection === "connecting" ? (
      <StatusPill tone="warn">Connecting</StatusPill>
    ) : (
      <StatusPill tone="bad">Offline</StatusPill>
    );

  return (
    <div className="stack-lg">
      <header className="topbar">
        <Brand />
        <div className="topbar-status" aria-live="polite">
          {connectionLabel}
        </div>
      </header>

      <section className="card stack" aria-labelledby="device-identity-heading">
        <div className="card-head">
          <div className="stack-tight">
            <span className="section-label">This phone</span>
            <h2 id="device-identity-heading" className="card-title">
              {device.name}
            </h2>
            <div className="mono small muted device-id">{device.deviceId}</div>
          </div>
          <StatusPill tone="ok">Paired</StatusPill>
        </div>
        <div className="kv-list">
          {device.model !== null ? (
            <div className="kv">
              <span>Model</span>
              <strong>{device.model}</strong>
            </div>
          ) : null}
          <div className="kv">
            <span>Pairing status</span>
            <strong>Paired on this browser</strong>
          </div>
          <div className="kv">
            <span>Paired</span>
            <strong>{formatTime(device.createdAtEpochMs)}</strong>
          </div>
          <div className="kv">
            <span>Last seen</span>
            <strong>{formatTime(device.lastSeenEpochMs)}</strong>
          </div>
          <div className="kv">
            <span>Connection</span>
            <strong>
              {connection === "online"
                ? "Live"
                : connection === "connecting"
                  ? "Connecting"
                  : "Offline"}
            </strong>
          </div>
        </div>
      </section>

      <section className="card stack" aria-labelledby="device-permissions-heading">
        <h2 id="device-permissions-heading" className="card-title">
          Permissions
        </h2>
        {device.permissions.length === 0 ? (
          <p className="hint">No permissions are granted to this phone.</p>
        ) : (
          <div className="permission-list">
            {device.permissions.map((permission) => (
              <div key={permission} className="permission">
                <div className="stack-tight">
                  <strong>{PERMISSION_LABELS[permission]}</strong>
                  <span className="mono small muted">{permission}</span>
                </div>
                <span className="permission-state">Granted</span>
              </div>
            ))}
          </div>
        )}
        {capabilities !== null && capabilities.desktopActions.length > 0 ? (
          <p className="hint">
            The desktop offers {capabilities.desktopActions.length} typed actions. Every
            action is re-checked by the daemon.
          </p>
        ) : null}
        <p className="hint">
          Permissions are granted only from the HyprLink desktop dashboard. This phone
          cannot grant itself anything.
        </p>
      </section>

      <section className="card stack" aria-labelledby="device-forget-heading">
        <h2 id="device-forget-heading" className="card-title">
          Forget this phone
        </h2>
        <p className="hint">
          Revokes this phone's credential on the daemon immediately and closes its live
          connection. You will need to pair again to reconnect.
        </p>
        {confirming ? (
          <div className="confirm-box">
            <p className="window-confirm-text">
              Revoke this phone's credential on the desktop now?
            </p>
            <div className="row wrap gap-sm">
              <button
                type="button"
                className="button danger"
                onClick={() => {
                  setConfirming(false);
                  void onLogout();
                }}
              >
                Confirm forget
              </button>
              <button
                type="button"
                className="button ghost"
                onClick={() => setConfirming(false)}
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <button type="button" className="button ghost" onClick={() => setConfirming(true)}>
            Forget this phone
          </button>
        )}
      </section>
    </div>
  );
}
