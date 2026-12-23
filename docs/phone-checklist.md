# Phone validation checklist (Phase 3)

Everything here is **user-run**: the coding agent cannot operate your phone.
Record the phone model, Android version, browser and the observed result for
each step. Nothing below is claimed to pass until you report it.

## Before you start

- `hyprlinkd` is running with the phone API enabled (dashboard → Pairing, or
  `[phone] enabled = true` in `~/.config/hyprlink/config.toml`).
- The PWA is built: `bun run build:phone` (the daemon serves
  `apps/phone/dist` unless `phone.static_dir` points elsewhere).
- Phone and desktop are on the same LAN (Wi-Fi client isolation can block
  this).
- You know the desktop's address: the Pairing tab lists every URL, for example
  `https://192.168.1.20:4443`.

## 1. Establish TLS trust (one time)

1. On the desktop, read the CA path and SHA-256 fingerprint in the Pairing tab
   (for example `~/.local/state/hyprlink/tls/ca.pem`).
2. Transfer `ca.pem` to the phone (LocalSend to the phone is the easiest path).
3. Android: Settings → Security → More security settings → Encryption &
   credentials → Install a certificate → CA certificate → choose `ca.pem`.
4. Compare the fingerprint shown by the phone's certificate viewer with the
   dashboard fingerprint. They must match.
5. Open the HTTPS URL in the phone browser. The certificate must be accepted
   without any "proceed anyway" bypass. If it is not, stop and report the
   browser error; do not disable verification.

## 2. Pair

1. Dashboard → Pairing → Start pairing. A QR code and a two-minute countdown
   appear.
2. Scan the QR with the phone camera (or paste the pairing link into the PWA).
3. Enter a device name and tap "Pair this phone".
4. The dashboard shows a pending request with that device name. Approve it.
5. The phone should switch to the Desk view.
6. Negative checks:
   - Reject a second request: the phone shows "The desktop rejected this".
   - Wait two minutes without approving: the phone reports expiry.
   - Scan an already-used QR: the phone reports it as invalid.

## 3. Live state and reconnect

1. The Desk view shows the active workspace, monitors, workspaces and windows.
2. Switch workspaces on the desktop (or open/close a window): the phone updates
   without a manual refresh.
3. Lock the phone / switch apps for a minute, then return: the connection
   recovers and the state is fresh (no stale list).
4. Toggle Wi-Fi off and on: the phone reconnects with backoff and resynchronizes.
5. Stop and restart `hyprlinkd`: the phone reconnects after the daemon returns.
   If the daemon is gone, the phone shows the offline banner, not stale data
   presented as live.

## 4. Permissions and actions

1. With the default `state.read` only grant, workspace chips are read-only and
   the phone says "View only".
2. Dashboard → Pairing → grant "Control workspaces and windows" for this phone.
3. Tap a workspace chip on the phone: the desktop switches workspace.
4. Focus a window, toggle floating/fullscreen, move it to the active workspace
   and close a window (with the confirm step).
5. Revoke "Control workspaces and windows": the next action is refused.
6. Note: desktop actions are additionally disabled until
   `[hyprland] actions_enabled = true` is set after you smoke-tested them.

## 5. Revocation

1. Dashboard → Pairing → Revoke this phone. The phone returns to the pairing
   screen and its WebSocket closes immediately.
2. Reload the PWA: it must not regain access (the cookie is dead).
3. Re-pairing requires a new QR challenge.

## 6. Record

| Step | Result | Notes |
|---|---|---|
| CA installed and fingerprint matches | | |
| HTTPS URL accepted | | |
| Pairing approved | | |
| Live workspace/window updates | | |
| Background/resume reconnect | | |
| Wi-Fi drop reconnect | | |
| Daemon restart reconnect | | |
| Action permission grant/revoke | | |
| Workspace/window actions | | |
| Revocation | | |

Report failures with the exact phone/browser versions and what the daemon log
(`journalctl --user -u hyprlinkd`) says at that moment.
