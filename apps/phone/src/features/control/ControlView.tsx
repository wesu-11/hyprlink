import { useCallback, useEffect, useState } from "react";
import type {
  DesktopActionRequest,
  DesktopActionResult,
  PhoneCapabilities,
  PresenterTimer,
} from "@hyprlink/protocol";
import type { PhoneApi } from "../../lib/api.ts";
import { ApiError } from "../../lib/api.ts";

export interface ControlViewProps {
  api: PhoneApi;
  capabilities: PhoneCapabilities | null;
  presenter: PresenterTimer | null;
  canAct: boolean;
  canPower: boolean;
}

interface SinkView {
  index: number;
  name: string;
  isDefault: boolean;
  volume: number | null;
}

interface DisplayView {
  builtinBrightness: number | null;
  externalMonitors: Array<{ id: string; brightness: number | null; supportsDdc: boolean }>;
  nightLight: { enabled: boolean };
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function formatElapsed(ms: number): string {
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export function ControlView({ api, capabilities, presenter, canAct, canPower }: ControlViewProps) {
  const [volume, setVolume] = useState<number | null>(null);
  const [sinks, setSinks] = useState<SinkView[]>([]);
  const [micMuted, setMicMuted] = useState<boolean | null>(null);
  const [display, setDisplay] = useState<DisplayView | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [pendingPower, setPendingPower] = useState<"restart" | "shutdown" | null>(null);
  const [nowTick, setNowTick] = useState(0);

  useEffect(() => {
    if (presenter?.state !== "running") return;
    const timer = setInterval(() => setNowTick(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [presenter?.state]);

  const run = useCallback(
    async (request: DesktopActionRequest): Promise<DesktopActionResult | null> => {
      setMessage(null);
      try {
        return await api.action(request);
      } catch (error) {
        setMessage(error instanceof ApiError ? `${error.code}: ${error.message}` : String(error));
        return null;
      }
    },
    [api],
  );

  const refresh = useCallback(async () => {
    if (!canAct) return;
    const [vol, disp, mic] = await Promise.all([
      run({ action: "audio.getVolume", args: {} }),
      run({ action: "display.getBrightness", args: {} }),
      run({ action: "audio.getMicrophone", args: {} }),
    ]);
    const volData = asRecord(vol?.data);
    if (volData) {
      setVolume(typeof volData.volume === "number" ? volData.volume : null);
      if (Array.isArray(volData.sinks)) setSinks(volData.sinks as SinkView[]);
    }
    const dispData = asRecord(disp?.data);
    if (dispData) setDisplay(dispData as unknown as DisplayView);
    const micData = asRecord(mic?.data);
    if (micData) setMicMuted(typeof micData.muted === "boolean" ? micData.muted : null);
  }, [canAct, run]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const powerClicked = async (action: "lock" | "suspend" | "restart" | "shutdown") => {
    if ((action === "restart" || action === "shutdown") && pendingPower !== action) {
      setPendingPower(action);
      setMessage(
        `${action === "restart" ? "Restarting" : "Shutting down"} will terminate the connection. Tap again to confirm.`,
      );
      return;
    }
    setPendingPower(null);
    const confirm = action === "restart" || action === "shutdown";
    const result = await run({ action: "power.action", args: confirm ? { action, confirm: true } : { action } });
    if (result?.confirmRequired) {
      setPendingPower(action as "restart" | "shutdown");
      setMessage(result.warning ?? "Confirmation required — the connection will terminate.");
    }
  };

  const elapsedMs = presenter === null ? 0 : presenter.elapsedMs + (presenter.state === "running" ? Math.max(0, nowTick - (presenter.startTimeMs ?? nowTick)) : 0);
  const advertised = new Set(capabilities?.desktopActions ?? []);

  return (
    <div className="stack-lg">
      <header>
        <h1>Control</h1>
        <p className="hint">Audio, display, power and presenter — executed by the desktop daemon.</p>
      </header>
      {message !== null ? (
        <div className="banner error-banner" role="alert">
          {message}
        </div>
      ) : null}

      {!canAct ? (
        <p className="hint">
          This phone is view-only. Grant “desktop actions” in the HyprLink dashboard to use
          audio and display controls.
        </p>
      ) : (
        <>
          <section className="card stack-sm" aria-label="Audio">
            <h2 className="card-title">Audio</h2>
            <div className="row">
              <span>Volume: {volume === null ? "unknown" : `${volume}%`}</span>
              <button type="button" className="button small" disabled={!advertised.has("audio.setVolume")} onClick={() => void run({ action: "audio.setVolume", args: { value: Math.max(0, (volume ?? 0) - 5) } }).then(() => void refresh())}>
                −5%
              </button>
              <button type="button" className="button small" disabled={!advertised.has("audio.setVolume")} onClick={() => void run({ action: "audio.setVolume", args: { value: Math.min(100, (volume ?? 0) + 5) } }).then(() => void refresh())}>
                +5%
              </button>
            </div>
            <div className="row">
              <span>Microphone: {micMuted === null ? "unknown" : micMuted ? "muted" : "live"}</span>
              <button
                type="button"
                className="button small"
                disabled={!advertised.has("audio.setMicrophoneMuted")}
                onClick={() => void run({ action: "audio.setMicrophoneMuted", args: { muted: !(micMuted ?? false) } }).then(() => void refresh())}
              >
                {micMuted ? "Unmute" : "Mute"}
              </button>
            </div>
            {sinks.length > 1 ? (
              <div className="stack-tight">
                {sinks.map((sink) => (
                  <div key={sink.index} className="row">
                    <span>
                      {sink.name}
                      {sink.isDefault ? " (default)" : ""}
                    </span>
                    {!sink.isDefault ? (
                      <button type="button" className="button small ghost" onClick={() => void run({ action: "audio.setDefaultSink", args: { sinkIndex: sink.index } }).then(() => void refresh())}>
                        Use
                      </button>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}
          </section>

          <section className="card stack-sm" aria-label="Display">
            <h2 className="card-title">Display</h2>
            <div className="row">
              <span>Brightness: {display?.builtinBrightness == null ? "unavailable" : `${display.builtinBrightness}%`}</span>
              <button type="button" className="button small" disabled={display?.builtinBrightness == null} onClick={() => void run({ action: "display.setBrightness", args: { level: Math.max(0, (display?.builtinBrightness ?? 0) - 10) } }).then(() => void refresh())}>
                −10%
              </button>
              <button type="button" className="button small" disabled={display?.builtinBrightness == null} onClick={() => void run({ action: "display.setBrightness", args: { level: Math.min(100, (display?.builtinBrightness ?? 0) + 10) } }).then(() => void refresh())}>
                +10%
              </button>
            </div>
            {(display?.externalMonitors ?? []).map((monitor) =>
              monitor.supportsDdc ? (
                <div key={monitor.id} className="row">
                  <span>
                    {monitor.id}: {monitor.brightness === null ? "unknown" : `${monitor.brightness}%`}
                  </span>
                  <button type="button" className="button small" onClick={() => void run({ action: "display.setMonitorBrightness", args: { monitorId: monitor.id, level: Math.max(0, (monitor.brightness ?? 0) - 10) } }).then(() => void refresh())}>
                    −10%
                  </button>
                  <button type="button" className="button small" onClick={() => void run({ action: "display.setMonitorBrightness", args: { monitorId: monitor.id, level: Math.min(100, (monitor.brightness ?? 0) + 10) } }).then(() => void refresh())}>
                    +10%
                  </button>
                </div>
              ) : (
                <p key={monitor.id} className="hint">
                  {monitor.id}: no DDC/CI control (laptop panel or unsupported).
                </p>
              ),
            )}
            <div className="row">
              <span>Night light: {display?.nightLight.enabled ? "on" : "off"}</span>
              <button
                type="button"
                className="button small"
                onClick={() => void run({ action: "display.setNightLight", args: { enabled: !(display?.nightLight.enabled ?? false) } }).then(() => void refresh())}
              >
                {display?.nightLight.enabled ? "Turn off" : "Turn on"}
              </button>
            </div>
            <p className="hint">Night light needs hyprsunset on the desktop; if it is missing the daemon will say so.</p>
          </section>
        </>
      )}

      <section className="card stack-sm" aria-label="Presenter">
        <h2 className="card-title">Presenter</h2>
        <p>
          {formatElapsed(elapsedMs)} · {presenter?.state ?? "—"}
        </p>
        <div className="row">
          <button type="button" className="button small" disabled={!canAct} onClick={() => void run({ action: "presenter.start", args: {} })}>
            Start
          </button>
          <button type="button" className="button small" disabled={!canAct} onClick={() => void run({ action: "presenter.pause", args: {} })}>
            Pause
          </button>
          <button type="button" className="button small ghost" disabled={!canAct} onClick={() => void run({ action: "presenter.reset", args: {} })}>
            Reset
          </button>
        </div>
      </section>

      <section className="card stack-sm" aria-label="Power">
        <h2 className="card-title">Power</h2>
        {!canPower ? (
          <p className="hint">Power actions require the separate “power” permission for this phone.</p>
        ) : (
          <>
            <p className="hint">Restart and shutdown terminate the connection and need a second tap to confirm.</p>
            <div className="row">
              <button type="button" className="button small" onClick={() => void powerClicked("lock")}>
                Lock
              </button>
              <button type="button" className="button small" onClick={() => void powerClicked("suspend")}>
                Suspend
              </button>
            </div>
            <div className="row">
              <button type="button" className="button small" onClick={() => void powerClicked("restart")}>
                {pendingPower === "restart" ? "Confirm restart" : "Restart"}
              </button>
              <button type="button" className="button small" onClick={() => void powerClicked("shutdown")}>
                {pendingPower === "shutdown" ? "Confirm shutdown" : "Shutdown"}
              </button>
            </div>
          </>
        )}
      </section>
    </div>
  );
}
