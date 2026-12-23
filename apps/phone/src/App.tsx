import { useCallback, useMemo, useState } from "react";
import type { DesktopActionRequest } from "@hyprlink/protocol";
import { PhoneApi } from "./lib/api.ts";
import { clearPairingHash, readPairingSecret } from "./lib/storage.ts";
import { useHyprLink } from "./hooks/useHyprLink.ts";
import { usePairing } from "./hooks/usePairing.ts";
import { DeskView } from "./features/desk/DeskView.tsx";
import { DeviceScreen } from "./features/devices/DeviceScreen.tsx";
import { PairingScreen } from "./features/pairing/PairingScreen.tsx";

type Tab = "desk" | "device";

export function App() {
  // The one-time pairing secret is read once and removed from the address bar.
  const [initialSecret] = useState(() => {
    const secret = readPairingSecret(window.location.hash);
    if (secret !== null) clearPairingHash();
    return secret;
  });
  const api = useMemo(() => new PhoneApi(), []);
  const session = useHyprLink(api);
  const [tab, setTab] = useState<Tab>("desk");
  const [actionMessage, setActionMessage] = useState<string | null>(null);

  const refresh = session.refresh;
  const onPaired = useCallback(() => refresh(), [refresh]);
  const pairing = usePairing(onPaired, api);

  const runAction = useCallback(
    async (request: DesktopActionRequest) => {
      setActionMessage(null);
      try {
        const result = await api.action(request);
        setActionMessage(`${result.action} sent to the desktop`);
      } catch (error) {
        setActionMessage(error instanceof Error ? error.message : String(error));
      }
    },
    [api],
  );

  if (session.phase === "loading") {
    return (
      <div className="screen centered">
        <div className="brand large">
          <span className="brand-mark">H</span> HyprLink
        </div>
        <p className="muted">Connecting…</p>
      </div>
    );
  }

  if (session.phase === "unpaired" || session.device === null) {
    return (
      <PairingScreen
        api={api}
        pairing={pairing}
        initialSecret={initialSecret}
        sessionError={session.error}
      />
    );
  }

  const canAct = session.capabilities?.permissions.includes("desktop.actions") ?? false;

  return (
    <div className="screen">
      <main className="content">
        {tab === "desk" ? (
          <DeskView
            desktop={session.desktop}
            connection={session.connection}
            canAct={canAct}
            message={actionMessage ?? session.error}
            onAction={(request) => void runAction(request)}
            onRefresh={session.refresh}
          />
        ) : (
          <DeviceScreen
            device={session.device}
            capabilities={session.capabilities}
            connection={session.connection}
            onLogout={session.logout}
          />
        )}
      </main>
      <nav className="tabbar" aria-label="Sections">
        <button
          type="button"
          className={tab === "desk" ? "tab active" : "tab"}
          onClick={() => setTab("desk")}
        >
          Desk
        </button>
        <button
          type="button"
          className={tab === "device" ? "tab active" : "tab"}
          onClick={() => setTab("device")}
        >
          Device
        </button>
      </nav>
    </div>
  );
}
