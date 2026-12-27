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

function Slider({ label, value, disabled, onSet }: { label: string; value: number | null; disabled?: boolean; onSet: (v: number) => void }) {
  const [live, setLive] = useState<number | null>(null);
  useEffect(() => setLive(value), [value]);
  const commit = () => { if (live !== null && live !== value) onSet(live); };
  return (
    <label className="slider">
      <span>{label}<b>{live === null ? "–" : `${live}%`}</b></span>
      <input type="range" min={0} max={100} value={live ?? 0} disabled={disabled || value === null}
        style={{ "--v": `${live ?? 0}%` } as React.CSSProperties}
        onChange={(e) => setLive(Number(e.target.value))} onPointerUp={commit} onKeyUp={commit} />
    </label>
  );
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
            <Slider label="Volume" value={volume} disabled={!advertised.has("audio.setVolume")} onSet={(value) => void run({ action: "audio.setVolume", args: { value } }).then(() => void refresh())} />
            <button type="button" className={micMuted ? "toggle" : "toggle on"} disabled={!advertised.has("audio.setMicrophoneMuted")} onClick={() => void run({ action: "audio.setMicrophoneMuted", args: { muted: !(micMuted ?? false) } }).then(() => void refresh())}>
              Microphone<span>{micMuted === null ? "Unknown" : micMuted ? "Muted" : "Live"}</span>
            </button>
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
            <Slider label="Brightness" value={display?.builtinBrightness ?? null} onSet={(level) => void run({ action: "display.setBrightness", args: { level } }).then(() => void refresh())} />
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
            <button type="button" className={display?.nightLight.enabled ? "toggle on" : "toggle"} onClick={() => void run({ action: "display.setNightLight", args: { enabled: !(display?.nightLight.enabled ?? false) } }).then(() => void refresh())}>
              Night light<span>{display?.nightLight.enabled ? "On" : "Off"}</span>
            </button>
          </section>
        </>
      )}

      <section className="card stack-sm" aria-label="Presenter">
        <h2 className="card-title">Presenter</h2>
        <p className="timer">{formatElapsed(elapsedMs)}</p>
        <div className="pair">
          <button type="button" className="key accent" disabled={!canAct} onClick={() => void run({ action: presenter?.state === "running" ? "presenter.pause" : "presenter.start", args: {} })}>
            {presenter?.state === "running" ? "Pause" : "Start"}
          </button>
          <button type="button" className="key" disabled={!canAct} onClick={() => void run({ action: "presenter.reset", args: {} })}>Reset</button>
        </div>
      </section>

      <section className="card stack-sm" aria-label="Power">
        <h2 className="card-title">Power</h2>
        {!canPower ? (
          <p className="hint">Power actions require the separate “power” permission for this phone.</p>
        ) : (
          <>
            <div className="pair">
              {(["lock", "suspend", "restart", "shutdown"] as const).map((a) => (
                <button key={a} type="button" className={pendingPower === a ? "key danger" : "key"} onClick={() => void powerClicked(a)}>
                  {pendingPower === a ? `Confirm ${a}` : a[0]!.toUpperCase() + a.slice(1)}
                </button>
              ))}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
