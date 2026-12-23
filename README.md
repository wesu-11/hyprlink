# HyprLink

Local-first phone companion and native Quickshell control centre for a
Hyprland desktop, with LocalSend-compatible file sharing.

**Status: Phase 0 foundation only.** There is no phone pairing, no
Quickshell UI, no LocalSend discovery/transfer integration and no installed
service yet. The architecture lives in
`docs/architecture/HyprLink-Architecture-v3.6.md`; spike evidence is in
`docs/spike-results.md`. Physical-phone validation has not been performed.

## Repository layout (Phase 0)

```text
apps/
  cli/                    hyprlinkctl (Bun/TypeScript)
  daemon/                 hyprlinkd (Bun/TypeScript)
packages/
  protocol/               shared Zod DTOs and versioned IPC envelopes
native/
  localsend-engine/       Rust sidecar (IPC foundation, links pinned core)
third_party/
  localsend/              pinned upstream submodule (Apache-2.0)
docs/                     architecture and spike results
scripts/                  install.sh, doctor.sh, check-deps.sh
tests/                    protocol and integration tests
deps.json                 machine-readable upstream pin
```

## Requirements

- Arch Linux with a Hyprland session (Quickshell 0.3.2 and Caelestia for the
  later UI phases)
- Bun 1.4+ (`bun` package)
- Rust stable toolchain with Cargo, rustfmt and Clippy
- Git

## Development

```sh
git submodule update --init --recursive
bun install

bun check                 # TypeScript checks (bun check)
bun test                  # Bun tests
cargo fmt -p hyprlink-ls-engine -- --check # Rust formatting (never --all: it reaches the pinned upstream checkout)
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace    # Rust unit + IPC integration tests

bun apps/cli/src/main.ts doctor   # capability report; works without a daemon
bun apps/daemon/src/main.ts       # run the daemon in the foreground
cargo run -p hyprlink-ls-engine   # run the engine IPC skeleton
```

`scripts/install.sh` installs only the `hyprlinkctl` launcher into
`~/.local/bin` (user scope). `scripts/doctor.sh` runs the doctor from the
working tree.

## Safety boundaries

- No system packages, CA trust stores, firewall rules, udev/uinput permissions
  or systemd units are changed by this repository or its scripts.
- The daemon creates its runtime socket under `$XDG_RUNTIME_DIR/hyprlink`
  (directory `0700`, sockets `0600`).
- The engine reads no Wayland/Hyprland variables; only `hyprlinkd` touches the
  desktop session.
- Do not update the LocalSend pin without a separate compatibility task and
  real-client tests (`deps.json` + `scripts/check-deps.sh`).
