import { useEffect, useRef, useState } from "react";
import type { DesktopActionRequest } from "@hyprlink/protocol";
import { COMBO_NAMES } from "@hyprlink/protocol";
import type { PhoneApi } from "../../lib/api.ts";
import { ApiError } from "../../lib/api.ts";

export interface InputViewProps {
  api: PhoneApi;
  canInput: boolean;
}

const MAIN = [["escape","Esc"],["tab","Tab"],["backspace","⌫"],["enter","⏎"]] as const;
const ARROWS = [["up","↑"],["left","←"],["down","↓"],["right","→"]] as const;
const MORE = ["space","delete","insert","home","end","pageup","pagedown","f1","f2","f3","f4","f5","f6","f7","f8","f9","f10","f11","f12"] as const;

function clampDelta(value: number): number {
  return Math.max(-500, Math.min(500, Math.round(value)));
}

/**
 * Remote pointer + keyboard surface.
 *
 * Pointer movement is relative (touchpad style). Tap-to-click from a screen
 * preview is a Phase 5 feature and is intentionally not offered here: this
 * view has no preview to map taps onto, and the daemon keeps tap-to-click
 * unavailable until preview and input are both enabled.
 */
export function InputView({ api, canInput }: InputViewProps) {
  const [message, setMessage] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const [text, setText] = useState("");
  const points = useRef(new Map<number, { x: number; y: number }>());
  const g = useRef({ at: 0, fingers: 0, travel: 0, drag: false, mx: 0, my: 0, sx: 0, sy: 0 });
  const hold = useRef<ReturnType<typeof setTimeout>>(undefined);
  const queue = useRef<Promise<void>>(Promise.resolve());
  const busy = useRef(false);

  const run = async (request: DesktopActionRequest): Promise<void> => {
    try {
      await api.action(request);
      setMessage(null);
    } catch (error) {
      setMessage(error instanceof ApiError ? `${error.code}: ${error.message}` : String(error));
    }
  };
  // Keeps press, move and release in order on the wire.
  const send = (request: DesktopActionRequest) =>
    (queue.current = queue.current.then(() => run(request)));

  const flush = (force = false): void => {
    const { mx, my, drag } = g.current;
    if ((busy.current && !force) || (Math.round(mx) === 0 && Math.round(my) === 0)) return;
    g.current.mx = g.current.my = 0;
    busy.current = true;
    const args = { dx: clampDelta(mx), dy: clampDelta(my) };
    void send(drag ? { action: "input.dragMove", args } : { action: "input.pointerMove", args }).then(
      () => setTimeout(() => { busy.current = false; flush(); }, 40),
    );
  };

  const release = (): void => {
    clearTimeout(hold.current);
    flush(true);
    if (g.current.drag) {
      g.current.drag = false;
      setDragging(false);
      void send({ action: "input.dragEnd", args: { button: "left" } });
    }
  };
  // Never leave the desktop button held when leaving this tab.
  useEffect(() => () => release(), []);

  const down = (e: React.PointerEvent<HTMLDivElement>): void => {
    e.currentTarget.setPointerCapture(e.pointerId);
    points.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (points.current.size > 1) {
      clearTimeout(hold.current);
      g.current.fingers = points.current.size;
      return;
    }
    Object.assign(g.current, { at: Date.now(), fingers: 1, travel: 0, mx: 0, my: 0, sx: 0, sy: 0 });
    hold.current = setTimeout(() => {
      if (g.current.fingers !== 1 || g.current.travel > 8) return;
      g.current.drag = true;
      setDragging(true);
      navigator.vibrate?.(20);
      void send({ action: "input.dragStart", args: { button: "left" } });
    }, 400);
  };

  const move = (e: React.PointerEvent): void => {
    const last = points.current.get(e.pointerId);
    if (!last) return;
    const dx = e.clientX - last.x;
    const dy = e.clientY - last.y;
    points.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const s = g.current;
    s.travel += Math.hypot(dx, dy);
    if (s.fingers === 1) {
      s.mx += dx * 2;
      s.my += dy * 2;
      flush();
      return;
    }
    s.sx += dx / points.current.size;
    s.sy += dy / points.current.size;
    if (Math.abs(s.sy) >= 24) {
      void send({ action: "input.scroll", args: { direction: s.sy < 0 ? "down" : "up", amount: 1 } });
      s.sx = s.sy = 0;
    } else if (Math.abs(s.sx) >= 24) {
      void send({ action: "input.scroll", args: { direction: s.sx < 0 ? "right" : "left", amount: 1 } });
      s.sx = s.sy = 0;
    }
  };

  const up = (e: React.PointerEvent, cancelled = false): void => {
    if (!points.current.delete(e.pointerId) || points.current.size > 0) return;
    const s = g.current;
    if (!cancelled && !s.drag && s.travel < 10 * s.fingers && Date.now() - s.at < 300) {
      s.mx = s.my = 0;
      void send({ action: "input.pointerClick", args: { button: s.fingers > 1 ? "right" : "left" } });
    }
    release();
  };

  const key = ([k, label]: readonly [(typeof MAIN | typeof ARROWS)[number][0], string]) => (
    <button key={k} type="button" className={`key k-${k}`} aria-label={k} onClick={() => void send({ action: "input.keyboardKey", args: { key: k } })}>
      {label}
    </button>
  );

  return (
    <div className="stack">
      <h1>Input</h1>
      {message !== null ? <div className="banner error-banner" role="alert">{message}</div> : null}
      {!canInput ? (
        <p className="hint">Remote input is off. Enable it on the desktop under Controls → Remote input.</p>
      ) : (
        <>
          <div
            className={dragging ? "touchpad dragging" : "touchpad"}
            role="application"
            aria-label="Touchpad"
            onPointerDown={down}
            onPointerMove={move}
            onPointerUp={(e) => up(e)}
            onPointerCancel={(e) => up(e, true)}
            onContextMenu={(e) => e.preventDefault()}
          >
            <p>{dragging ? "Dragging, lift to drop" : "Tap to click, two fingers to right-click or scroll, hold to drag"}</p>
          </div>

          <form
            className="typebar"
            onSubmit={(e) => {
              e.preventDefault();
              if (!text) return;
              void send({ action: "input.keyboardType", args: { text } });
              setText("");
            }}
          >
            <input value={text} maxLength={512} onChange={(e) => setText(e.target.value)} placeholder="Type on your desktop" aria-label="Text to type" autoComplete="off" enterKeyHint="send" />
            <button type="submit" disabled={!text} aria-label="Send text">↑</button>
          </form>

          <div className="keys-main">{MAIN.map(key)}</div>
          <div className="arrows">{ARROWS.map(key)}</div>

          <div className="chips">
            {[...COMBO_NAMES].map((combo) => (
              <button key={combo} type="button" className="key" onClick={() => void send({ action: "input.keyboardCombo", args: { combo } })}>
                {combo.split("+").map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ")}
              </button>
            ))}
          </div>

          <details>
            <summary>More keys</summary>
            <div className="chips">
              {MORE.map((k) => (
                <button key={k} type="button" className="key" onClick={() => void send({ action: "input.keyboardKey", args: { key: k } })}>{k}</button>
              ))}
            </div>
          </details>
        </>
      )}
    </div>
  );
}
