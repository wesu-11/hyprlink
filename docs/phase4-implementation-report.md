# HyprLink Phase 4 Implementation Report

**Date:** 2026-12-27 (completion pass)
**Architecture:** `docs/architecture/HyprLink-Architecture-v3.6.md` (frozen)
**Environment:** Arch Linux, Hyprland 0.57.2 (Lua config), Quickshell 0.3.2, Bun 1.4.5

Architecture v3.6 and Phases 0–3.5 are preserved. No Phase 5 features
(clipboard sync, screenshot/live preview, notifications, media, radios,
system stats) were implemented. The Rust LocalSend engine is untouched.

## Implemented features

### Desktop controls (real execution, fixed argv, no shell)

- **Audio (`wpctl`)** — `apps/daemon/src/features/audio.ts`
  - Volume get/set (`get-volume`, `set-volume <float>`), sink listing and
    default-sink selection from the `wpctl status` tree, microphone mute
    get/set (`set-mute`). Mutating calls fail loudly on non-zero exit.
  - Live-verified read-only on this machine: default sink 59 speaker @70%,
    default mic 108 @75% unmuted.
- **Display (`brightnessctl`, `ddcutil`, `hyprsunset`)** —
  `apps/daemon/src/features/display.ts`
  - Built-in brightness restricted to `-c backlight`; percent parsed from
    `brightnessctl info`. Live: `amdgpu_bl1` at 40%.
  - External monitors via `ddcutil detect` (cached 60 s, 20 s timeout) and
    `setvcp 10`. This laptop's panel is reported honestly as
    `DDC-1 supportsDdc=false` (no DDC/CI).
  - Night light via `hyprsunset`, started **detached** (it would otherwise
    block until the executor timeout); stopped with `pkill -x hyprsunset`.
    `hyprsunset` is not installed here, so the feature reports unavailable
    and the UI says why.
  - Scenes/preferences return empty with `scenesEnabled=false` (no backend).
- **Power dock (`loginctl`/`systemctl`)** — `apps/daemon/src/features/power.ts`
  - Fixed enum `lock|suspend|restart|shutdown`. Lock/suspend direct.
    Restart/shutdown without `confirm:true` execute nothing and return
    `confirmRequired` plus a "connection will terminate" warning; the
    daemon result carries this to the phone (`DesktopActionResult`).

### Remote input (`ydotool` + `wtype`, opt-in)

- `apps/daemon/src/features/input.ts` rewritten to the real ydotool 1.0.x
  syntax (verified against the installed binary/man page):
  `mousemove -x/-y`, wheel `mousemove -w`, clicks `0xC0/0xC1`, down
  `0x40/0x41`, up `0x80/0x81`, `key <code>:1 <code>:0` with a hardcoded
  Linux keycode map for the allowlisted key names (uppercase letters send
  Shift+letter), combos as one atomic modifier chord, `type` via wtype
  (`wtype -- <text>`) preferred with ydotool fallback.
- **Honest backend detection:** the ydotool binary alone does not count;
  availability requires the ydotoold socket (`$YDOTOOL_SOCKET` or
  `$XDG_RUNTIME_DIR/.ydotool_socket`). On this machine ydotoold is not
  running, so pointer/keyboard report unavailable and attempts fail with
  an explicit error instead of fake success.
- Drag test sequence, scroll signs, keyboard-only fallback (wtype text
  when pointer is unavailable) covered by unit tests with a fake executor.
- Tap-to-click is **not** offered (Phase 5 owns screen preview); the phone
  Input view states this explicitly instead of faking it.

### Presenter mode

- Daemon-owned timer (`presenter.ts`: start/pause/reset, elapsed survives
  pause). Every change broadcasts `presenter.changed` to Quickshell (local
  IPC) and to phones (new WebSocket message type); both UIs render from
  that shared state.

### Permissions, rate limits, emergency disable

- Separate per-device `power` and `input` grants (plus existing
  `desktop.actions` for audio/display/presenter). Remote input additionally
  requires the desktop-side `[phase4] inputEnabled` opt-in (default off).
- `input.setEnabled` / `input.emergencyDisable` are **desktop-only**;
  phones are denied regardless of grants.
- Permissions are re-read from the device store on every phone request, so
  revoking `input` takes effect on the next call. Emergency disable flips
  a daemon flag checked before every injection (and inside scroll loops),
  and immediately releases any held drag/pointer buttons.
- Input actions are token-bucket rate limited per device
  (120 burst, 60/s refill); excess returns `RATE_LIMITED` (HTTP 429).
- Phone `/api/v1/capabilities` now advertises only the actions the calling
  device may invoke. Key/combo allowlists, bounded deltas (±500), button
  enum, ≤512-char text, and control-character rejection are enforced in
  the adapters as well as the protocol schemas. No shell is used anywhere;
  all execution is fixed argv via the bounded runner.

### UI integration

- **Quickshell:** new **Controls** view (`quickshell/views/ControlsView.qml`)
  — audio volume/mic/sink selection, brightness +/−, night-light state,
  power dock with two-click restart/shutdown confirmation, presenter
  start/pause/reset, remote-input enable toggle (persisted via
  `settings.update` `[phase4]`) and a prominent one-tap
  **Emergency disable input** button. All state arrives via
  `phase4.getState` / `presenter.changed` events through the existing
  daemon IPC bridge; unavailable features render honest disabled text.
- **Phone PWA:** new **Control** tab (audio, display incl. per-monitor
  DDC/CI rows, presenter, power with two-tap confirmation) and **Input**
  tab (relative touchpad with throttled moves, left/right click, drag
  toggle, scroll buttons, text typing, allowlisted keys and predefined
  shortcuts), gated on the device's permissions with explanatory hints.
  `qmllint` is clean on the QML; the PWA builds (`bun run build:phone`).

## Tests

- Two previously failing tests fixed:
  - `devices.test.ts` used `"power"` as the unknown-grant example, but
    `power` is now a real permission — the test now uses a genuinely
    invalid grant.
  - Phone action validation returned HTTP 500 because discriminated-union
    error messages exceeded the 512-char error-envelope bound — `ApiError`
    now truncates to the schema bound so 400s stay 400s.
- New: `apps/daemon/src/features/features.test.ts` (16 tests: argv tables,
  parser fixtures incl. the `wpctl status` Video-section leak and the
  ddcutil "Invalid display" laptop format, power confirmation, injection
  rejection, emergency-disable release, presenter timing) and
  `tests/protocol/phase4.test.ts` (bounds/injection/allowlist regression).
- Live read-only verification against the real tools (audio state,
  brightness, ddcutil detect, power no-confirm path, input refusal when
  ydotoold is down) — output matched the parsers after two live-found fixes.
- Full suites (final run): `bun check` clean (129 files);
  **`bun test` 265 pass / 0 fail** across 42 files.
  Rust tests were not re-run: no Rust source changed in this pass.

## System-change approvals and actual execution

The user approved all three gated actions separately. Executed outcomes:

1. **`sudo pacman -S --needed wtype`** — **BLOCKED:** `sudo` requires an
   interactive password this shell cannot provide (`sudo: a password is
   required`). Not installed; keyboard text falls back to ydotool `type`
   once ydotoold runs.
2. **`sudo usermod -aG input wes`** — **BLOCKED** for the same reason.
   User `wes` is still not in group `input` (gid 992); `/dev/uinput` is
   `root:input 0660`.
3. **`systemctl --user enable --now ydotool.service`** — **EXECUTED.**
   Service enabled and started, then failed as expected:
   `ydotoold: failed to open uinput device: Permission denied`.
   Left enabled (with failure state reset) so it will come up after the
   group change + next login. Rollback:
   `systemctl --user disable --now ydotool.service`.

To finish live input, run in a terminal, then re-login:

```sh
sudo pacman -S --needed wtype            # rollback: sudo pacman -R wtype
sudo usermod -aG input wes               # rollback: sudo gpasswd -d wes input
systemctl --user reset-failed ydotool.service
systemctl --user start ydotool.service   # creates $XDG_RUNTIME_DIR/.ydotool_socket
hyprlinkctl doctor                       # ydotoold/uinput checks should go green
```

Then enable `[phase4] inputEnabled` and grant a phone the `input`
permission (Controls → Remote input in the dashboard) and test pointer
movement. Live pointer/keyboard injection was **not** exercised beyond
the refusal path, because ydotoold cannot open `/dev/uinput` yet.

## Remaining blockers / honest unavailable state on this machine

- `wtype` missing (keyboard-text prefers ydotool fallback once ydotoold runs).
- `hyprsunset` missing → night light disabled everywhere it is shown.
- No DDC/CI external monitor → external brightness inert (laptop panel).
- Scenes backend does not exist → `scenesEnabled=false`, empty lists.
- Manual phone/compositor checks (Quickshell Controls view rendering,
  physical phone Control/Input tabs, live cursor movement) are pending
  user-run validation after the sudo steps above and a re-login.

## Acceptance status

Phase 4 core is **complete and accepted at the code level**: real fixed-argv
execution for audio/display/power, correct ydotool/wtype adapters with
honest socket-based detection, per-device permissions with immediate
revocation/emergency stop, presenter synchronization, and both UIs.
Live remote-input proof is pending only the two interactive-`sudo` steps
above (approved, but not executable from this non-interactive shell).
