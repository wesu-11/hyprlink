# HyprLink

Local-first phone companion and native Quickshell control centre for a
Hyprland desktop, with LocalSend-compatible file sharing.

**Status: Phase 2 (daemon + Quickshell integration).** The Rust LocalSend
engine, the Bun daemon bridge and the native Quickshell dashboard are
implemented. There is no phone pairing, PWA or phone API yet (Phase 3). The
architecture lives in `docs/architecture/HyprLink-Architecture-v3.6.md`;
spike evidence is in `docs/spike-results.md`. Real-phone LocalSend
interoperability was validated separately by the user; anything not recorded
there is not claimed.

## Repository layout

```text
apps/
  cli/                    hyprlinkctl (Bun/TypeScript)
  daemon/                 hyprlinkd (Bun/TypeScript)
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

## Safety boundaries

- No system packages, CA trust stores, firewall rules, udev/uinput permissions
  or systemd units are changed by this repository or its scripts.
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
