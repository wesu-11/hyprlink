import { useRef, useState } from "react";
import type { DesktopActionRequest } from "@hyprlink/protocol";
import { COMBO_NAMES } from "@hyprlink/protocol";
import type { PhoneApi } from "../../lib/api.ts";
import { ApiError } from "../../lib/api.ts";

export interface InputViewProps {
  api: PhoneApi;
  canInput: boolean;
}

const KEYS = [
  "escape", "tab", "backspace", "enter",
  "up", "down", "left", "right",
  "home", "end", "pageup", "pagedown",
  "f1", "f2", "f3", "f4", "f5", "f6", "f7", "f8", "f9", "f10", "f11", "f12",
  "space", "delete", "insert",
] as const;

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
  const lastPos = useRef<{ x: number; y: number } | null>(null);
  const pending = useRef<{ dx: number; dy: number }>( { dx: 0, dy: 0 });
  const lastSent = useRef(0);

  const run = async (request: DesktopActionRequest): Promise<void> => {
    setMessage(null);
    try {
      await api.action(request);
    } catch (error) {
      setMessage(error instanceof ApiError ? `${error.code}: ${error.message}` : String(error));
    }
  };

  const flushMove = (drag: boolean): void => {
    const { dx, dy } = pending.current;
    pending.current = { dx: 0, dy: 0 };
    if (dx === 0 && dy === 0) return;
    void run(
      drag
        ? { action: "input.dragMove", args: { dx: clampDelta(dx), dy: clampDelta(dy) } }
        : { action: "input.pointerMove", args: { dx: clampDelta(dx), dy: clampDelta(dy) } },
    );
  };

  const onPointerMove = (event: React.PointerEvent<HTMLDivElement>): void => {
    if (!canInput) return;
    const last = lastPos.current;
    lastPos.current = { x: event.clientX, y: event.clientY };
    if (last === null) return;
    // Touchpad-style relative movement; scale for finger travel.
    pending.current.dx += (event.clientX - last.x) * 2;
    pending.current.dy += (event.clientY - last.y) * 2;
    const now = Date.now();
    if (now - lastSent.current >= 50) {
      lastSent.current = now;
      flushMove(dragging);
    }
  };

  const endPointer = (): void => {
    flushMove(dragging);
    lastPos.current = null;
  };

  const toggleDrag = async (): Promise<void> => {
    if (dragging) {
      setDragging(false);
      await run({ action: "input.dragEnd", args: { button: "left" } });
    } else {
      setDragging(true);
      await run({ action: "input.dragStart", args: { button: "left" } });
    }
  };

  return (
    <div className="stack-lg">
      <header>
        <h1>Input</h1>
        <p className="hint">
          Touchpad, clicks, scrolling and keyboard via ydotool/wtype on the desktop.
        </p>
      </header>
      {message !== null ? (
        <div className="banner error-banner" role="alert">
          {message}
        </div>
      ) : null}

      {!canInput ? (
        <p className="hint">
          Remote input is off for this phone. It needs the separate “input” permission and must
          be enabled on the desktop (Controls → Remote input). It is disabled by default.
        </p>
      ) : (
        <>
          <section className="card stack-sm" aria-label="Touchpad">
            <h2 className="card-title">Touchpad</h2>
            <div
              className="touchpad"
              role="application"
              aria-label="Touchpad: drag to move the desktop cursor"
              style={{ touchAction: "none" }}
              onPointerDown={(event) => {
                lastPos.current = { x: event.clientX, y: event.clientY };
                (event.target as HTMLElement).setPointerCapture(event.pointerId);
              }}
              onPointerMove={onPointerMove}
              onPointerUp={endPointer}
              onPointerCancel={endPointer}
            >
              <span className="hint">Drag here to move · release to stop</span>
            </div>
            <div className="row">
              <button type="button" className="button small" onClick={() => void run({ action: "input.pointerClick", args: { button: "left" } })}>
                Left click
              </button>
              <button type="button" className="button small" onClick={() => void run({ action: "input.pointerClick", args: { button: "right" } })}>
                Right click
              </button>
              <button
                type="button"
                className={dragging ? "button small" : "button small ghost"}
                aria-pressed={dragging}
                onClick={() => void toggleDrag()}
              >
                {dragging ? "End drag" : "Drag"}
              </button>
            </div>
            <div className="row">
              <button type="button" className="button small ghost" onClick={() => void run({ action: "input.scroll", args: { direction: "up", amount: 3 } })}>
                Scroll up
              </button>
              <button type="button" className="button small ghost" onClick={() => void run({ action: "input.scroll", args: { direction: "down", amount: 3 } })}>
                Scroll down
              </button>
              <button type="button" className="button small ghost" onClick={() => void run({ action: "input.scroll", args: { direction: "left", amount: 3 } })}>
                Left
              </button>
              <button type="button" className="button small ghost" onClick={() => void run({ action: "input.scroll", args: { direction: "right", amount: 3 } })}>
                Right
              </button>
            </div>
            <p className="hint">
              Tap-to-click on a screen preview arrives with screen preview (next phase); it is not
              faked here.
            </p>
          </section>

          <section className="card stack-sm" aria-label="Keyboard">
            <h2 className="card-title">Keyboard</h2>
            <label className="field">
              <span>Text to type</span>
              <input
                value={text}
                maxLength={512}
                onChange={(event) => setText(event.target.value)}
                placeholder="Type on the desktop…"
                autoComplete="off"
              />
            </label>
            <button
              type="button"
              className="button"
              disabled={text.length === 0}
              onClick={() => void run({ action: "input.keyboardType", args: { text } })}
            >
              Type text
            </button>
            <div className="key-grid">
              {KEYS.map((key) => (
                <button
                  key={key}
                  type="button"
                  className="button small ghost"
                  onClick={() => void run({ action: "input.keyboardKey", args: { key } })}
                >
                  {key}
                </button>
              ))}
            </div>
            <h3>Shortcuts</h3>
            <div className="key-grid">
              {[...COMBO_NAMES].map((combo) => (
                <button
                  key={combo}
                  type="button"
                  className="button small ghost"
                  onClick={() => void run({ action: "input.keyboardCombo", args: { combo } })}
                >
                  {combo}
                </button>
              ))}
            </div>
          </section>
        </>
      )}
    </div>
  );
}
