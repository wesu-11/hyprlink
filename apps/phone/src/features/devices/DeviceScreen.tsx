import { useState } from "react";
import type { DevicePermission, PhoneCapabilities, PhoneDevice } from "@hyprlink/protocol";
import type { ConnectionStatus } from "../../hooks/useHyprLink.ts";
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

  return (
    <div className="stack-lg">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark">H</span> This phone
        </div>
        {connection === "online" ? (
          <StatusPill tone="ok">Live</StatusPill>
        ) : (
          <StatusPill tone="bad">Offline</StatusPill>
        )}
      </header>

      <section className="card stack">
        <div className="row space-between">
          <div>
            <h2>{device.name}</h2>
            <div className="mono small muted">{device.deviceId}</div>
          </div>
          <StatusPill tone="ok">paired</StatusPill>
        </div>
        {device.model !== null ? (
          <div className="kv">
            <span>Model</span>
            <strong>{device.model}</strong>
          </div>
        ) : null}
        <div className="kv">
          <span>Paired</span>
          <strong>{formatTime(device.createdAtEpochMs)}</strong>
        </div>
        <div className="kv">
          <span>Last seen</span>
          <strong>{formatTime(device.lastSeenEpochMs)}</strong>
        </div>
      </section>

      <section className="card stack">
        <h2>Permissions</h2>
        {device.permissions.map((permission) => (
          <div key={permission} className="permission">
            <div>
              <strong>{PERMISSION_LABELS[permission]}</strong>
              <div className="mono small muted">{permission}</div>
            </div>
            <StatusPill tone="ok">granted</StatusPill>
          </div>
        ))}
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

      <section className="card stack">
        <h2>Forget this phone</h2>
        <p className="hint">
          Revokes this phone's credential on the daemon immediately and closes its live
          connection. You will need to pair again to reconnect.
        </p>
        {confirming ? (
          <div className="row gap-sm wrap">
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
        ) : (
          <button type="button" className="button ghost" onClick={() => setConfirming(true)}>
            Forget this phone
          </button>
        )}
      </section>
    </div>
  );
}
