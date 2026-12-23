# HyprLink

Local-first phone companion and native Quickshell control centre for a
Hyprland desktop, with LocalSend-compatible file sharing.

**Status: Phase 3 (remote-control foundation).** The Rust LocalSend engine,
the Bun daemon bridge, the native Quickshell dashboard and the Phase 3 phone
foundation (Hyprland IPC/state, typed action registry, pairing, HTTPS REST,
authenticated WebSocket and React PWA) are implemented. Real-phone HTTPS
pairing and workspace control still require the user-run checklist; nothing
here claims those passed. The architecture lives in
`docs/architecture/HyprLink-Architecture-v3.6.md`; spike evidence is in
`docs/spike-results.md`. Real-phone LocalSend interoperability was validated
separately by the user; anything not recorded there is not claimed.

## Repository layout

```text
apps/
  cli/                    hyprlinkctl (Bun/TypeScript)
  daemon/                 hyprlinkd (Bun/TypeScript)
  phone/                  React/TypeScript PWA (phone companion)
packages/
  protocol/               shared Zod DTOs and versioned IPC envelopes
native/
  localsend-engine/       Rust sidecar (links the pinned LocalSend core)
quickshell/               native QML dashboard (Quickshell 0.3.2)
systemd/                  user unit files (not installed by this repository)
docs/                     architecture, decisions, spike results, keybind snippet
scripts/                  install.sh, doctor.sh, check-deps.sh, validate-units.sh
tests/                    protocol and integration tests
deps.json                 machine-readable upstream pin
```

## Requirements

- Arch Linux with a Hyprland session (Quickshell 0.3.2 and Caelestia for the UI)
- Bun 1.4+ (`bun` package)
- Rust stable toolchain with Cargo, rustfmt and Clippy
- Git

## Development

```sh
git submodule update --init --recursive
bun install

bun check                 # TypeScript checks
bun test                  # Bun tests (the Rust bridge test runs only when cargo exists)
bun run build:phone       # bundles the PWA into apps/phone/dist
cargo fmt -p hyprlink-ls-engine -- --check # never --all: it reaches the pinned upstream checkout
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace    # Rust unit + IPC integration tests

bun apps/cli/src/main.ts doctor   # capability report; works without a daemon
bun apps/daemon/src/main.ts       # run the daemon in the foreground
cargo run -p hyprlink-ls-engine   # run the engine in the foreground
quickshell --path quickshell     # run the dashboard in isolation (never your live config)
./scripts/validate-units.sh      # static systemd unit validation (installs nothing)
```

`scripts/install.sh` installs only the `hyprlinkctl` launcher into
`~/.local/bin` (user scope). `scripts/doctor.sh` runs the doctor from the
working tree.

## Running the services

The units in `systemd/` are provided for review; this repository never
installs, enables or starts them. If you choose to install them yourself:

- `hyprlink-engine.service` runs the LocalSend engine. It needs
  `XDG_RUNTIME_DIR` (from the user manager) but no Wayland or Hyprland
  variables, and it keeps running while the daemon restarts.
- `hyprlinkd.service` runs the desktop daemon after `graphical-session.target`.
  It wants the engine but starts in a degraded state and reconnects with
  bounded backoff if the engine is down.
- The Hyprland session must import its environment into the systemd user
  manager, for example:

  ```sh
  dbus-update-activation-environment --systemd WAYLAND_DISPLAY HYPRLAND_INSTANCE_SIGNATURE XDG_RUNTIME_DIR
  systemctl --user start hyprlink-engine.service hyprlinkd.service
  ```

## Local quick-share

`hyprlinkctl quick-share clipboard|screenshot|recent-download` sends to the
verified, paired default LocalSend recipient. It requires:

1. Local quick-share enabled in the dashboard (Quick share tab).
2. A default recipient selected from verified, paired devices.
3. A running `hyprlinkd` and a connected engine.

The clipboard is inspected by MIME type before it is read; password-manager
content marked sensitive is refused. Screenshots come from the configured
screenshot folder (or the HyprLink cache), downloads from the configured
Downloads folder. There is no fallback to another device.

Keybinds are never installed automatically. Review
`docs/keybinds/hyprland-quick-share.lua` (or run
`hyprlinkctl quick-share keybind-snippet`) and add it to your Hyprland Lua
configuration yourself.

## Phone remote (Phase 3)

The phone API is **off by default**. It only starts when you enable it in the
dashboard (Pairing tab) or in the configuration:

```toml
[phone]
enabled = true
bind_address = "0.0.0.0"   # LAN interfaces; never a public address
port = 4443
public_host = ""          # empty: first LAN IPv4, else <hostname>.local
static_dir = ""           # empty: apps/phone/dist in the source tree

[hyprland]
actions_enabled = false   # enable only after smoke-testing the dispatch templates
dispatch_mode = "auto"    # auto detects a Lua config from ~/.config/hypr/hyprland.lua
```

1. Build the PWA once: `bun run build:phone`.
2. Enable the phone API in the dashboard. On first use the daemon creates a
   HyprLink development CA and server certificate under
   `$XDG_STATE_HOME/hyprlink/tls/` (CA key `0600`, directory `0700`). This CA is
   separate from the LocalSend identity certificate.
3. Install `ca.pem` on the phone manually (Android: Settings → Security →
   Install a certificate → CA certificate). The dashboard shows the CA path and
   SHA-256 fingerprint; compare it before pairing. HyprLink never installs
   anything on the phone.
4. Open `https://<host>:4443` on the phone, then start pairing in the dashboard
   and scan the QR code. The phone sends a claim; nothing is approved until you
   press Approve on the desktop.
5. New phones get `state.read` only. Grant `desktop.actions` per phone in the
   Pairing tab to allow workspace and window operations.

Security boundaries: the credential is a 256-bit token delivered once as an
`HttpOnly; Secure; SameSite=Strict` cookie and stored only as a SHA-256 hash;
the QR carries a two-minute single-use secret in the URL fragment, never a
reusable token; WebSockets require a device-bound single-use ticket obtained
over the authenticated API; revocation deletes the credential and closes live
sessions immediately; all requests are Host/Origin-checked, rate-limited and
served over TLS only (there is no HTTP fallback). Phone pairing and LocalSend
trust are independent: pairing a phone never trusts it for LocalSend, and vice
versa.

If the CA is regenerated (for example after deleting the TLS directory), every
phone must trust the new CA again. Replacing only the server certificate keeps
existing phone trust. Desktop actions stay disabled by default because the
exact Lua dispatch expressions must be smoke-tested on the installed Hyprland
version.

## Safety boundaries

- No system packages, CA trust stores, firewall rules, udev/uinput permissions
  or systemd units are changed by this repository or its scripts.
- The phone HTTPS listener is disabled by default, binds only what the
  configuration says, and never falls back to plaintext HTTP.
- Desktop actions are disabled by default until the dispatch templates are
  smoke-tested; remote input, power, clipboard and preview belong to later
  phases and are not exposed by the phone API.
- The daemon creates its runtime socket under `$XDG_RUNTIME_DIR/hyprlink`
  (directory `0700`, sockets `0600`); the engine socket follows the same rule.
- The engine reads no Wayland/Hyprland variables; only `hyprlinkd` touches the
  desktop session.
- The dashboard talks only to the daemon's Unix socket, never to the engine.
- Outgoing transfers require an explicitly trusted identity: the device's
  exact TLS fingerprint must be confirmed by the user and saved as a pairing.
  Discovery, reachability, an alias or an IP address never establishes trust,
  and manual addresses follow the same rule.
- Quick-share artifacts are opaque ids with a 10 minute expiry; the engine
  revalidates every file against approved roots before sending.
- Do not update the LocalSend pin without a separate compatibility task and
  real-client tests (`deps.json` + `scripts/check-deps.sh`).
