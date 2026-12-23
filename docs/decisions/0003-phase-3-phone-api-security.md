# Decision note 0003: Phase 3 phone API security boundaries

Status: implementation record for Phase 3. It does not modify the frozen
architecture v3.6; it records how the architecture's Phase 3 requirements were
resolved in code and what remains user validation.

## Certificate bootstrap

- The daemon owns a small development CA plus a server certificate under
  `$XDG_STATE_HOME/hyprlink/tls/` (directory `0700`, private keys `0600`,
  certificates `0644`). It is generated with fixed `openssl` argv, never a
  shell command, and only when the phone API is enabled.
- This CA is separate from the LocalSend device identity in
  `$XDG_STATE_HOME/hyprlink/localsend/` (owned by the Rust engine).
- Server SANs cover `localhost`, `<hostname>`, `<hostname>.local` (unless the
  hostname already ends in `.local`), `127.0.0.1`, `::1` and every current
  interface address (bounded to 64 entries).
- The phone trusts the CA once, installed manually by the user. A QR code
  fingerprint alone cannot make Android accept an untrusted certificate, so the
  product never pretends it can: the dashboard shows the CA path and SHA-256
  fingerprint, and `docs/README` (Phone remote section) explains the install.
- There is no plaintext HTTP fallback and no disabled certificate validation.
- Rotation: a missing/changed SAN or an expiring server certificate reissues
  only the server certificate, signed by the stable CA, so existing phone trust
  keeps working. Losing the CA creates a new trust anchor; every phone must
  re-trust it. The dashboard surfaces the CA fingerprint and certificate
  expiry so this is visible rather than silent.

## Credential model

- Pairing secret: 32 random bytes, base64url, held only in memory as a SHA-256
  hash, two-minute TTL, single use, compared in constant time.
- Device credential: `hl1_` + 32 random bytes, returned exactly once and
  delivered as `__Host-hyprlink_session` (`HttpOnly; Secure; SameSite=Strict;
  Path=/; Max-Age=180d`). Only its SHA-256 hash is stored (tokens are 256-bit
  random values, not passwords).
- Persistence: SQLite tables `hyprlink_devices` and `device_permissions` in
  `hyprlink.sqlite` (mode `0600`, WAL, foreign keys). No plaintext token is
  ever written, logged or returned in a response body.
- Revocation deletes the row, invalidates the cookie immediately and closes the
  device's live WebSockets (`session.revoked`, close `4001`).
- WebSocket authentication: the HttpOnly cookie identifies the device; a
  single-use, device-bound, 30-second ticket (`wst_…`) is fetched over the
  authenticated API and passed in the query string. The persistent credential
  never appears in a URL.
- CSRF/DNS rebinding: `Host` is checked against every local name/address with
  the listening port; `Origin` is required and checked for all unsafe methods
  and WebSocket upgrades.
- Rate limits: token buckets for pairing claims (10/min/address), claim polling
  (60/min) and general API traffic (240 burst, 4/s). Bucket maps are bounded.
- A phone can list and revoke only itself. Device management for all phones is
  desktop-only over the local Unix socket.

## Pairing lifecycle

1. Desktop creates a challenge (`pairing.start`); only its hash is kept.
2. The QR encodes `https://<host>:<port>/pair#<secret>` (one-time secret in the
   fragment; the PWA removes it from the address bar immediately).
3. Phone `POST /api/v1/pair/claim` with the secret and a device name. The
   challenge is consumed; a pending claim is created.
4. Desktop shows the claim and requires an explicit Approve or Reject.
5. Approval creates the device with `state.read` only.
6. The phone polls `POST /api/v1/pair/status`; the approved response sets the
   cookie and is the only time the token is transmitted.
7. Rejected, expired, reused or interrupted attempts fail closed. An approved
   but undelivered credential is revoked when its claim expires.

## Permissions and actions

- `state.read` (default) gates desktop state. `desktop.actions` gates the
  action registry and is a separate explicit grant.
- The action registry is a closed discriminated union (workspace focus, window
  focus/close/move/float/fullscreen). Arguments are validated by Zod; the
  daemon maps each action to a fixed dispatch template, interpolating only
  validated integers and `0x` hex window addresses.
- Lua-mode templates (`hl.dsp.*`) are used when
  `~/.config/hypr/hyprland.lua` exists or when configured explicitly; legacy
  templates use classic dispatcher strings.
- `hyprland.actions_enabled` defaults to `false`: the architecture requires
  smoke-testing the exact Lua expressions against the installed Hyprland
  version before enabling actions.
- No shell execution, no phone-supplied paths, no raw compositor commands and
  no LocalSend engine IPC are reachable from the phone API.

## Scope

Only Phase 3 capabilities are exposed: desktop state, workspace/window
actions, pairing and authentication. Power, audio, brightness, input, pointer,
clipboard, screenshots, notifications, media, radios, stats and LocalSend
metadata are deliberately absent from the phone API and PWA until their phases.

## Verification status

Automated: QR structural/round-trip tests, Hyprland parsing/state/service tests
with a fake IPC, action template and permission tests, device/token tests,
pairing lifecycle tests, TLS generation/rotation tests in temporary
directories, HTTPS REST and WebSocket tests with real TLS, and an end-to-end
pairing → snapshot → WebSocket delta → action → revocation → restart test.

Live on Hyprland 0.57.2 (user-approved, reversible, all state restored): every
Phase 3 action template was accepted by the compositor (workspace switch and
back, focus, float toggle and restore, fullscreen toggle and restore, move to
another workspace and back, close on a disposable foot window), and the
REST/WebSocket path passed 8/8 checks including permission revocation. See
`docs/spike-results.md`.

Not verified (user-run): trusting the CA on a real phone, scanning the QR, real
Android browser pairing, the phone UI action buttons, and background/resume
behaviour. Dispatch templates are version-specific to the installed Hyprland.
