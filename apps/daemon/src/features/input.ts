import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { isValidCombo, isValidKeyName } from "@hyprlink/protocol";
import { createToolExecutor, type ToolExecutor } from "./tools.ts";

/**
 * Virtual pointer and keyboard adapter using ydotool (uinput) and wtype.
 *
 * Fixed executable + argv table only. Phone input never influences argv
 * beyond validated values (bounded deltas, enum buttons, allowlisted keys).
 *
 * ydotool 1.0.x syntax (see `ydotool mousemove --help` / man page):
 *   mousemove -x <dx> -y <dy>          relative move
 *   mousemove -w -x <dx> -y <dy>       wheel
 *   click 0xC0 | 0xC1                  left/right click (down+up)
 *   click 0x40 | 0x41                  left/right down
 *   click 0x80 | 0x81                  left/right up
 *   key <code>:1 <code>:0 ...          numeric Linux keycodes only
 *   type <text>
 *
 * ydotool needs the ydotoold daemon socket; the binary alone is NOT a
 * working backend. Availability therefore requires binary + socket.
 * wtype (when installed) is preferred for text typing only.
 */

export interface PointerBackend {
  name: "ydotool" | "none";
  available: boolean;
}

export interface KeyboardBackend {
  name: "wtype" | "ydotool" | "none";
  available: boolean;
}

export interface InputBackendState {
  pointer: PointerBackend;
  keyboard: KeyboardBackend;
}

export interface InputAdapterOptions {
  /** Injectable ydotoold socket existence check (tests). */
  socketExists?: (path: string) => boolean;
}

/** Linux KEY_* codes for the allowlisted key names (input-event-codes.h). */
const KEY_CODES: Record<string, number> = {
  "1": 2, "2": 3, "3": 4, "4": 5, "5": 6, "6": 7, "7": 8, "8": 9, "9": 10, "0": 11,
  a: 30, b: 48, c: 46, d: 32, e: 18, f: 33, g: 34, h: 35, i: 23, j: 36, k: 37,
  l: 38, m: 50, n: 49, o: 24, p: 25, q: 16, r: 19, s: 31, t: 20, u: 22, v: 47,
  w: 17, x: 45, y: 21, z: 44,
  space: 57, enter: 28, return: 28, tab: 15, escape: 1, backspace: 14,
  delete: 111, insert: 110, up: 103, down: 108, left: 105, right: 106,
  home: 102, end: 107, pageup: 104, pagedown: 109,
  f1: 59, f2: 60, f3: 61, f4: 62, f5: 63, f6: 64, f7: 65, f8: 66, f9: 67,
  f10: 68, f11: 87, f12: 88,
};

const MODIFIER_CODES: Record<string, number> = {
  ctrl: 29, // KEY_LEFTCTRL
  shift: 42, // KEY_LEFTSHIFT
  alt: 56, // KEY_LEFTALT
  super: 125, // KEY_LEFTMETA
};

const BUTTON_DOWN: Record<"left" | "right", string> = { left: "0x40", right: "0x41" };
const BUTTON_UP: Record<"left" | "right", string> = { left: "0x80", right: "0x81" };
const BUTTON_CLICK: Record<"left" | "right", string> = { left: "0xC0", right: "0xC1" };

/** Default ydotoold socket location (mirrors the ydotool client). */
export function defaultYdotoolSocket(): string {
  const fromEnv = process.env["YDOTOOL_SOCKET"];
  if (fromEnv !== undefined && fromEnv !== "") return fromEnv;
  const runtime = process.env["XDG_RUNTIME_DIR"];
  if (runtime !== undefined && runtime !== "") return join(runtime, ".ydotool_socket");
  return join(homedir(), ".ydotool_socket");
}

export class InputAdapter {
  readonly #executor: ToolExecutor;
  readonly #socketPath: string;
  readonly #socketExists: (path: string) => boolean;
  #emergencyDisabled = false;
  /** Buttons currently held down (drag / pointerDown), released on disable. */
  readonly #pressed = new Set<"left" | "right">();

  constructor(executor?: ToolExecutor, options: InputAdapterOptions = {}) {
    this.#executor = executor ?? createToolExecutor();
    this.#socketPath = defaultYdotoolSocket();
    this.#socketExists = options.socketExists ?? existsSync;
  }

  /** ydotool binary present AND ydotoold socket present. */
  ydotoolAvailable(): boolean {
    return this.#executor.available("ydotool") && this.#socketExists(this.#socketPath);
  }

  /** Detect available input backends honestly. */
  detectBackends(): InputBackendState {
    const ydotool = this.ydotoolAvailable();
    const wtype = this.#executor.available("wtype");
    return {
      pointer: { name: ydotool ? "ydotool" : "none", available: ydotool },
      keyboard: {
        name: wtype ? "wtype" : ydotool ? "ydotool" : "none",
        available: wtype || ydotool,
      },
    };
  }

  pointerAvailable(): boolean {
    return this.ydotoolAvailable();
  }

  keyboardAvailable(): boolean {
    return this.#executor.available("wtype") || this.ydotoolAvailable();
  }

  /**
   * Emergency disable: refuse all further input and release any held
   * button immediately (best-effort, fire-and-forget).
   */
  emergencyDisable(): void {
    this.#emergencyDisabled = true;
    for (const button of [...this.#pressed]) {
      this.#pressed.delete(button);
      void this.#executor.execute(["ydotool", "click", BUTTON_UP[button]]).catch(() => {});
    }
  }

  reenable(): void {
    this.#emergencyDisabled = false;
  }

  isEmergencyDisabled(): boolean {
    return this.#emergencyDisabled;
  }

  isPermitted(): boolean {
    return !this.#emergencyDisabled && (this.pointerAvailable() || this.keyboardAvailable());
  }

  // ----- Pointer operations -----

  async pointerMove(dx: number, dy: number): Promise<void> {
    this.#checkPermitted();
    this.#requireYdotool("pointer movement");
    await this.#mustRun(["ydotool", "mousemove", "-x", dx.toString(), "-y", dy.toString()]);
  }

  async pointerClick(button: "left" | "right"): Promise<void> {
    this.#checkPermitted();
    this.#requireYdotool("pointer click");
    await this.#mustRun(["ydotool", "click", BUTTON_CLICK[button]]);
  }

  async pointerDown(button: "left" | "right"): Promise<void> {
    this.#checkPermitted();
    this.#requireYdotool("pointer down");
    await this.#mustRun(["ydotool", "click", BUTTON_DOWN[button]]);
    this.#pressed.add(button);
  }

  async pointerUp(button: "left" | "right"): Promise<void> {
    this.#checkPermitted();
    this.#requireYdotool("pointer up");
    await this.#mustRun(["ydotool", "click", BUTTON_UP[button]]);
    this.#pressed.delete(button);
  }

  async scroll(direction: "up" | "down" | "left" | "right", amount: number): Promise<void> {
    this.#checkPermitted();
    this.#requireYdotool("scrolling");
    const x = direction === "left" ? -amount : direction === "right" ? amount : 0;
    const y = direction === "up" ? -amount : direction === "down" ? amount : 0;
    await this.#mustRun(["ydotool", "mousemove", "-w", "-x", x.toString(), "-y", y.toString()]);
  }

  async dragStart(button: "left" | "right"): Promise<void> {
    this.#checkPermitted();
    this.#requireYdotool("drag start");
    await this.#mustRun(["ydotool", "click", BUTTON_DOWN[button]]);
    this.#pressed.add(button);
  }

  async dragMove(dx: number, dy: number): Promise<void> {
    this.#checkPermitted();
    this.#requireYdotool("drag move");
    await this.#mustRun(["ydotool", "mousemove", "-x", dx.toString(), "-y", dy.toString()]);
  }

  async dragEnd(button: "left" | "right"): Promise<void> {
    this.#checkPermitted();
    this.#requireYdotool("drag end");
    await this.#mustRun(["ydotool", "click", BUTTON_UP[button]]);
    this.#pressed.delete(button);
  }

  // ----- Keyboard operations -----

  async keyboardType(text: string): Promise<void> {
    this.#checkPermitted();
    if (text.length > 512) throw new Error("text exceeds 512 character limit");
    // Reject control characters except tab/newline: they cannot be typed
    // meaningfully and some (ESC sequences) are injection-shaped.
    if (/[\u0000-\u0008\u000b-\u001f\u007f]/.test(text)) {
      throw new Error("text contains control characters");
    }
    if (this.#executor.available("wtype")) {
      await this.#mustRun(["wtype", "--", text]);
    } else if (this.ydotoolAvailable()) {
      await this.#mustRun(["ydotool", "type", text]);
    } else {
      throw new Error("neither wtype nor ydotoold available; text input unavailable");
    }
  }

  async keyboardKey(key: string): Promise<void> {
    this.#checkPermitted();
    this.#requireYdotool("key press");
    if (!isValidKeyName(key)) throw new Error(`invalid key name: ${key}`);
    const sequence = keySequenceForKey(key);
    await this.#mustRun(["ydotool", "key", ...sequence]);
  }

  async keyboardCombo(combo: string): Promise<void> {
    this.#checkPermitted();
    this.#requireYdotool("key combination");
    if (!isValidCombo(combo)) throw new Error(`invalid key combination: ${combo}`);
    const tokens = combo.split("+").map((t) => t.trim().toLowerCase());
    const modifiers = tokens.filter((t) => t in MODIFIER_CODES);
    const keys = tokens.filter((t) => !(t in MODIFIER_CODES));
    if (keys.length !== 1 || modifiers.length === 0) {
      throw new Error(`invalid key combination: ${combo}`);
    }
    const keyCode = KEY_CODES[keys[0]!];
    if (keyCode === undefined) throw new Error(`invalid key in combination: ${keys[0]}`);
    const sequence: string[] = [];
    for (const mod of modifiers) sequence.push(`${MODIFIER_CODES[mod]!}:1`);
    sequence.push(`${keyCode}:1`, `${keyCode}:0`);
    for (const mod of [...modifiers].reverse()) sequence.push(`${MODIFIER_CODES[mod]!}:0`);
    await this.#mustRun(["ydotool", "key", ...sequence]);
  }

  #checkPermitted(): void {
    if (this.#emergencyDisabled) {
      throw new Error("remote input is emergency-disabled");
    }
  }

  #requireYdotool(what: string): void {
    if (!this.ydotoolAvailable()) {
      throw new Error(
        `ydotoold not available (binary and socket required); ${what} unavailable`,
      );
    }
  }

  async #mustRun(command: string[]): Promise<void> {
    const result = await this.#executor.execute(command);
    if (!result.ok) {
      throw new Error(
        `${command[0]} ${command[1] ?? ""} failed (exit ${result.exitCode ?? "unknown"}): ${result.stderr.trim().slice(0, 200)}`,
      );
    }
  }
}

/** ydotool key sequence (down/up pairs) for one allowlisted key name. */
export function keySequenceForKey(key: string): string[] {
  const isUppercaseLetter = /^[A-Z]$/.test(key);
  const lower = key.toLowerCase();
  const code = KEY_CODES[lower];
  if (code === undefined) throw new Error(`invalid key name: ${key}`);
  if (isUppercaseLetter) {
    return [`${MODIFIER_CODES["shift"]!}:1`, `${code}:1`, `${code}:0`, `${MODIFIER_CODES["shift"]!}:0`];
  }
  return [`${code}:1`, `${code}:0`];
}
