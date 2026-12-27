# HyprLink

**Your Hyprland desktop, in your pocket.**

HyprLink is a **local-first phone companion and native Quickshell control centre for Hyprland**. It lets you check and control your desktop from your phone over your local network, while keeping desktop integration native and file transfers compatible with LocalSend.

It is built around three pieces:

- **Phone PWA** — a mobile-friendly remote interface for desktop state, workspace/window actions, controls and input.
- **Quickshell dashboard** — the native desktop interface for pairing, approvals, settings, controls and transfer activity.
- **Bun daemon + Rust LocalSend engine** — the daemon owns desktop integration and the authenticated phone API; the Rust sidecar handles LocalSend discovery and file transfers.

HyprLink is not a cloud remote-desktop service and it is not a screen-streaming app. The phone and desktop communicate directly over the LAN. The PWA does not implement the LocalSend protocol itself: actual file bytes are transferred by the embedded LocalSend-compatible engine.

## What works today

The repository contains the completed Phase 0–4 foundation.

| Area | Capabilities |
| --- | --- |
| **Desk** | Hyprland workspace and window state, workspace switching and supported window actions |
| **Control** | Volume, audio output selection, microphone mute, built-in brightness, detected DDC/CI monitor brightness, power actions and presenter timer |
| **Input** | Phone touchpad, pointer movement, click, drag, scrolling, keyboard keys, shortcuts and text entry |
| **Devices** | HyprLink phone pairing and per-device permissions, plus LocalSend device and transfer state |
| **Quick Share** | Send approved clipboard, screenshot and recent-download artifacts through a trusted LocalSend recipient |
| **Desktop dashboard** | Native Quickshell views for device pairing, approvals, transfers, quick share, controls, settings and diagnostics |

A few capabilities are intentionally conditional or not implemented yet:

- **Night light** requires `hyprsunset`.
- **External monitor brightness** requires a connected monitor that supports DDC/CI and working `ddcutil` access.
- **Scenes/presets** do not have a backend yet.
- Phase 5 work such as live screen preview, general clipboard sync, media controls, notifications, radio controls and system statistics is not part of the current implementation.

Feature availability is detected at runtime. Missing optional tools or unsupported hardware should appear as unavailable rather than being reported as working.

## Architecture

```text
 Phone (React PWA)
        |
        | HTTPS REST + authenticated WebSocket
        v
 hyprlinkd (Bun / TypeScript) <------> Hyprland IPC
        |                             Linux adapters
        |                             (wpctl, brightnessctl,
        |                              ydotool, wtype, etc.)
        |
        +------ Unix socket ------> Quickshell (QML)
        |
        +------ Unix socket ------> hyprlink-ls-engine (Rust)
                                         |
                                         | LocalSend protocol
                                         | discovery + file bytes
                                         v
                                  LocalSend-compatible devices
```

### Component boundaries

- **`hyprlinkd`** owns the phone-facing HTTPS API, pairing and permissions, state aggregation, typed desktop actions, Hyprland IPC, Linux feature adapters, quick-share orchestration and Quickshell IPC.
- **`hyprlink-ls-engine`** owns LocalSend identity, discovery, peer trust, protocol listeners and transfer lifecycle. It is based on the pinned upstream LocalSend Rust core.
- **Quickshell** is a local UI client. It talks to the daemon over a private Unix socket; it does not talk directly to the Rust engine.
- **The phone PWA** talks only to the daemon. It displays LocalSend device and transfer information, but LocalSend-compatible file bytes travel directly between the desktop engine and the other LocalSend client.

Phone pairing and LocalSend peer trust are separate. Pairing a phone does not automatically trust it as a LocalSend peer, and trusting a LocalSend peer does not pair it as a HyprLink controller.

## Requirements

### Core development environment

- Arch Linux running a **Hyprland Wayland session**.
- **Bun 1.4+**.
- **Rust stable** with Cargo, rustfmt and Clippy.
- Git.
- **Quickshell 0.3.2** for the native desktop dashboard.
- A working user session with D-Bus and `XDG_RUNTIME_DIR`.

On Arch, a starting point for the development toolchain is:

```sh
sudo pacman -S --needed git bun rustup base-devel quickshell
rustup default stable
rustup component add rustfmt clippy
```

The commands above install the build tools and Quickshell. HyprLink does not install or configure Hyprland, optional feature tools, system services, certificates, firewall rules or input-device permissions for you.

### Desktop tools

Install the tools for the capabilities you plan to use:

| Tool | Used for | Required? |
| --- | --- | --- |
| `hyprctl` | Hyprland state and desktop actions | Required for Hyprland integration |
| `wpctl` (WirePlumber) | Volume, audio devices and microphone mute | Required for audio controls |
| `brightnessctl` | Built-in display brightness | Required for built-in brightness |
| `loginctl`, `systemctl` | Lock, suspend, restart and shutdown | Required for power actions |
| `ydotool` + running `ydotoold` | Pointer movement, clicks, drag, scrolling and key events | Required for pointer and key input |
| `wtype` | Wayland text entry | Recommended; ydotool text entry is the fallback |
| `ddcutil` | External monitor brightness | Optional; requires DDC/CI-capable hardware |
| `hyprsunset` | Night-light control | Optional |
| `openssl` | Local development CA and TLS certificate generation | Required when enabling the phone HTTPS API |

Other optional tools are detected for their respective integrations: `grim`, `wl-copy`, `wl-paste`, `cliphist`, `playerctl`, `nmcli`, `bluetoothctl` and `xdg-user-dir`.

Run the capability checker after installing dependencies:

```sh
bun run doctor
```

It reports detected tools, daemon/engine reachability and relevant environment or permission issues. A missing optional tool does not prevent the rest of HyprLink from running.

## Get started locally

### 1. Clone and install

Clone with the LocalSend submodule included:

```sh
git clone --recurse-submodules https://github.com/wesu-11/hyprlink.git
cd hyprlink

bun install
git submodule update --init --recursive
```

The submodule is pinned. Do not update it casually; LocalSend compatibility changes need their own review and interoperability testing.

### 2. Build the phone interface

```sh
bun run build:phone
```

This builds the PWA into `apps/phone/dist`. The daemon serves this directory by default when the phone API is enabled.

### 3. Start the LocalSend engine

In terminal 1:

```sh
bun run engine
```

This runs the Rust sidecar in the foreground.

### 4. Start the desktop daemon

In terminal 2:

```sh
bun run daemon
```

The daemon connects to the engine over its Unix socket and integrates with the current Hyprland session. It can start in a degraded state if the engine is not yet available and reconnect when the engine comes up.

### 5. Start the Quickshell dashboard

In terminal 3, from the repository root:

```sh
qs -n -p quickshell
```

This launches the repository's Quickshell UI separately from your normal shell configuration.

At this point, use the desktop dashboard for local controls, device management, settings and diagnostics. Keep the engine and daemon terminals open while running in foreground development mode.

## Connect your phone

The phone API is **disabled by default**. Enable it from the desktop Pairing view when you are ready to pair a phone.

1. Build the PWA with `bun run build:phone`.
2. Enable the phone API in the desktop dashboard. The default HTTPS port is **4443**.
3. On first use, HyprLink creates a local development CA and server certificate under `$XDG_STATE_HOME/hyprlink/tls/` (or the corresponding default XDG state directory). The CA key is kept on the desktop; HyprLink does not install certificates on your phone.
4. Install the generated `ca.pem` on your phone as a trusted CA certificate. On Android, this is under **Settings → Security → Install a certificate → CA certificate**. Compare the SHA-256 fingerprint shown by the desktop before trusting it.
5. Open `https://<desktop-lan-address>:4443` on the phone.
6. Start pairing in the desktop dashboard, scan the QR code and approve the new device on the desktop.

The phone API uses HTTPS only; there is no plaintext HTTP fallback. If the development CA is regenerated, the phone must trust the new CA.

### Permissions and safety

Newly paired phones start with read-only access. Grant only the capabilities a device needs:

- `desktop.actions` — workspace/window and supported desktop actions.
- `input` — remote pointer and keyboard input.
- `power` — power actions.

Remote input is additionally **disabled by default on the desktop**. Enable it locally in the Controls view only when you intend to allow phone-originated input. The desktop also provides an emergency-disable control. Input requests are validated against fixed key/action allowlists, bounded payloads and per-device rate limits; the phone cannot submit arbitrary shell commands or filesystem paths.

Power operations are permission-gated. Restart and shutdown require a second confirmation and warn that the phone connection will terminate.

Keep the phone API on a trusted private network. Do not expose its LAN listener directly to the public internet.

## Enable remote input on Arch

Remote pointer injection uses `ydotool` and its background `ydotoold` service, which writes through Linux `/dev/uinput`. Installing the binary alone is not enough: the daemon must be running and the logged-in user must have access to `/dev/uinput`. The doctor command checks for the ydotool socket.

Install the input tools:

```sh
sudo pacman -S --needed ydotool wtype
```

Start the user service and verify it:

```sh
systemctl --user enable --now ydotool.service
systemctl --user status ydotool.service
```

Configure access to `/dev/uinput` narrowly. One option is a dedicated group and udev rule:

```sh
sudo groupadd --system --force ydotool
sudo usermod -aG ydotool "$USER"

echo 'KERNEL=="uinput", GROUP="ydotool", MODE="0660", OPTIONS+="static_node=uinput"' \
  | sudo tee /etc/udev/rules.d/99-ydotool-uinput.rules

sudo modprobe uinput
sudo udevadm control --reload-rules
sudo udevadm trigger --action=add --sysname-match=uinput
```

Log out of the graphical session and log back in so the new group membership is active. Then restart the service and check:

```sh
systemctl --user restart ydotool.service
test -S "$XDG_RUNTIME_DIR/.ydotool_socket" && echo "ydotool socket is ready"
bun run doctor
```

Do not add your user to the broad `input` group solely to make remote input work. Review the udev rules already installed by your distribution before adding another rule, and make sure the resulting device permissions are limited to the account/group you intend to trust.

## LocalSend quick share

HyprLink integrates the pinned LocalSend core instead of creating another file-transfer protocol. The desktop engine discovers LocalSend-compatible peers and handles the actual transfer. The phone PWA is not itself a LocalSend network peer; use the LocalSend mobile app for direct phone-to-desktop file transfers.

For desktop-originated quick share, the CLI supports:

```sh
hyprlinkctl quick-share clipboard
hyprlinkctl quick-share screenshot
hyprlinkctl quick-share recent-download
```

Quick share requires:

1. The engine and daemon to be running.
2. Quick share to be enabled in the desktop dashboard.
3. A verified, paired LocalSend recipient selected as the default recipient.
4. The source artifact to be inside an approved share location.

The daemon passes opaque, short-lived artifact IDs rather than exposing arbitrary paths to the phone. The engine revalidates allowed paths before sending. Clipboard content is inspected by MIME type; sensitive password-manager content is refused.

Install the user-local CLI launcher with:

```sh
./scripts/install.sh
```

This installs only `hyprlinkctl` into `~/.local/bin` (or `$XDG_BIN_HOME`). It does not install system packages or services. Keybinds are never added automatically; review `docs/keybinds/hyprland-quick-share.lua` before adding any snippet to your Hyprland config.

## Useful development commands

Run these from the repository root:

```sh
bun run doctor          # capability and environment report
bun run typecheck       # TypeScript checks
bun test                # Bun unit and integration tests
bun run build:phone     # build the phone PWA
bun run test:rust       # Rust tests
bun run fmt:rust -- --check
bun run lint:rust       # Rust Clippy checks
./scripts/validate-units.sh
```

The test suite includes the Bun/daemon/phone/protocol tests and Rust engine tests. The integration test that launches the Rust engine requires Cargo to be installed.

## Systemd services

The repository includes `systemd/hyprlinkd.service` and `systemd/hyprlink-engine.service` as service definitions for review and manual setup. **They are not installed, enabled or started by the repository scripts.** The development instructions above run both processes in the foreground.

For a systemd setup, review both unit files and their environment requirements first. The engine needs the user runtime directory but does not need the Wayland or Hyprland environment. The daemon needs the graphical-session environment, including `WAYLAND_DISPLAY` and `HYPRLAND_INSTANCE_SIGNATURE`; import those into the systemd user manager from your session before starting the daemon.

## Repository layout

```text
apps/
  cli/                    hyprlinkctl (Bun/TypeScript)
  daemon/                 hyprlinkd (Bun/TypeScript)
  phone/                  React/TypeScript PWA
packages/
  protocol/               shared Zod DTOs and versioned IPC envelopes
native/
  localsend-engine/       Rust LocalSend sidecar
third_party/
  localsend/              pinned upstream LocalSend source (submodule)
quickshell/               native QML desktop dashboard
systemd/                  user service definitions
docs/                     architecture, decisions, spike results and keybinds
scripts/                  install, doctor and validation scripts
tests/                    protocol and integration tests
deps.json                 machine-readable upstream dependency pin
```

## Project references

- [Architecture and implementation specification](docs/architecture/HyprLink-Architecture-v3.6.md)
- [Phase 4 implementation report](docs/phase4-implementation-report.md)
- [Spike results](docs/spike-results.md)
- [Pinned LocalSend dependency](deps.json)

---

HyprLink is built for a Hyprland desktop first. Other compositors, non-Arch distributions, public-internet hosting and a full screen-streaming experience are outside the current supported scope.
