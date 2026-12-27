import { z } from "zod";

/**
 * Phase 4 — desktop controls, remote input and presenter mode.
 *
 * Every action name is a closed enum. Arguments are validated by the schema
 * registered for that exact action name; there is no free-form command
 * string. The daemon maps each action to a fixed executable + argv table;
 * phone input can never influence the argv.
 */

// ----- fixed action enums -----

export const Phase4ActionNames = [
  // audio (wpctl)
  "audio.getVolume",
  "audio.setVolume",
  "audio.listSinks",
  "audio.setDefaultSink",
  "audio.getMicrophone",
  "audio.setMicrophoneMuted",
  // display (brightnessctl, ddcutil, hyprctl/hyprsunset)
  "display.getBrightness",
  "display.setBrightness",
  "display.setMonitorBrightness",
  "display.setNightLight",
  "display.getNightLight",
  "display.listScenes",
  "display.listPreferences",
  // power dock (fixed executable + argv; restart/shutdown need confirm)
  "power.action",
  // remote input (ydotool / wtype; opt-in and permission-gated)
  "input.pointerMove",
  "input.pointerClick",
  "input.pointerDown",
  "input.pointerUp",
  "input.scroll",
  "input.dragStart",
  "input.dragMove",
  "input.dragEnd",
  "input.keyboardType",
  "input.keyboardKey",
  "input.keyboardCombo",
  // presenter mode (daemon-owned timer state)
  "presenter.start",
  "presenter.pause",
  "presenter.reset",
  // input enablement / emergency disable (local desktop control)
  "input.setEnabled",
  "input.emergencyDisable",
] as const;

export const Phase4ActionNameSchema = z.enum(Phase4ActionNames);
export type Phase4ActionName = z.infer<typeof Phase4ActionNameSchema>;

// Actions that require the per-device `power` grant.
export const POWER_ACTIONS: readonly Phase4ActionName[] = ["power.action"];
// Actions that require the per-device `input` grant (remote input is opt-in
// and disabled by default).
export const INPUT_ACTIONS: readonly Phase4ActionName[] = [
  "input.pointerMove",
  "input.pointerClick",
  "input.pointerDown",
  "input.pointerUp",
  "input.scroll",
  "input.dragStart",
  "input.dragMove",
  "input.dragEnd",
  "input.keyboardType",
  "input.keyboardKey",
  "input.keyboardCombo",
];

// ----- argument schemas (strict, bounded) -----

const VolumeArgsSchema = z
  .object({ value: z.number().int().min(0).max(100) })
  .strict();

const SetDefaultSinkArgsSchema = z
  .object({ sinkIndex: z.number().int().min(0).max(100000) })
  .strict();

const SetMicrophoneMutedArgsSchema = z
  .object({ muted: z.boolean() })
  .strict();

const BrightnessArgsSchema = z
  .object({ level: z.number().int().min(0).max(100) })
  .strict();

const MonitorBrightnessArgsSchema = z
  .object({
    monitorId: z.string().regex(/^DDC-\d+$/),
    level: z.number().int().min(0).max(100),
  })
  .strict();

const PointerMoveArgsSchema = z
  .object({
    dx: z.number().int().min(-500).max(500),
    dy: z.number().int().min(-500).max(500),
  })
  .strict();

const ButtonArgsSchema = z.object({
  button: z.enum(["left", "right"]),
}).strict();

const ScrollArgsSchema = z
  .object({
    direction: z.enum(["up", "down", "left", "right"]),
    amount: z.number().int().min(1).max(64),
  })
  .strict();

const DragStartArgsSchema = ButtonArgsSchema;
const DragMoveArgsSchema = PointerMoveArgsSchema;
const DragEndArgsSchema = ButtonArgsSchema;

const KeyboardTextArgsSchema = z
  .object({ text: z.string().min(1).max(512) })
  .strict();

const KeyboardKeyArgsSchema = z
  .object({ key: z.string().min(1).max(64) })
  .strict();

const KeyboardComboArgsSchema = z
  .object({ combo: z.string().min(1).max(128) })
  .strict();

const PowerActionArgsSchema = z
  .object({
    action: z.enum(["lock", "suspend", "restart", "shutdown"]),
    confirm: z.boolean().optional(),
  })
  .strict();

const SetEnabledArgsSchema = z
  .object({ enabled: z.boolean() })
  .strict();

/** Argument schemas keyed by fixed action name. */
export const Phase4ArgSchemas: Record<Phase4ActionName, z.ZodType> = {
  "audio.getVolume": z.object({}).strict(),
  "audio.setVolume": VolumeArgsSchema,
  "audio.listSinks": z.object({}).strict(),
  "audio.setDefaultSink": SetDefaultSinkArgsSchema,
  "audio.getMicrophone": z.object({}).strict(),
  "audio.setMicrophoneMuted": SetMicrophoneMutedArgsSchema,
  "display.getBrightness": z.object({}).strict(),
  "display.setBrightness": BrightnessArgsSchema,
  "display.setMonitorBrightness": MonitorBrightnessArgsSchema,
  "display.setNightLight": z.object({ enabled: z.boolean() }).strict(),
  "display.getNightLight": z.object({}).strict(),
  "display.listScenes": z.object({}).strict(),
  "display.listPreferences": z.object({}).strict(),
  "power.action": PowerActionArgsSchema,
  "input.pointerMove": PointerMoveArgsSchema,
  "input.pointerClick": ButtonArgsSchema,
  "input.pointerDown": ButtonArgsSchema,
  "input.pointerUp": ButtonArgsSchema,
  "input.scroll": ScrollArgsSchema,
  "input.dragStart": DragStartArgsSchema,
  "input.dragMove": DragMoveArgsSchema,
  "input.dragEnd": DragEndArgsSchema,
  "input.keyboardType": KeyboardTextArgsSchema,
  "input.keyboardKey": KeyboardKeyArgsSchema,
  "input.keyboardCombo": KeyboardComboArgsSchema,
  "presenter.start": z.object({}).strict(),
  "presenter.pause": z.object({}).strict(),
  "presenter.reset": z.object({}).strict(),
  "input.setEnabled": SetEnabledArgsSchema,
  "input.emergencyDisable": z.object({}).strict(),
};

// ----- key / combo validation (fixed allowlists) -----

const KEY_NAME_PATTERN = /^[a-zA-Z0-9_\-\. ]+$/;
const MODIFIERS = new Set(["ctrl", "shift", "alt", "super"]);

/** Key names accepted for individual key presses. */
export const KEY_NAMES: ReadonlySet<string> = new Set([
  ...[..."abcdefghijklmnopqrstuvwxyz"].map((c) => c),
  ...[..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((c) => c),
  ...[..."0123456789"].map((c) => c),
  "space", "enter", "return", "tab", "escape", "backspace", "delete", "insert",
  "up", "down", "left", "right", "home", "end", "pageup", "pagedown",
  ...Array.from({ length: 12 }, (_, i) => `f${i + 1}`),
]);

/** Predefined shortcuts, e.g. `ctrl+alt+t`. */
export const COMBO_NAMES: ReadonlySet<string> = new Set([
  "ctrl+alt+t",
  "ctrl+shift+esc",
  "alt+f4",
  "ctrl+q",
  "super+d",
  "alt+tab",
]);

function isValidToken(token: string): boolean {
  return KEY_NAMES.has(token) || MODIFIERS.has(token);
}

export function isValidKeyName(key: string): boolean {
  return KEY_NAME_PATTERN.test(key) && KEY_NAMES.has(key);
}

export function isValidCombo(combo: string): boolean {
  if (combo.length > 128) return false;
  const tokens = combo.split("+");
  if (tokens.length < 2 || tokens.length > 4) return false;
  return tokens.every((token) => isValidToken(token));
}

// ----- presenter timer (daemon-owned, shared across clients) -----

export const PresenterTimerSchema = z
  .object({
    state: z.enum(["stopped", "running", "paused"]),
    elapsedMs: z.number().int().nonnegative(),
    startTimeMs: z.number().int().nonnegative().nullable(),
    pausedAtMs: z.number().int().nonnegative().nullable(),
  })
  .strict();
export type PresenterTimer = z.infer<typeof PresenterTimerSchema>;

// ----- result shape -----

export const Phase4InvokeResultSchema = z
  .object({
    action: Phase4ActionNameSchema,
    ok: z.boolean(),
    data: z.unknown(),
  })
  .strict();
export type Phase4InvokeResult = z.infer<typeof Phase4InvokeResultSchema>;

/** Params for the local daemon IPC method `phase4.invoke`. */
export const Phase4InvokeParamsSchema = z
  .object({
    action: Phase4ActionNameSchema,
    params: z.any(),
  })

/** Params shape used by the phone `/api/v1/actions` union. */
export const Phase4PhoneActionSchemas = [
  z.object({ action: z.literal("audio.setVolume"), args: VolumeArgsSchema }).strict(),
  z.object({ action: z.literal("audio.setDefaultSink"), args: SetDefaultSinkArgsSchema }).strict(),
  z.object({ action: z.literal("audio.setMicrophoneMuted"), args: SetMicrophoneMutedArgsSchema }).strict(),
  z.object({ action: z.literal("display.setBrightness"), args: BrightnessArgsSchema }).strict(),
  z.object({
    action: z.literal("display.setMonitorBrightness"),
    args: MonitorBrightnessArgsSchema,
  }).strict(),
  z.object({ action: z.literal("display.setNightLight"), args: z.object({ enabled: z.boolean() }).strict() }).strict(),
  z.object({ action: z.literal("power.action"), args: PowerActionArgsSchema }).strict(),
  z.object({ action: z.literal("input.pointerMove"), args: PointerMoveArgsSchema }).strict(),
  z.object({ action: z.literal("input.pointerClick"), args: ButtonArgsSchema }).strict(),
  z.object({ action: z.literal("input.scroll"), args: ScrollArgsSchema }).strict(),
  z.object({ action: z.literal("input.keyboardType"), args: KeyboardTextArgsSchema }).strict(),
  z.object({ action: z.literal("input.keyboardKey"), args: KeyboardKeyArgsSchema }).strict(),
  z.object({ action: z.literal("input.keyboardCombo"), args: KeyboardComboArgsSchema }).strict(),
] as const;
