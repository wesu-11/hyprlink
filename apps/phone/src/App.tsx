import { useCallback, useMemo, useState } from "react";
import type { DesktopActionRequest } from "@hyprlink/protocol";
import { PhoneApi } from "./lib/api.ts";
import { clearPairingHash, readPairingSecret } from "./lib/storage.ts";
import { useHyprLink } from "./hooks/useHyprLink.ts";
import { usePairing } from "./hooks/usePairing.ts";
import { Brand } from "./components/Brand.tsx";
import { Icon } from "./components/Icon.tsx";
import { DeskView } from "./features/desk/DeskView.tsx";
import { ControlView } from "./features/control/ControlView.tsx";
import { InputView } from "./features/input/InputView.tsx";
import { DeviceScreen } from "./features/devices/DeviceScreen.tsx";
import { PairingScreen } from "./features/pairing/PairingScreen.tsx";

type Tab = "desk" | "control" | "input" | "device";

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
        <Brand large />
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
  const canPower = session.capabilities?.permissions.includes("power") ?? false;
  const canInput = session.capabilities?.permissions.includes("input") ?? false;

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
        ) : tab === "control" ? (
          <ControlView
            api={api}
            capabilities={session.capabilities}
            presenter={session.presenter}
            canAct={canAct}
            canPower={canPower}
          />
        ) : tab === "input" ? (
          <InputView api={api} canInput={canInput} />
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
          aria-current={tab === "desk" ? "page" : undefined}
          onClick={() => setTab("desk")}
        >
          <Icon name="monitor" size={18} />
          <span>Desk</span>
        </button>
        <button
          type="button"
          className={tab === "control" ? "tab active" : "tab"}
          aria-current={tab === "control" ? "page" : undefined}
          onClick={() => setTab("control")}
        >
          <Icon name="sliders" size={18} />
          <span>Control</span>
        </button>
        <button
          type="button"
          className={tab === "input" ? "tab active" : "tab"}
          aria-current={tab === "input" ? "page" : undefined}
          onClick={() => setTab("input")}
        >
          <Icon name="keyboard" size={18} />
          <span>Input</span>
        </button>
        <button
          type="button"
          className={tab === "device" ? "tab active" : "tab"}
          aria-current={tab === "device" ? "page" : undefined}
          onClick={() => setTab("device")}
        >
          <Icon name="layers" size={18} />
          <span>Device</span>
        </button>
      </nav>
    </div>
  );
}
