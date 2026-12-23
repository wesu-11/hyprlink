# HyprLink — Architecture & Implementation Specification

**Version:** 3.6 — design only\
**Target environment:** Arch Linux · Hyprland · Quickshell 0.3.2 · Caelestia\
**Desktop reference:** `uzayr-iqbal-hamid/hypr-remote`\
**File-sharing engine:** planned integration with the official LocalSend Rust core, pinned to an upstream revision\
**Product goal:** a local-first phone companion and native Quickshell control centre for a Hyprland desktop, with native LocalSend-compatible file sharing.

> **Implementation status — design only:** This document describes a proposed architecture. It does not mean HyprLink has been implemented. No daemon, Rust sidecar, PWA, Quickshell UI, LocalSend integration or systemd service is claimed to exist. The spikes and tests in this document have not been run unless a separate evidence record explicitly proves otherwise. API signatures, service behaviour, package requirements, certificates, firewall behaviour and device interoperability remain to be verified during implementation. Do not describe any planned component as working or any test as passed based on this document alone.

---

## 0. Executive decisions

HyprLink is one product with three first-party surfaces and one embedded protocol engine:

1. **`hyprlinkd` — Bun/TypeScript daemon.** Owns the HyprLink API, mobile pairing, remote-control actions, state aggregation, clipboard, screenshots, settings and Quickshell IPC.
2. **`hyprlink-ls-engine` — Rust sidecar.** Links the official LocalSend Rust core and owns LocalSend discovery, protocol listeners, LocalSend identity, LocalSend peer trust, sending, receiving and transfer lifecycle.
3. **Phone PWA — React/TypeScript.** Provides the remote-control interface and displays LocalSend device/transfer events. File bytes are transferred by the LocalSend protocol, not by a duplicate HyprLink transfer protocol.
4. **Quickshell — native QML dashboard.** Owns the desktop UI, themed with the current Caelestia scheme, and talks only to `hyprlinkd` over a local Unix socket.

**The LocalSend engine is embedded as a dependency, not run as the separate LocalSend desktop application.** The Rust process is our integration boundary. It uses upstream LocalSend core APIs and implements the application orchestration that the LocalSend CLI currently supplies around those APIs.

### Non-goals

- Do not write a second general-purpose file-transfer protocol.
- Do not wrap or scrape the LocalSend GUI.
- Do not make the `localsend-cli` TUI a runtime dependency.
- Do not build a custom chunk queue, transfer database or checksum format for LocalSend transfers.
- Do not expose arbitrary shell commands or arbitrary filesystem paths to a phone.
- Do not put network listeners or privileged desktop actions inside Quickshell.

---

### Changes in 3.6

- Production and harness modes have explicit approval controllers.
- A failed or short file read aborts the upload and is never reported as success.

---

## 1. LocalSend integration boundary (planned; verification pending)

The upstream repository has a Rust crate at `packages/core`. Its public modules include discovery, HTTP clients/servers, multicast, crypto, models and utilities. Its Cargo features are composable: `discovery` enables the HTTP and multicast parts; `full` additionally enables WebRTC. HyprLink initially needs LAN discovery and the LocalSend HTTP protocol, not WebRTC.

The current CLI's high-level application loop is separate under `cli/src/app/` and `cli/src/storage/`. It contains useful reference implementations for identity persistence, receiving decisions, transfer tracking, device discovery, outgoing transfer preparation and cancellation. Those CLI modules are not a stable library API to call directly. HyprLink therefore needs a small Rust adapter that orchestrates the public core APIs.

### Upstream pin

- Repository: `https://github.com/localsend/localsend`
- Initial pinned revision: `c9c3e3fc01fbf96a835838b067a30f51787344bc`
- Revision observed on: 2026-12-21
- Core crate path: `packages/core`
- Initial protocol target: LocalSend v2.2
- License: Apache-2.0; preserve upstream license and required notices.

Pin the source by Git submodule or vendored subtree. Do not track `main` at build time. Record the exact revision in a machine-readable dependency manifest and CI output. Upstream upgrades must be deliberate and tested against real LocalSend Android/iOS/desktop clients.

### Cargo dependency intent

Use a path dependency against the pinned checkout, or an equivalent Git dependency pinned to the exact revision:

```toml
[dependencies]
localsend = {
  path = "../../third_party/localsend/packages/core",
  default-features = false,
  features = ["discovery"]
}
```

`discovery` pulls in the core's HTTP and multicast features. Do not enable `full` unless a later requirement specifically needs its WebRTC feature. Confirm the feature graph whenever the upstream pin changes.

### Public core APIs the adapter is expected to orchestrate

- `localsend::discovery::start` and `DiscoveryHandle` for multicast discovery and known peers.
- `DiscoveryConfig`, `DeviceIdentity`, `MulticastDevice`, `DiscoveryEvent` and discovered-device/channel models.
- `localsend::http::server::start_with_port` for the LocalSend-compatible HTTP/TLS listener.
- `ServerConfigV2`, `ServerEventV2`, `PrepareUploadDecisionV2` and `FileUploadTarget` for inbound transfer requests and writes.
- `LsHttpClientV2`, LocalSend DTOs and `FileContent::Path` for outgoing transfers.
- Core certificate/fingerprint utilities for the LocalSend identity.

The adapter must inspect the pinned source before implementation and compile-test wrappers against the exact public signatures. Avoid copying assumptions from old LocalSend versions. The API names and lifecycle described here are implementation targets, not proof that HyprLink has compiled or exercised them.

### Important core behaviour to account for

- **Use the exact event types at the pinned revision.** `ServerEventV2` contains `Register`, `PrepareUpload`, `FileUpload`, `SessionEnd`, `PrepareUploadAborted`, `CancelReceived` and `ListenerFailed`. Handle each event explicitly. `PrepareDownload` and `FileDownload` belong to the separate `WebDownloadEvent` flow in `http/server/web.rs`; they are not `ServerEventV2` variants. LocalSend web sharing is out of scope for the MVP, so do not wire it into the v2 upload event loop or claim it is supported.
- Handle `ListenerFailed` as a first-class engine failure: publish an actionable status, close/reap the failed listener task, and restart it with bounded backoff. Report persistent port conflicts instead of restarting indefinitely.
- `start_with_port` takes a `ServerConfigV2` with a `pin` field. Leave it unset for the MVP or expose it as a setting. If used, never log it.
- A `sender_fingerprint` value is not proof of identity by itself. The pinned core can provide a certificate-derived fingerprint when TLS peer-certificate verification succeeds; without TLS, the value may be self-reported. Represent peer verification explicitly (for example, `verified_tls`, `unverified_http` or `unavailable`) and mark a peer verified only when the pinned core confirms successful TLS certificate verification for that connection. Never infer verification from `Option::Some` alone.
- **MVP transport policy: HTTPS/TLS only.** Advertise and use the encrypted LocalSend channel. Do not silently fall back to plain HTTP. A peer with LocalSend encryption disabled may therefore be unable to connect; show that as a transport-compatibility diagnostic. Any later HTTP compatibility mode requires a separate security review, explicit user opt-in and manual approval for every transfer; HTTP identities must never be paired or auto-accepted.
- The current v2 server state has one active upload-session slot. The UI may queue/display requests, but the first implementation must not promise multiple simultaneous inbound sessions. Decline or defer excess requests cleanly.
- The app must explicitly answer the core's incoming `PrepareUpload` decision channel and provide a file destination for each accepted upload.
- Keep cancellation and failed-write cleanup connected to the core's session lifecycle.
- The Rust core supplies protocol/network primitives; it does not supply HyprLink's UX, preferences, transfer notifications or desktop integration.

---

## 2. System architecture

```mermaid
flowchart TB
  Phone[Phone: React PWA]
  QS[Quickshell QML dashboard]
  Daemon[hyprlinkd: Bun + TypeScript]
  LS[hyprlink-ls-engine: Rust]
  Core[Official LocalSend Rust core]
  Hypr[Hyprland IPC + event socket]
  Linux[Linux adapters: PipeWire, Wayland, grim, wtype, ydotool]
  Store[(HyprLink SQLite + config)]
  LSStore[(LocalSend identity + paired peers)]
  Phone <-->|HTTPS + WebSocket| Daemon
  QS <-->|Unix socket| Daemon
  Daemon <-->|Versioned Unix-socket RPC/events| LS
  LS --> Core
  LS <--> |LocalSend v2.2: HTTPS/TLS + UDP multicast| Peers[LocalSend-compatible devices]
  Daemon <--> Hypr
  Daemon <--> Linux
  Daemon <--> Store
  LS <--> LSStore
```

### Network and process boundaries

- Phone ↔ `hyprlinkd`: HTTPS REST plus authenticated WebSocket. This channel carries remote-control actions, state, clipboard payloads, screenshots and LocalSend metadata/events. It does not carry LocalSend file-transfer bytes.
- Quickshell ↔ `hyprlinkd`: Unix-domain socket under `$XDG_RUNTIME_DIR/hyprlink/`. Quickshell is a local UI client.
- `hyprlinkd` ↔ Rust engine: a separate versioned Unix-domain socket. Bun connects to the engine and proxies validated requests/events.
- Rust engine ↔ LocalSend peers: actual LocalSend discovery and file bytes over LocalSend's advertised LAN interfaces/ports.
- `hyprlinkd` ↔ desktop: Hyprland request/event sockets and bounded, typed Linux adapters.

The engine and daemon run as separate systemd user units (`hyprlink-engine.service`, `hyprlinkd.service`). systemd owns restart and backoff, so the daemon only connects, handshakes and reconnects. The engine keeps receiving state if the daemon restarts, and declines new requests while no daemon is connected. The engine must remain isolated from QML and from the phone-facing HTTP server. This is the service-mode rule; see "Approval controller by mode" in Section 4.4.

**Why two languages:** Bun is kept for the remote-control API and PWA-shared types; Rust is required by the LocalSend core. A single Rust daemon would remove one IPC layer. Stay with the split unless the TypeScript side ends up as little more than a proxy.

---

## 3. Component responsibilities

### 3.1 `hyprlinkd` — Bun/TypeScript daemon

Owns:

- HTTPS server, REST routes and WebSocket sessions for HyprLink clients.
- HyprLink QR pairing, device tokens, revocation and per-device permissions.
- A single state aggregator for the phone and Quickshell.
- Screenshot-folder preference, allowlisted share roots, quick-share default recipient and desktop shortcut dispatch.
- Typed action registry and Zod validation.
- Hyprland IPC and event socket subscription.
- Audio, display, power, clipboard, input, screenshot, media, notification, radio and system-stat adapters.
- Scenes, user preferences, app state and audit events.
- Engine RPC client, health reporting and event fan-out.
- Quickshell local IPC endpoint.

Does not own:

- LocalSend protocol sockets, certificates or transfer payloads.
- File-transfer chunking/checksums for LocalSend.
- Raw file paths supplied by an untrusted phone.

### 3.2 `hyprlink-ls-engine` — Rust sidecar

Owns:

- LocalSend device identity and persistent TLS certificate/private key.
- LocalSend fingerprint and paired LocalSend peer records.
- LocalSend multicast discovery and device store.
- LocalSend HTTP/TLS server and protocol-v2 event loop.
- Outgoing transfer preparation, streaming, progress, cancellation and result handling.
- Incoming transfer approval/decline, safe destination selection, streaming writes, checksum handling and cleanup.
- LocalSend protocol version compatibility and upstream core integration tests.

The engine emits structured events and never owns a UI. It must not call `hyprctl`, `wpctl`, `wl-copy` or other desktop tools; those belong to the TypeScript daemon.

### 3.3 Phone PWA

Six navigation areas:

1. **Desk:** workspaces, active windows, window operations, monitors and a power dock (lock, sleep/suspend, restart and shutdown).
2. **Control:** volume, audio device, microphone mute, built-in/external display brightness, night light and scenes.
3. **Bridge:** clipboard text/images, screenshot capture, tappable screen preview, links, clipboard history and quick-share requests for the latest screenshot or a selected recent download (always approved on the desktop).
4. **Input:** touchpad, click/drag, scrolling, keyboard and presenter mode with start/pause/reset timer controls.
5. **Devices:** HyprLink paired-device permissions and LocalSend discovered-device/connection status.
6. **System:** media, notifications, DND, CPU, RAM, temperature, battery, Wi-Fi and Bluetooth where supported.

LocalSend transfers appear in an **Activity / Transfers** panel. The phone PWA can display the LocalSend sender/receiver, file metadata, incoming approval prompt, progress, completion and failure events published by `hyprlinkd`.

**Browser limitation:** the PWA is not itself a full LocalSend network peer. A browser cannot reliably host the LocalSend TCP listener or perform native UDP multicast discovery. For protocol-compatible phone file sending, the user selects files in the LocalSend mobile app and sends them to the discovered `HyprLink` desktop peer. For convenience, the PWA may use the Web Share API to hand selected files to the operating system share sheet when `navigator.canShare({ files })` is supported; LocalSend must be available as a share target. Provide an explicit fallback explaining how to open LocalSend directly. Do not claim that the PWA itself speaks LocalSend.

A future native phone companion could embed a compatible engine or integrate a native bridge, but that is not part of the PWA MVP.

### 3.4 Quickshell native dashboard

Quickshell owns presentation only. It connects to `hyprlinkd` using `Quickshell.Io.Socket` and a newline-delimited JSON-RPC protocol. Configure the socket's `parser` as `SplitParser { splitMarker: "\n" }` and consume complete frames from the parser's `read` signal; do not assume a socket read equals one complete JSON message. Append one newline to every outbound frame, flush writes, enforce a maximum frame size and reconnect cleanly after daemon restarts.

Views:

- Overview and quick controls.
- Workspace/window/monitor manager.
- Pairing QR and HyprLink device list.
- LocalSend discovered devices, manual LAN peer entry, incoming approval card and outgoing target picker.
- LocalSend transfer activity (progress, speed, accepted files, completion/errors, cancellation where supported).
- Quick-share controls: choose the screenshot folder, set the default LocalSend phone, enable local shortcuts, send clipboard content and inspect recent screenshots/downloads.
- Power dock with lock/suspend/restart/shutdown confirmation.
- Clipboard and screenshot panel with tappable screen preview and presenter timer controls.
- Scenes and preferences.
- Daemon/engine health and diagnostics.

Read the active Caelestia palette from `~/.config/hypr/scheme/current.lua` through a small existing theme adapter. Do not invent a second theme source or hardcode a separate accent palette.

---

### 3.5 Binary payloads and phone limits

LocalSend file-transfer bytes never pass through the daemon. Clipboard images and live-preview frames may pass through one authenticated, bounded blob endpoint (`GET`/`POST /api/v1/blobs/:id`) with a size cap (start at 10 MB), image MIME allowlist, short expiry and no user-controlled paths. WebSocket messages carry only blob IDs. This is a clipboard/preview channel, not a replacement file-transfer API.

For quick-share, the daemon maintains short-lived opaque artifact records. Sources include HyprLink's own screenshot cache, the user-configured screenshot directory, and the configured Downloads directory. The screenshot directory is a real setting (`share.screenshot_directory`), chosen through a desktop-only folder picker; it is not assumed to be `~/.cache/hyprlink/share/` or any particular Caelestia default. Screenshots saved there by Caelestia or another screenshot tool are eligible for the recent-screenshot list. If the setting is empty, the UI must say that a screenshot folder has not been configured rather than silently searching the whole home directory.

The Rust engine revalidates each file immediately before sending: artifact sends must be inside the approved roots, while copied clipboard files follow the separate `send.clipboardFiles` checks in the quick-share section. The phone API receives only opaque artifact IDs and safe display metadata, never raw paths. Clipboard content is sent as ordinary LocalSend files, not through a second transfer protocol.

A PWA cannot be relied on while closed or backgrounded, so the MVP has no phone push. Quickshell (plus a desktop notification) is the primary approval surface; the phone is a second one while open. Phone clipboard reads and writes need HTTPS and usually a user tap, so phone-to-desktop clipboard is a button, not automatic sync.

---

## 4. LocalSend engine design

### 4.1 Source layout

```text
third_party/
└── localsend/                 # pinned submodule/subtree; upstream notices preserved
    └── packages/core/

native/
└── localsend-engine/
    ├── Cargo.toml
    ├── src/
    │   ├── main.rs
    │   ├── engine.rs           # startup, shutdown, supervised tasks
    │   ├── config.rs
    │   ├── identity.rs         # persistent cert/key + fingerprint
    │   ├── pairing.rs          # LocalSend-specific peer trust
    │   ├── discovery.rs        # core DiscoveryHandle adapter
    │   ├── server.rs           # start_with_port + event loop
    │   ├── receive.rs          # accept/decline + FileUploadTarget
    │   ├── send.rs             # outbound LocalSend client workflow
    │   ├── transfer.rs         # domain state/progress/cancel
    │   ├── safe_fs.rs          # safe destination handling
    │   ├── ipc.rs              # Unix socket RPC + event stream
    │   └── tests/
    └── README.md               # upstream revision and attribution
```

### 4.2 Persistent identity and trust

Keep LocalSend identity separate from HyprLink phone pairing.

Suggested paths:

```text
~/.local/state/hyprlink/localsend/
├── identity.pem              # certificate + private key; mode 0600
├── paired-v2.json            # verified peer fingerprints/channels
└── engine-state.json         # only non-secret engine metadata if needed
```

The engine generates a LocalSend-compatible certificate once and keeps it stable across restarts. Regenerating it changes the device fingerprint and can invalidate peer trust. Provide an explicit “Reset LocalSend identity” operation with a warning.

HyprLink phone tokens and permissions live separately:

```text
~/.local/share/hyprlink/hyprlink.sqlite
~/.config/hyprlink/config.toml
```

Never treat a HyprLink PWA token as a LocalSend certificate or LocalSend pairing record.

### 4.3 Discovery lifecycle

1. Load the persistent LocalSend identity and paired-peer records.
2. Start the core HTTP/TLS server on a configurable LocalSend TCP port.
3. Start LocalSend discovery using the pinned core's `DiscoveryConfig` and `DiscoveryHandle`.
4. Announce the HyprLink device with a stable alias such as `HyprLink · <hostname>` and the engine's persistent certificate fingerprint.
5. Consume `DiscoveryEvent` updates and publish sanitized device records to Bun.
6. Keep the device store live; expire stale observations and retain verified peers according to LocalSend semantics.
7. On network changes or listener failure, restart only the affected task with bounded backoff.
8. If multicast discovery is unavailable, expose a **manual peer** option in Quickshell: the desktop user enters a LAN IP address and port, and the engine attempts an outgoing LocalSend connection to that endpoint. Validate the address and port; require a private, link-local or ULA address for the LAN-only MVP and reject public routable destinations. Do not accept arbitrary destinations from the phone API. Manual entry is an outgoing fallback, not a replacement for multicast discovery and not a guarantee that inbound discovery will work.
9. `hyprlinkctl doctor` reports the active interface/address, multicast availability or likely filtering, Wi-Fi client/AP isolation warnings where detectable, firewall/port reachability hints, listener bind failures and encryption-mode mismatch. Diagnostics must distinguish a confirmed failure from a heuristic warning.

Use LocalSend's default TCP/UDP port 53317 unless it conflicts or is changed by configuration. The port is advertised by the engine and may be configured. Test coexistence carefully before running a separate LocalSend desktop instance on the same machine; the intended deployment is that the embedded engine is the desktop LocalSend receiver.

#### Feeding the discovery store

Multicast events alone do not keep peer state complete. The adapter must also:

| Trigger | Call | Purpose |
|---|---|---|
| `ServerEventV2::Register` | `DiscoveryHandle::observe_inbound()` with the device built from the registration and the connection's source address and verification state | Adds or refreshes a peer that reached us |
| An outgoing request to a peer succeeds or fails | `DiscoveryHandle::report_outbound()` with fingerprint, channel and result | Keeps channel reachability current |
| Manual LAN IP/port entry | `DiscoveryHandle::discover()` | Probes a known address |

An inbound source address is not proof that the peer can be dialled back. A peer rejecting or cancelling a transfer is not an unreachable channel. Confirm signatures and argument types at the pinned revision.

### 4.4 Incoming transfer flow

1. Core emits `ServerEventV2::PrepareUpload` with sender details, file metadata and a decision responder.
2. Rust derives a verification state from the actual connection security context and the pinned core's verification result. For the HTTPS/TLS-only MVP, a peer is `verified_tls` only when the core confirms the peer certificate was verified and supplies the corresponding certificate fingerprint. Never trust a fingerprint merely claimed inside request JSON, and never treat a non-empty fingerprint field as proof of verification.
3. Engine publishes `localsend.incoming.request` through its Unix socket.
4. Quickshell and authenticated HyprLink clients show sender alias, verified/unverified status, file names, count and total size.
5. User accepts or declines. Auto-accept is permitted only for a verified LocalSend fingerprint explicitly paired in LocalSend settings.
6. Rust answers the core's decision channel with the accepted file IDs or decline.
7. For each accepted file, engine supplies a safe `FileUploadTarget` path and streams data directly to disk.
8. Engine tracks progress, cancellation and completion; incomplete files are removed. The final file is committed only after successful write and integrity checks.
9. Bun broadcasts activity events to Quickshell and paired phones.

Default receive directory:

```text
~/Downloads/HyprLink/
```

Safety rules:

- Sanitize filenames and relative paths; reject absolute paths, `..`, NULs and invalid components.
- Never follow symlinks in the receive path; create new files exclusively.
- Prevent overwrites by generating collision-safe names.
- Apply configurable per-file, per-request and free-space limits.
- Never auto-execute received content, scripts, AppImages or desktop launchers.
- Do not auto-accept unverified senders.
- Reject or report plain-HTTP requests in the MVP; never silently downgrade an HTTPS transfer.
- Make the receive folder configurable in settings.

#### Request lifetime and commit states

```text
offered -> accepted -> receiving -> verifying -> committed
   |          |            |            |
   +-> declined / expired  +------------+-> cancelled / failed
```

- An offer expires after a configurable timeout (start at 60 s) and is declined. The first decision wins; later ones get `already_resolved`.
- `PrepareUploadAborted` removes the approval card at once.
- Write to a temporary file in the destination directory, then rename without overwriting.
- The core may answer the sender with HTTP success before HyprLink's final rename. If publishing fails, show a clear desktop error, because the sender may believe the transfer worked. Test this case.
- LocalSend text messages arrive as a transfer: decide in Phase 1 whether to show them as text with a Copy button (recommended) or save them as files.

#### Approval controller by mode

| Mode | Approval controller | With no controller |
|---|---|---|
| Service (installed) | An authorized daemon connected over the private socket | Decline incoming requests |
| Development harness | `engine-harness` itself, through the engine library | Not applicable while it runs; on exit, stop the listener |

The controller is chosen explicitly when the engine is constructed, with no default. Harness mode exists only in the `engine-harness` binary, requires an interactive terminal (exit otherwise), opens no control socket, and is never installed or used by the service. No config file, environment variable or RPC call can switch the service into it. The harness asks for every offer; EOF, an input error or timeout declines.

### 4.5 Outgoing transfer flow

1. User selects files/folders in Quickshell using a file dialog (the Phase 0 spike decides between the QtQuick dialog and the XDG desktop portal).
2. Bun validates the local UI action and sends a typed `transfer.send` RPC to Rust.
3. Rust canonicalizes and validates selected paths (regular files/directories only; no device nodes, sockets or unsafe symlink traversal).
4. Rust resolves a discovered LocalSend peer by stable fingerprint. If multicast discovery is unavailable, the desktop user may choose a previously saved or manually entered LAN IP/port as an explicit outgoing target; this target is not treated as a verified paired identity.
5. Rust builds LocalSend `FileDto` metadata and streams file content using the core's path/stream abstractions; it must not load entire files into memory.
6. Rust tracks session ID, accepted files, byte progress, speed, cancellation and result.
7. Bun forwards events to Quickshell and active paired phone sessions.

#### Read errors during upload

At the pinned revision, `FileContent::Stream` is reported to take an `mpsc::Receiver<Bytes>` and to wrap every chunk as success, so a disk-read error cannot travel through the channel. Closing the channel early must therefore never mean success.

- The reader counts bytes against the size taken from `fstat`.
- On a read error, early EOF or size change, it records the failure and cancels that upload's cancellation token **before** dropping the channel sender.
- A transfer is `completed` only if the reader delivered exactly the declared bytes without error **and** the upload request succeeded. A recorded read failure wins over an HTTP success.
- After aborting, cancel the remote session where possible and report `failed` with a read-error reason, not `cancelled` by the user.

Confirm these types and the token behaviour in the core spike.

For directory sends, preserve the selected root directory and relative subpaths where the protocol supports them. Do not promise empty-directory preservation unless confirmed by the pinned protocol/core implementation.

### 4.6 Transfer controls exposed to the UI

- Browse discovered LocalSend devices.
- Refresh discovery.
- Send selected files/folders to a selected peer.
- Accept/decline incoming requests.
- Accept-and-pair only for verified senders.
- Show transfer metadata and live progress.
- Cancel active transfers when supported by the relevant core session.
- Forget paired LocalSend devices.
- Open the receive folder.
- Show recent transfer activity (metadata only; files remain on disk).
- Quick-share the latest screenshot from the configured screenshot folder (or HyprLink's screenshot cache), a recent download, or clipboard content. The selected default recipient is a verified LocalSend peer. Desktop-originated actions (a local keybind or an explicit Quickshell action) send without a second per-transfer confirmation once local quick-share has been enabled in settings. Phone-originated requests always require a visible desktop approval. The phone can name only an opaque artifact ID and an allowed peer ID; it never supplies a raw filesystem path.

The current core v2 server has one active incoming upload session slot. The UI should present a clear busy state and the engine should decline or defer excess simultaneous requests. Do not add a fake parallel queue on top of a single-session core.

---

## 5. Phone file-sharing experience and platform boundaries

### Android / iOS LocalSend app → HyprLink desktop

- User opens the LocalSend mobile application or invokes it from the system share sheet.
- LocalSend discovers `HyprLink · <hostname>` over the LAN.
- User selects one or more images, videos, files or folders and sends.
- Embedded engine receives the request and emits an incoming approval event.
- User accepts from the Quickshell dashboard or a paired HyprLink remote session.
- Files arrive in `~/Downloads/HyprLink/`.

### HyprLink desktop → LocalSend mobile app

- User selects files in the native Quickshell file picker.
- Rust engine discovers the phone through LocalSend.
- User confirms the destination and sends.
- LocalSend on the phone handles the incoming approval and save location.
- Quickshell and the PWA show progress/results published by the engine.

### PWA share handoff

Where supported, the PWA can call `navigator.share({ files })` after a user gesture. The operating system may offer LocalSend as a target. This is a handoff to LocalSend, not a direct LocalSend protocol implementation in the browser. If file sharing is not supported by the browser, show an explicit instruction to use the LocalSend app.

Do not add a custom PWA-to-daemon binary transfer API in the first release. That would create a second file-transfer system and undermine the architecture. Revisit only if a true one-app mobile experience is a hard requirement; that would likely require a native phone app/bridge rather than a PWA-only approach.

### Quick-share from the desktop

Quick-share has three local sources: **clipboard**, **latest screenshot** and **recent download**. Each is a local command: `hyprlinkctl quick-share clipboard`, `hyprlinkctl quick-share screenshot` or `hyprlinkctl quick-share recent-download`. Key combinations are defined only in the Hyprland config. The project provides a snippet for the detected config format (Lua or hyprlang); the user picks non-conflicting keys and adds it. HyprLink does not edit the live config or store key choices.

The user selects a default LocalSend recipient in Quickshell. Store the verified LocalSend certificate fingerprint as the stable identity, not just the alias. This is the phone's LocalSend app/device identity and is separate from the phone browser's HyprLink pairing token; the user explicitly selects the mapping. If the default peer is offline, unpaired, or no longer verifies, abort and report the issue. Never silently choose another device.

Local shortcut behaviour: once the user explicitly enables local quick-share shortcuts and selects a default recipient, pressing the local keybind sends immediately without a second per-transfer confirmation. An explicit local Quickshell quick-share action follows the same rule. This is a local desktop action, not a permission that can be invoked through the phone API. The setting can be disabled at any time.

Clipboard handling starts by reading the offered MIME types. **If the content is marked sensitive (for example `x-kde-passwordManagerHint`), refuse it before reading the data, write nothing and notify.** Not every password manager sets such a marker, so the settings screen must warn that this keybind sends whatever is on the clipboard.

| Clipboard content | Handling | Engine request and check |
|---|---|---|
| Plain text or image | Write a size-bounded file, mode `0600`, in `~/.cache/hyprlink/share/` | `send.artifact`: must be a regular file under an approved root |
| `text/uri-list` | Parse local `file://` URLs into a one-shot list | `send.clipboardFiles`: regular files the user copied, from any folder |

`send.clipboardFiles` canonicalizes each path, rejects non-local URLs, directories, special files and symlinks, and opens files safely. It is accepted only from the daemon for a local desktop action. No phone endpoint can create it, and these paths are never registered as artifacts. Unsupported, empty or oversized content fails with a notification. Temporary files are removed after completion or expiry.

#### Race-free file opening (all sends)

A path check followed by a later reopen is not enough. For each file, the engine opens it once, validates that open handle (`fstat`: regular file, size limit) and streams from the same handle.

- Approved-root sends: open relative to a directory handle for the root with `openat2` and `RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS | RESOLVE_NO_MAGICLINKS`.
- Copied clipboard files and picker selections: open from `/` with `openat2` and `RESOLVE_NO_SYMLINKS`.
- Directory sends: walk using directory handles, applying the same rules to each entry.
- Open with `O_NONBLOCK` and `O_CLOEXEC`, so a swapped-in FIFO cannot hang the engine.
- Do not pass the original path to `FileContent::Path`. Use a stream or descriptor-backed source that the pinned core accepts; confirm which in the core spike.
- If the size changes during a send, fail that file. This handle check does not freeze contents that another process edits in place.

The local quick-share roots are: (1) `~/.cache/hyprlink/share/` for HyprLink-created artifacts, (2) the single user-selected `share.screenshot_directory`, and (3) the configured Downloads directory for recent downloads. The screenshot directory is selected through a desktop folder picker and can be changed later. A recent-screenshot scan reads only supported regular image files from that configured folder and the HyprLink cache; it does not recursively crawl the home directory. Recent downloads are listed only from the configured Downloads root.

`share.downloads_directory`, when empty, resolves through `xdg-user-dir DOWNLOAD` (or `user-dirs.dirs`) each time the list is built. If the result is missing, unreadable or is the home directory itself, recent-download sharing is unavailable and the UI says why; do not fall back to another folder or create one. A change in Quickshell takes effect at once and expires all existing download artifact IDs. The daemon sends the current approved roots to the engine over the private socket. This setting is separate from the receive folder.

`hyprlinkd` owns a short-lived artifact registry and exposes only opaque artifact IDs plus safe display metadata (name, size and age). The daemon resolves an ID to a canonical local file and passes it over the private daemon-to-engine socket. The Rust engine independently revalidates that the file is a regular file inside one of the configured allowlisted roots, rejects symlink escapes and uses safe file opening before sending. The phone cannot submit paths or create arbitrary artifact records.

Phone-originated quick-share behaviour is deliberately different: a paired phone with the `localsend.quick_share.request` permission may request an artifact ID and an allowed LocalSend peer ID. The desktop must display the exact file, destination and requesting phone and the user must approve or decline. If no desktop approval surface is connected, reject or expire the request; do not send in the background.

---

## 6. HyprLink daemon interfaces

### 6.1 Phone HTTPS API

All routes require a paired HyprLink device token except the minimal pairing bootstrap and static PWA assets.

Representative routes:

```text
GET    /api/v1/state
GET    /api/v1/capabilities
POST   /api/v1/pair/claim
GET    /api/v1/devices
DELETE /api/v1/devices/:deviceId
POST   /api/v1/actions
GET    /api/v1/localsend/status
GET    /api/v1/localsend/devices
POST   /api/v1/localsend/discovery/refresh
POST   /api/v1/localsend/incoming/:requestId/decision
POST   /api/v1/localsend/send-requests
GET    /api/v1/localsend/quick-share-artifacts
POST   /api/v1/localsend/quick-share-requests  # phone-originated; desktop approval required
POST   /api/v1/localsend/transfers/:transferId/cancel
GET    /api/v1/localsend/activity
```

Sending from the desktop is a local operation. The phone never supplies a path. It may only create a **send request** naming a target peer:

1. `POST /api/v1/localsend/send-requests` with the target fingerprint.
2. The daemon asks Quickshell to open the picker. With no dashboard connected, return `desktop_unavailable`.
3. The desktop user chooses files and confirms. The request expires after 2 minutes.
4. Quickshell calls `localsend.sendSelectedFiles` over the local socket.

`GET /api/v1/localsend/quick-share-artifacts` returns only short-lived opaque IDs and safe display metadata to paired phones that have the relevant quick-share permission. It may list a bounded recent set of supported screenshots from the configured screenshot directory and HyprLink screenshot cache, plus recent downloads from the configured Downloads root; it never returns paths. The screenshot directory and default LocalSend recipient are configured from Quickshell, not from the phone. A phone request may target only a LocalSend peer already present in the daemon's allowed-peer projection; the Rust engine rechecks that it is still verified and paired.

`POST /api/v1/localsend/quick-share-requests` is phone-originated and therefore always creates a pending desktop approval. Its payload contains an opaque artifact ID and an allowed LocalSend peer ID, never a path or arbitrary fingerprint. The daemon resolves the ID and peer against its own records and displays the exact file, destination and requesting HyprLink device in Quickshell. The user must approve or decline; no connected desktop approval surface means the request expires or is rejected. A phone request can never use the local-hotkey no-confirmation path.

Local desktop shortcut actions use the private Unix-socket/CLI path, not this phone endpoint. They resolve the configured default recipient by verified fingerprint and send immediately when local shortcuts are enabled. If there is no default recipient or it is unavailable/unverified, abort and notify; do not silently pick another peer.

The WebSocket publishes:

```text
state.snapshot
state.delta
localsend.engine.status
localsend.device.discovered
localsend.device.updated
localsend.device.expired
localsend.incoming.request
localsend.incoming.resolved
localsend.transfer.started
localsend.transfer.progress
localsend.transfer.completed
localsend.transfer.failed
localsend.transfer.cancelled
clipboard.changed
notification.changed
```

### 6.2 Quickshell Unix-socket API

Quickshell connects to one daemon socket. It does not connect directly to the LocalSend engine.

Representative methods:

```text
system.getStatus
system.getCapabilities
system.openSettings
system.powerAction                 # fixed enum: lock | suspend | restart | shutdown
hyprland.getSnapshot
hyprland.action
localsend.getStatus
localsend.listDevices
localsend.refreshDiscovery
localsend.sendSelectedFiles
localsend.decideIncoming
localsend.cancelTransfer
localsend.forgetDevice
localsend.listQuickShareArtifacts
localsend.setDefaultPeer              # select a verified LocalSend recipient locally
localsend.quickShareArtifact          # local desktop action; no second confirmation after explicit enablement
localsend.quickShareClipboard         # local desktop action; materialize clipboard as temporary file(s)
localsend.quickShareRecent            # local desktop action; uses configured default recipient
clipboard.getHistory
clipboard.setSyncPolicy
screen.capture
screen.preview.start
screen.preview.stop
screen.preview.pointer               # normalized tap/click only; permission-gated
presenterTimer.start
presenterTimer.pause
presenterTimer.reset
settings.get
settings.update
```

The daemon validates every message and applies authorization before proxying LocalSend commands.

Quickshell registers as the `desktop-ui` client so the daemon knows whether a picker or approval card can be shown. This is a presence flag, not authentication: any process running as your user can use this socket.

### 6.3 Bun ↔ Rust engine IPC

Use newline-delimited JSON over a private Unix-domain socket. Keep the protocol versioned and typed; do not expose Rust core DTOs directly to QML or the phone.

Request envelope:

```json
{"v":1,"id":"req-001","method":"devices.list","params":{}}
```

Response envelope:

```json
{"v":1,"id":"req-001","ok":true,"result":{"devices":[]}}
```

Event envelope:

```json
{"v":1,"event":"transfer.progress","data":{"transferId":"...","sentBytes":1048576,"totalBytes":4194304}}
```

Rules:

- Socket path under `$XDG_RUNTIME_DIR/hyprlink/localsend.sock`.
- Parent directory mode `0700`; socket mode `0600`.
- The Rust side verifies peer UID using Unix peer credentials. The socket permissions remain the baseline control.
- Bound line/frame sizes and reject unknown protocol versions/methods.
- JSON carries metadata and commands only, never bulk file bytes.
- On connect, the engine sends a snapshot (peers, pending offers, active transfers) before live events, so a restarted daemon recovers.
- Commands that change state are idempotent by request ID.
- Progress events are throttled (about 4 per second per transfer). Terminal events are never dropped.
- Rust owns the LocalSend network session and returns correlation IDs.
- Bun reconnects with bounded backoff and exposes engine health.

---

## 7. Remote desktop features retained from hypr-remote

| Area | Features | Linux integration |
|---|---|---|
| Desk | Workspace switching, window list, focus, close, move, float, fullscreen, monitor state; lock, suspend, restart and shutdown | Hyprland IPC/event socket; `loginctl` and fixed system power actions with confirmation |
| Control | Volume, output selection, microphone mute, built-in brightness, optional external-monitor brightness, night light, scenes | `wpctl`, `brightnessctl`, optional `ddcutil`, `hyprsunset` or supported alternative |
| Input | Touchpad, click, drag, scroll, keyboard, shortcuts, presenter mode with timer start/pause/reset | `wtype` for keys; `ydotool` or virtual-pointer helper for pointer |
| Bridge | Text/image clipboard, clipboard history, screenshot, on-demand/live screen preview with permission-gated tap-to-click, quick-share clipboard/latest screenshot/recent download to LocalSend with configurable local keybinds and a default recipient | `wl-paste`, `wl-copy`, `cliphist`, `grim`, pointer backend, embedded LocalSend engine |
| Media | Current player, play/pause, next/previous, seek | `playerctl` |
| Notifications | Read/dismiss notifications, DND | `swaync`, `mako` or `dunst` adapters where supported |
| Radios | Wi-Fi and Bluetooth state/actions | `nmcli`, `bluetoothctl` |
| System | CPU, RAM, temperature, battery, uptime, network | `/proc`, sysfs, system APIs and optional tools |

Each feature is capability-detected. Missing optional dependencies disable only the corresponding feature and are shown in `hyprlinkctl doctor`. External-monitor brightness via `ddcutil` is optional and may require monitor support and user-level permissions; it must not be presented as available when no compatible display is detected.

Power actions use a fixed enum and fixed executable/argument combinations. Never turn a remote action name into a shell command. Lock and suspend can be offered as direct actions according to user permissions; restart and shutdown require an explicit second confirmation in the initiating UI, with the default policy requiring a local desktop confirmation. The UI must warn that the connection will terminate.

Tap-to-click is available only while screen preview and remote input are both enabled. Map taps from the displayed preview bounds to normalized display coordinates, revalidate against the current monitor geometry, and send a bounded click event through the selected pointer backend. Do not infer drag from a tap; drag remains a separate explicit gesture/capability.

Presenter mode exposes explicit `start`, `pause` and `reset` timer operations. Timer state belongs to the daemon so it remains consistent across the phone and Quickshell clients.

### Hyprland adapter: Lua-mode dispatch

Hyprland 0.55+ with a Lua config evaluates `hyprctl dispatch` arguments as Lua (`hl.dsp.*` expressions); the old string form is rejected. Caelestia's `current.lua` suggests your setup may be in this mode. Confirm it on your machine.

- Detect the config mode at startup and implement it behind one `HyprlandAdapter`. Build for your mode first.
- Because the argument is executed as code, never interpolate free text. Generate expressions from a fixed template per action, with validated integers, window addresses matching `^0x[0-9a-f]+$` and allowlisted enums.
- Add tests that feed quotes, parentheses and newlines into every action.
- Prefer the Hyprland event socket for live state updates. Use `hyprctl` snapshots for initial sync and explicit resync, not a tight polling loop; define a low-frequency fallback only for data without an event source.
- Smoke-test the exact Lua dispatch expressions against the installed Hyprland version/config before enabling an action. Keep the action templates versioned and covered by integration tests.

### Input backends

`hyprctl` can position the cursor but does not click, drag or scroll. `wtype` covers keyboard input. The touchpad therefore needs `ydotool` (uinput) or a small Wayland virtual-pointer helper. Treat keyboard-only as the fallback capability.

### Input security

- Remote input is opt-in and disabled by default until explicitly enabled.
- Use a fixed set of key names/actions. Never accept arbitrary command strings.
- Bound text length and pointer deltas.
- Gate ydotool/uinput setup behind a separate installation step and explain that uinput permits synthetic input.
- Expose a one-tap emergency disable in Quickshell.

### Clipboard security

- Text and image clipboard sync are separate toggles.
- Do not sync password-manager-marked clipboard content.
- Add size limits, MIME allowlists and loop suppression by content hash/source device.
- Make clipboard history local-only unless the user opts into phone sync.

### Screen preview security

- Screenshots are on-demand by default.
- Live preview is opt-in, visible while active and automatically stops on disconnect/timeout.
- Never start recording or persistent capture silently.
- Preview uses compressed frames and bounded update rate; use screenshots for full-resolution transfer via LocalSend when needed.
- Tap-to-click is a separate, visibly enabled permission. Taps are mapped to the current preview geometry and sent through the approved virtual-pointer backend; stop accepting pointer events immediately when preview/input permission is revoked.

---

## 8. Security model — two separate trust domains

### 8.1 HyprLink trust domain

Authenticates the phone PWA to the HyprLink daemon.

- One-time pairing challenge/QR.
- Unique random token per phone/browser installation.
- Store token hashes, not plaintext tokens.
- Per-device permissions (read state, desktop actions, power, input/pointer control, clipboard, screen preview, LocalSend send requests and incoming approvals).
- Revoke one device without affecting other devices.
- HTTPS only for the phone API; local CA/trust installation must be documented.

#### Pairing and sessions

- The QR code holds the daemon URL and a random one-time secret in the URL fragment. It expires after 2 minutes, works once, and the desktop confirms the new device name.
- Issue the token as a `Secure`, `HttpOnly`, `SameSite=Strict` cookie. This also authenticates the WebSocket, which cannot set custom headers from a browser.
- Validate `Origin` and `Host` on every request and WebSocket upgrade (CSRF and DNS rebinding).
- Revocation closes that device's live sockets immediately.
- Default permissions: read state only. Power, input/pointer control, clipboard, preview, LocalSend send requests, `localsend.quick_share.request` and incoming transfer approval are separate grants. A quick-share permission lets a phone request a send; it never removes the desktop approval step. Restart and shutdown retain the additional confirmation requirement described in the feature section.

#### Certificates and addressing

- The phone must trust the HyprLink HTTPS development CA. This CA is separate from the LocalSend device certificate/private key. Keep the CA private key `0600`; installing that CA lets its holder impersonate sites trusted by the phone, so constrain it to HyprLink hostnames if the chosen tooling supports that. CA generation and host trust-store changes are approval-gated; the user performs phone trust installation manually.
- Prefer a stable `<hostname>.local` name, with a DHCP-reserved IP as fallback, both in the certificate SANs. Test name resolution on your actual phone.

### 8.2 LocalSend trust domain

Authenticates LocalSend peers using the LocalSend protocol's certificate/fingerprint mechanisms.

- Separate stable LocalSend TLS identity.
- Persistent peer fingerprints and channel state.
- Only verified/paired peers may be auto-accepted.
- Incoming request approval defaults to manual.
- Use core-provided verified `sender_fingerprint`; never pair on a self-reported value.

A device being paired to HyprLink does not automatically make it trusted for LocalSend file reception, and vice versa. The user can explicitly grant both permissions separately.

### 8.3 Threat model for local processes

**Malicious processes running as your user are out of scope.** Such a process can generally already read your files and clipboard. It can also use HyprLink's local sockets or `hyprlinkctl`, including the no-confirmation quick-share path, and so send to your phone under HyprLink's identity. The keybind is one way to invoke quick-share, not an authorization check. Socket permissions and peer-UID checks protect against other users only. The enable switch limits accidents, not a hostile process. The phone API still cannot reach the no-confirmation path.

### 8.4 General security rules

- Bind phone HTTPS to LAN interfaces only; do not expose publicly by default.
- No router port forwarding, relay service or cloud dependency.
- No arbitrary shell execution; use fixed executable + argv adapters.
- No arbitrary remote path reads/writes.
- Limit request bodies, incoming files, file count and active sessions.
- Sanitize logs; do not log file contents, tokens, private keys or clipboard payloads.
- Store secrets owner-only (`0600`) and config/state directories owner-only (`0700`).
- Keep LocalSend identity and HyprLink pairing database backed up separately.

---

## 9. State and persistence

### Bun-owned data

```text
~/.config/hyprlink/config.toml
~/.local/share/hyprlink/hyprlink.sqlite
~/.cache/hyprlink/
```

The settings file includes at least:

```toml
[share]
# Set by the user through the desktop folder picker; no assumed screenshot location.
screenshot_directory = ""
# Root for "recent downloads". Empty means the XDG Downloads directory.
downloads_directory = ""
# Stable LocalSend identity of the phone selected as the default recipient.
default_recipient_fingerprint = ""

[share.quick_share]
# User explicitly enables local keybinds; enabled actions send without a second prompt.
local_shortcuts_enabled = false
```

SQLite tables (initial scope):

- `hyprlink_devices` — paired PWA/device metadata and token hashes.
- `device_permissions` — per-device permission grants.
- `scenes` — user-defined control scenes.
- `preferences` — non-secret application settings.
- `share_artifacts` — short-lived opaque IDs, safe display metadata, canonical local paths, allowed-root/source type and expiry; include a bounded recent set of screenshots from the configured screenshot directory/cache and downloads from the configured Downloads root; use a 10-minute default expiry, prune expired entries and never expose paths through the phone API.
- `activity` — bounded diagnostic/activity events; no file contents.

### Rust-owned LocalSend data

```text
~/.local/state/hyprlink/localsend/identity.pem
~/.local/state/hyprlink/localsend/paired-v2.json
```

Rust owns LocalSend identity and peer-trust writes. Bun does not edit these files. Do not merge LocalSend fingerprints into the HyprLink token table.

### File destination

```text
~/Downloads/HyprLink/
```

The LocalSend engine creates the receive directory with restrictive permissions on first use. User can change it in settings. The engine should not assume `~/Downloads` exists or is writable.

---

## 10. Repository structure

```text
hyprlink/
├── apps/
│   ├── daemon/
│   │   └── src/
│   │       ├── main.ts
│   │       ├── config/
│   │       ├── server/               # HTTPS, REST, WebSocket
│   │       ├── auth/                 # HyprLink pairing and permissions
│   │       ├── ipc/                  # Quickshell socket + Rust RPC client
│   │       ├── state/                # snapshots, subscriptions, deltas
│   │       ├── actions/              # typed, validated action registry
│   │       ├── features/
│   │       │   ├── desktop.ts
│   │       │   ├── audio.ts
│   │       │   ├── display.ts
│   │       │   ├── input.ts
│   │       │   ├── clipboard.ts
│   │       │   ├── screen.ts
│   │       │   ├── media.ts
│   │       │   ├── notifications.ts
│   │       │   ├── radios.ts
│   │       │   └── stats.ts
│   │       ├── localsend/            # TS facade; no protocol implementation
│   │       ├── persistence/
│   │       └── util/
│   ├── cli/                          # hyprlinkctl (Bun): doctor, quick-share
│   │   └── src/main.ts
│   └── phone/
│       └── src/
│           ├── app/
│           ├── components/
│           ├── features/
│           │   ├── desk/
│           │   ├── control/
│           │   ├── bridge/
│           │   ├── input/
│           │   ├── devices/
│           │   └── system/
│           ├── hooks/
│           └── lib/
├── native/
│   └── localsend-engine/             # engine library, service binary, src/bin/engine-harness.rs
├── third_party/
│   └── localsend/                    # exact upstream commit, with license notices
├── packages/
│   └── protocol/                     # shared Zod/TS DTOs for Bun + PWA
├── quickshell/
│   ├── shell.qml
│   ├── services/
│   ├── components/
│   ├── views/
│   └── windows/
├── systemd/
│   ├── hyprlinkd.service
│   └── hyprlink-engine.service
├── scripts/
│   ├── install.sh
│   ├── uninstall.sh
│   └── doctor.sh
├── tests/
│   ├── integration/
│   ├── protocol/
│   └── fixtures/
├── Cargo.toml                        # Rust workspace
├── package.json                      # Bun workspace
├── LICENSE
├── THIRD_PARTY_NOTICES.md
└── README.md
```

---

## 11. Build and runtime environment

### Desktop target

- Arch Linux.
- Hyprland session.
- Quickshell 0.3.2.
- Caelestia theme integration.
- Bun stable and TypeScript.
- Rust stable toolchain and Cargo.
- OpenSSL tooling only if needed by the selected LocalSend identity/cert workflow; prefer the pinned core's certificate APIs.

### User services and session environment

`hyprlinkd.service` and `hyprlink-engine.service` run as the logged-in user; no system-wide daemon and no root-owned listener. They have deliberately different environment requirements:

- **`hyprlink-engine.service`:** network/protocol process. It needs the user's runtime directory for its private Unix socket, but it does not need `WAYLAND_DISPLAY` or `HYPRLAND_INSTANCE_SIGNATURE`, must not depend on `graphical-session.target`, and must never call Hyprland or Wayland tools. It can remain alive while the desktop UI daemon restarts.
- **`hyprlinkd.service`:** graphical-session daemon. It needs `XDG_RUNTIME_DIR`, `WAYLAND_DISPLAY` and `HYPRLAND_INSTANCE_SIGNATURE` for Hyprland/Wayland adapters. Start it only after the session has imported those variables into the systemd user manager.

A Hyprland session startup hook may import the variables and then start the daemon, for example:

```sh
dbus-update-activation-environment --systemd WAYLAND_DISPLAY HYPRLAND_INSTANCE_SIGNATURE XDG_RUNTIME_DIR
systemctl --user start hyprlink-engine.service hyprlinkd.service
```

Alternatively, enable the engine independently for the user and start only `hyprlinkd.service` from the graphical session. Do not hard-code a stale Wayland display name or Hyprland instance signature into a unit file. `hyprlinkd` should declare ordering after `graphical-session.target`; it may want the engine, but it must still start in a degraded state and reconnect with bounded backoff if the engine is unavailable. The engine should use normal systemd restart/backoff settings rather than a hand-written supervisor.

On daemon startup:

1. Validate `XDG_RUNTIME_DIR`, `WAYLAND_DISPLAY` and `HYPRLAND_INSTANCE_SIGNATURE`.
2. Create private runtime sockets with owner-only permissions.
3. Connect to the engine socket and complete the version handshake. If it is down, run with file sharing marked unavailable and reconnect with bounded backoff.
4. Start HTTPS/REST/WebSocket endpoints.
5. Start Hyprland event subscription and optional Linux adapters.
6. Publish pairing QR and status information for Quickshell.

On engine startup, load the persistent LocalSend identity, initialize discovery and the protocol listener, then expose the private RPC socket. If no daemon is connected, retain safe active-transfer state but decline new inbound requests according to the approval policy. On shutdown, each unit stops accepting new work; the engine waits for active transfers to finish or cancels them safely according to policy, closes sockets and flushes state. This is the service-mode rule; see "Approval controller by mode" in Section 4.4.

### Network ports

- HyprLink phone API: configurable HTTPS port (initial default `4443`).
- LocalSend: default advertised TCP port `53317` and UDP multicast port `53317`; support configuration if occupied.
- With a firewall active, LocalSend needs TCP and UDP 53317 and the phone API needs TCP 4443.
- Only open firewall rules when a firewall is active and the user chooses to enable LAN sharing. Do not silently modify firewall rules.
- Explain that Wi-Fi client/AP isolation can prevent LAN discovery.

---

## 12. Test strategy and acceptance criteria

### LocalSend engine tests (agent-run; local/test peer only)

- Pinned core dependency compiles with only selected Cargo features.
- Stable LocalSend identity/fingerprint survives restart.
- Device discovery works on IPv4 multicast; test IPv6 where supported.
- Device update/expiry and network-interface changes are handled.
- Send and receive against a local/test peer; do not represent this as official-phone interoperability.
- Exercise images, PDFs, Unicode filenames, large files and directory trees using controlled test fixtures.
- Official LocalSend mobile-app interoperability is a user-run manual test listed below, after a usable build exists.
- Reject unverified sender auto-accept.
- Verified paired peer auto-accept only when explicitly enabled.
- Decline, user cancellation, peer cancellation, network interruption and daemon restart do not leave corrupt final files.
- Checksum/integrity failure removes incomplete output.
- Simultaneous inbound requests are handled consistently with the core's one-active-session limitation.
- `ListenerFailed` is surfaced and the listener restarts with bounded backoff; persistent port conflicts become actionable diagnostics.
- `PrepareDownload`/`FileDownload` are not incorrectly handled as `ServerEventV2`; web-share events remain out of MVP scope.
- A fingerprint reported over an unverified/non-TLS connection never creates a trusted peer; only core-confirmed TLS verification can do so.
- Plain HTTP is rejected in the MVP and does not trigger a silent downgrade.
- Manual LAN IP/port entry supports outgoing transfer when multicast discovery is blocked, without claiming to restore inbound discovery.
- No large file is buffered entirely in RAM.
- Inject a read error midway through a send (a test reader that fails after N bytes), and separately an early EOF. The upload is aborted, the transfer ends `failed`, and the test peer keeps no completed file.
- Service mode with no daemon declines offers; harness mode can approve them; the service cannot be switched into harness mode.

### Bun daemon tests

- Every action has a strict Zod schema and bounds.
- No action can inject a shell command.
- HyprLink pairing, token hashing, power/input/clipboard/preview/LocalSend permission checks and revocation work.
- Screenshot discovery includes screenshots saved by other tools inside the configured screenshot directory, not only HyprLink's own cache.
- An unset or missing screenshot directory is reported clearly; no home-directory crawl occurs.
- Quick-share artifact IDs expire, cannot be used to traverse arbitrary paths, and are revalidated by the Rust engine before a send.
- Phone-originated quick-share requests always require a desktop decision; the phone cannot invoke the local no-confirmation path.
- Local shortcut sends use only the selected verified default peer and fail closed when it is unavailable.
- Offer expiry, double decisions and daemon restart mid-offer resolve exactly once.
- Rust engine restart/reconnect does not duplicate event subscriptions.
- Stale state reads cannot overwrite newer snapshots.
- Phone and Quickshell receive consistent LocalSend event projections.

### Quickshell tests/manual checks

- Socket reconnects when daemon restarts.
- No UI freeze while engine performs discovery or transfers.
- Incoming approval is visible and can accept/decline.
- Outgoing file picker targets only local desktop actions.
- Caelestia palette changes are reflected without a second theme configuration.
- Emergency remote-input disable works.
- Power dock supports lock/suspend/restart/shutdown with the required confirmation policy.
- Screen preview tap-to-click maps accurately to the active monitor and stops immediately when permission is revoked.
- Presenter timer start/pause/reset remains consistent between Quickshell and the phone.
- Screenshot-folder setting can be selected, changed and cleared; the recent-screenshot list finds external screenshots saved inside it.
- A verified default LocalSend recipient can be selected and removed.
- Configured local shortcuts send clipboard, latest screenshot or recent download without a second confirmation after the user enables them.
- No default recipient, offline recipient, unverified peer or unsupported clipboard format causes a safe failure, not a fallback send.

### PWA automated/component tests (agent-run; simulated browser)

- Pairing challenge, token handling, request schemas and permission states are covered with test fixtures.
- Live workspace/window/audio updates are rendered from mocked state/event streams.
- Permission prompts for input, clipboard and preview are shown from mocked capability state.
- LocalSend discovery and transfer activity are represented accurately from mocked engine events.
- Power actions, tappable screen preview and presenter timer obey per-device permissions.
- A phone-originated quick-share request always produces a desktop approval event and cannot invoke the local no-confirmation path, even when local shortcut sharing is enabled.
- Web Share API handoff is feature-detected; unsupported browsers show a useful LocalSend-app fallback. This does not prove that a particular physical phone exposes LocalSend as a share target.

### User-run phone validation

All physical-device checks are performed by the user after the relevant code exists. The coding agent may prepare exact steps and report what remains pending, but it must not claim these checks passed on the user's behalf. See the staged checklist in Section 13.

### Release acceptance

The first release requires **Android only**. iOS is best effort, is not an acceptance criterion and must not be claimed as supported until tested.

Do not call the first release complete until a real Android LocalSend client and the implemented HyprLink engine successfully transfer files both directions, the user-run phone checklist is complete, and the release acceptance tests pass on the actual Arch/Hyprland/Quickshell setup. A planned test, mock, static inspection or architecture statement is not a passed test.

---

## 13. Implementation milestones

### Agent-run technical spikes — prove local risks first (throwaway code, separate directory)

These spikes have **not** been run. This architecture is not evidence that they passed. Keep throwaway code under `spikes/`; do not mix experiments into production modules. Record exact commands, versions, results and blockers in `docs/spike-results.md`.

1. **LocalSend core and transport:** build the pinned crate with the intended feature set; inspect and compile against the exact pinned `ServerEventV2` and `WebDownloadEvent` signatures; verify `ListenerFailed`; test LocalSend identity persistence and TLS verification using a local/test peer. Do not claim official-phone interoperability from a mock or local harness.
2. **LocalSend receive lifecycle:** prove the one-active-upload-session behaviour, approval/decline response, safe temporary-file write/commit, cancellation and listener restart behaviour with a local test peer.
3. **Discovery and fallback:** test multicast on the desktop LAN where possible; if user approval is given, block multicast in a controlled test and verify manual LAN IP/port outbound connection. Do not alter firewall rules without separate approval.
4. **Hyprland:** switch workspaces, focus a window and subscribe to events over IPC in the installed config mode; smoke-test the Lua dispatch templates against the installed Hyprland version. Use read-only inspection first; do not edit the live config.
5. **Quickshell:** validate the intended Quickshell 0.3.2 `Socket`, newline `SplitParser` and parser `read` integration in an isolated test; verify reconnect behaviour and file-dialog choice without replacing the user's live shell.
6. **Screenshot and clipboard quick-share:** use synthetic files in a temporary test directory to prove screenshot-folder configuration, allowed-root validation, recent-file listing, clipboard-to-temporary-file conversion, expiry and cleanup. Do not scan the user's real home directory without a configured folder and explicit product behaviour.
7. **Input and preview:** first detect whether `wtype`, `ydotool` or a suitable virtual-pointer helper already exists. Test only with installed tools and current permissions. If a required package, uinput access, udev rule or group change is missing, mark this spike `BLOCKED — approval required` and ask before changing the system.
8. **HTTPS development CA:** distinguish the HyprLink phone-API CA from the separate LocalSend identity certificate. If generating a local development CA or changing any host trust store is required, ask first. Never install a CA on the user's phone; phone trust setup is user-run.
9. **Service lifecycle:** write and statically validate project unit files first. Ask before installing, enabling, starting, stopping or restarting any live systemd user unit. Once approved, test the engine without graphical variables and the daemon with the graphical-session environment.

**User-run phone validation — not a coding-agent spike:** provide separate steps at the phase where each feature exists.

- **After Phase 1 (LocalSend engine):** the user runs `engine-harness` (with approval for the LAN listener), opens the LocalSend mobile app on the target phone, confirms encryption/HTTPS is enabled, sends files phone-to-desktop, then sends files desktop-to-phone. Record phone model/OS, LocalSend app version, transfer direction, file types/sizes and observed result. A local test peer does not substitute for this check.
- **After Phase 3 (PWA and phone API):** the user follows the generated instructions to trust the HyprLink development CA on the target phone if required, opens the exact HTTPS URL, verifies the certificate/hostname, scans the pairing QR, confirms pairing, checks foreground WebSocket updates/reconnect, tests browser background/resume behaviour and verifies permission prompts/revocation. The agent must distinguish limitations caused by browser background suspension from server failures.
- **After Phase 2 (local quick-share):** the user copies text, an image and a file, takes a screenshot with Caelestia or another external tool, saved into the configured screenshot folder (not HyprLink's cache), and sends each to the phone with a keybind. Confirm the phone received that exact screenshot. Also check that password-manager content is refused.
- **After Phase 5 (quick-share request flow):** the user sends a quick-share request from the PWA, checks that the desktop approval card shows the correct artifact, recipient and requesting phone, then tests both approve and decline. Repeat with the local no-confirmation shortcut setting (from Phase 2) enabled and verify that a phone request still cannot bypass the desktop decision. Verify that no file is sent when the desktop approval surface is unavailable.
- **Optional PWA handoff:** the user tests Web Share API file handoff on the actual browser and confirms whether LocalSend appears as a share target. If it does not, the PWA must show the documented manual LocalSend-app fallback.

The coding agent may prepare scripts, a checklist and recovery instructions, but must not operate the user's phone or claim these checks passed until the user reports the results.

**Approval protocol for system changes:** before each distinct gated action, ask the user and wait. A request must state (a) the exact action/command/package/rule/service/CA operation, (b) why it is needed, (c) what system state it changes, and (d) how to reverse it. Ask separately before each package installation, CA generation or trust-store import, input/uinput/udev permission change, systemd install/enable/start/stop/restart, starting a listener that binds to a LAN interface, or firewall rule. Do not bundle several changes into one approval and do not infer approval from an earlier unrelated approval. If declined or unanswered, mark only the affected spike `BLOCKED — user approval not granted` and continue independent read-only or local checks. Never weaken the architecture or mark a blocked test passed to get around the missing permission.

**Evidence format:** record purpose, machine/software versions, exact commands, observed result, `PASS` / `FAIL` / `BLOCKED — approval required` / `USER TEST PENDING`, logs or screenshots where useful, and any architecture change required. Do not paste secrets, tokens, private keys or CA private material.

**Exit criteria:** agent-run spikes have factual evidence or an explicit blocked status; no unapproved system changes were made; blockers that invalidate the design are resolved or scoped out. Phone tests remain pending until the user runs the checklist after a usable build. Also inspect the pinned CLI source for reusable headless-receive orchestration without depending on CLI internals as a library API.

### Phase 0 — repository and tooling foundation

- Create Bun and Cargo workspace skeletons.
- Add the pinned LocalSend source and third-party notices.
- Implement logging, typed config, process supervision, versioned IPC types and `hyprlinkctl doctor`.
- Create `apps/cli`, the `hyprlinkctl` entry point. It talks to the daemon socket; `doctor` also works when the daemon is down. The installer puts it on `PATH`.
- Add CI for `bun test`, TypeScript checks, `cargo fmt`, `cargo clippy` and Rust tests.
- No changes to the live Quickshell configuration.

**Exit criteria:** clean checkout builds the TypeScript daemon and Rust sidecar; doctor reports actual platform capabilities.

### Phase 1 — LocalSend engine proof of compatibility

- Link the pinned official core crate with the minimal `discovery` feature set.
- Implement persistent LocalSend identity.
- Start the LocalSend server and multicast discovery.
- Implement device event projection.
- Implement receive request approval, safe file writes and progress.
- Implement outgoing send workflow and cancellation.
- Add reproducible local/test-peer integration tests.
- Build `engine-harness`, a development-only terminal program that drives the engine library directly: list peers, approve or decline each incoming offer, and send a chosen file. It never auto-accepts, is not installed or run as a service, and opens no control socket.
- Prepare a user-run checklist for real LocalSend mobile-app interoperability in both directions.

**Exit criteria:** local engine tests pass, and user-run real-device LocalSend interoperability is recorded separately. Do not label the mobile interoperability check complete until the user reports it. This must work without installing/running the separate LocalSend desktop GUI.

### Phase 2 — daemon and Quickshell integration

- Add both user units and the daemon-to-engine reconnect.
- Implement Unix-socket RPC/event bridge.
- Build QML status, discovered-device list, incoming approval and outgoing picker.
- Add receive folder and engine settings.
- Add local quick-share: `hyprlinkctl quick-share` for clipboard, latest screenshot and recent download, with the screenshot-folder setting, default recipient, enable switch, sensitive-content refusal and keybind snippet.

**Exit criteria:** file sharing can be operated and monitored from native Quickshell. A keybind sends each of the three sources to a local test peer; the user confirms it on the real phone.

### Phase 3 — Hyprland remote foundation

- Hyprland IPC wrapper and event subscriptions.
- Workspace/window/monitor state.
- Action registry and phone pairing.
- HTTPS, WebSocket and PWA baseline.

**Exit criteria:** automated pairing/action tests pass; the target phone's real HTTPS pairing and workspace-control test is recorded separately by the user before real-phone compatibility is claimed.

### Phase 4 — desktop controls and input

- Audio, microphone, built-in/external brightness, night light, scenes and power dock.
- Optional touchpad, keyboard, clicks, tap-to-click preview and presenter mode/timer controls.
- Input permissions and emergency disable.

**Exit criteria:** core remote controls work with explicit capability reporting.

### Phase 5 — Bridge and system features

- Clipboard text/image sync and history.
- Screenshot and opt-in live preview, including permission-gated tap-to-click.
- Add phone-originated quick-share requests with desktop approval.
- Media, notifications, DND, radios and system stats.
- LocalSend event/activity integration into the PWA.

**Exit criteria:** feature parity with the important hypr-remote areas, with honest UI for unsupported dependencies.

### Phase 6 — hardening and release

- Security review of all IPC/network boundaries.
- End-to-end tests and recovery tests.
- Installer/uninstaller, service management, backups and upgrade policy.
- Documentation, screenshots, capability matrix and troubleshooting guide.

**Exit criteria:** reproducible install/uninstall and all release acceptance criteria pass.

---

## 14. Coding-agent execution rules

1. Read this architecture and the pinned LocalSend source before editing.
2. Implement one phase at a time. Do not jump ahead or create placeholder pages for unfinished features.
3. Never modify the user's live Quickshell/Caelestia config during early phases.
4. Keep the LocalSend adapter behind its own Rust module boundary; do not leak core types into the Bun/PWA contract.
5. Do not update LocalSend upstream revision without a separate compatibility task and real-client tests.
6. Before each system-changing action, ask for separate explicit approval and wait. This includes each package install/upgrade, local development-CA generation or trust-store import, input-tool/uinput/udev/group permission change, systemd unit install/enable/start/stop/restart, starting a LAN-facing listener, and firewall rule. State the exact command/action, reason, impact and rollback. A prior approval for one action does not approve another. If declined or unanswered, mark the affected check blocked and continue independent work.
7. Never run destructive commands or overwrite user data.
8. For every phase, provide changed files, commands run, test results, manual validation steps and rollback instructions.
9. Do not claim phone/PWA LocalSend file sharing is native protocol participation. The PWA displays engine events and hands files to the platform share sheet/LocalSend app where supported.
10. Treat protocol and security failures as blockers, not warnings to silence.
11. Do not collapse `ServerEventV2` and `WebDownloadEvent`; use only the event type defined by the pinned core source.
12. Never mark a LocalSend peer verified from a fingerprint field alone; require core-confirmed TLS certificate verification. Do not add HTTP fallback without a separate approved security change.
13. Keep the engine independent of Wayland/Hyprland session variables; only `hyprlinkd` owns desktop-session integration.
14. Record real agent-run spike evidence in `docs/spike-results.md` before Phase 0 scaffolding; phone checks are user-run later and must not be represented as completed.
15. The configured screenshot directory is an explicit allowlisted root. Do not assume all screenshots are in HyprLink's own cache.
16. Local desktop quick-share and phone-originated quick-share are separate trust paths: local shortcuts may send immediately after explicit enablement; phone-originated requests always require desktop approval.
17. Do not describe planned integrations, unit files, tests or phone checks as implemented or passed without actual evidence.

### Phase 0 kickoff prompt

> Read `HyprLink-Architecture-v3.6.md` and inspect the pinned LocalSend source before changing code. This repository is starting from an architecture document; do not assume any HyprLink code, service, CA, UI, test result or spike result already exists. First perform the agent-run Section 13 spikes in an isolated `spikes/` directory. Do not run physical-phone tests: provide those as a user-run checklist for after a usable Phase 1/3 build exists. Record exact commands, versions, observed results and blockers in `docs/spike-results.md`; never claim a mock/local test proves real phone interoperability.
>
> Before each system-changing action, stop and ask the user separately. This includes package installation/upgrades, generating a local HyprLink development CA or importing it into a host trust store, installing/configuring input tools or uinput/udev permissions, installing/enabling/starting/stopping/restarting systemd user units, and adding firewall rules. Each request must include the exact action/command, reason, impact and rollback. If approval is declined or not granted, record the related spike as blocked and continue independent read-only/local checks. Do not bundle approvals. Never install a CA on the phone; that is part of the user's manual phone-validation checklist. The LocalSend device certificate remains separate from the HyprLink HTTPS development CA.
>
> If a blocker invalidates the design (especially LocalSend TLS identity verification, exact event signatures, Quickshell socket framing or file-path validation), stop and update the architecture before scaffolding. Once agent-run design spikes are either passed or explicitly blocked without a design-invalidating failure, implement Phase 0 only: create the Bun/Cargo workspace skeleton, pin the exact LocalSend upstream revision documented in the architecture, preserve Apache-2.0 notices, implement typed config/logging/process-supervision foundations, versioned IPC DTOs, CI checks and `hyprlinkctl doctor`. Target Arch Linux, Hyprland, Quickshell 0.3.2 and Caelestia. Do not implement placeholder UI. Do not modify live Quickshell/Hyprland configuration or live systemd state without the separate approval above. Finish with the build/test results actually observed, exact Arch commands, changed-file summary, known blocked checks and rollback instructions. Do not begin Phase 1 until Phase 0 passes.

---

## 15. Upstream references

### LocalSend

- Main repository: https://github.com/localsend/localsend
- Pinned upstream revision: https://github.com/localsend/localsend/tree/c9c3e3fc01fbf96a835838b067a30f51787344bc
- Rust core crate manifest: https://github.com/localsend/localsend/blob/c9c3e3fc01fbf96a835838b067a30f51787344bc/packages/core/Cargo.toml
- Core public exports: https://github.com/localsend/localsend/blob/c9c3e3fc01fbf96a835838b067a30f51787344bc/packages/core/src/lib.rs
- LocalSend v2 server event definitions: https://github.com/localsend/localsend/blob/c9c3e3fc01fbf96a835838b067a30f51787344bc/packages/core/src/http/server/v2.rs
- Separate web-download event definitions: https://github.com/localsend/localsend/blob/c9c3e3fc01fbf96a835838b067a30f51787344bc/packages/core/src/http/server/web.rs
- CLI application orchestration reference: https://github.com/localsend/localsend/tree/c9c3e3fc01fbf96a835838b067a30f51787344bc/cli/src/app
- CLI identity persistence reference: https://github.com/localsend/localsend/blob/c9c3e3fc01fbf96a835838b067a30f51787344bc/cli/src/storage/identity.rs
- Official LocalSend Protocol v2.2: https://github.com/localsend/protocol/blob/main/README.md
- LocalSend license: https://github.com/localsend/localsend/blob/c9c3e3fc01fbf96a835838b067a30f51787344bc/LICENSE

### Quickshell

- Quickshell 0.3.2 Unix socket type: https://quickshell.org/docs/v0.3.2/types/Quickshell.Io/Socket/
- Quickshell 0.3.2 introduction: https://quickshell.org/docs/v0.3.2/guide/introduction/

### Original remote reference

- https://github.com/uzayr-iqbal-hamid/hypr-remote

---

**Architecture summary:** Bun owns application logic, a Rust sidecar embeds the LocalSend core, Quickshell is the desktop UI and a React PWA is the phone remote. File bytes travel only over LocalSend. This is a design, not an implementation.
