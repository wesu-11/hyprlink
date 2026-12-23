# HyprLink technical spike results (Section 13)

Date: 2026-12-23
Architecture: `docs/architecture/HyprLink-Architecture-v3.6.md` (frozen; this record does evidence only).
Environment: Arch Linux (container), user `wes`, Hyprland 0.57.2 (Lua config), Quickshell 0.3.2, Rust 1.100.1, Bun 1.4.5.

Machine/software versions:

| Tool | Version |
|---|---|
| cargo | 1.100.1 (3acc79c0c 2026-11-05) |
| rustc | 1.100.1 (20ddd0171 2026-11-25) |
| rustfmt | 1.11.0 |
| clippy | 0.1.100 |
| Bun | 1.4.5+a7733435c (installed with user approval via `bun` package during this session) |
| Node | v26.15.1 |
| npm | 12.2.3 |
| quickshell | Quickshell 0.3.2 (revision 9b0f339b19057f4731bf3b48293307d7ef241671) |
| Hyprland | 0.57.2 (commit 11cbc6c577b84ffb1edf4df3fc5b6128c3ae6947) |
| git | 2.56.1 |
| openssl | 4.1.1 |
| python3 | 3.14.10 |
| systemd | 262 (262.2-1-arch) |

Upstream pin check: `git rev-parse HEAD` in the LocalSend checkout = `c9c3e3fc01fbf96a835838b067a30f51787344bc`, matching the architecture pin.

---

## Spike 1 — LocalSend core and transport (pinned crate, event APIs, TLS identity, transport)

Status: **PASS** (build + API inspection). Runtime transport tests pending (no second device).

Commands (all executed):

```sh
git clone --quiet https://github.com/localsend/localsend /tmp/opencode/localsend-upstream
cd /tmp/opencode/localsend-upstream && git checkout -q c9c3e3fc01fbf96a835838b067a30f51787344bc
git rev-parse HEAD   # c9c3e3fc01fbf96a835838b067a30f51787344bc
```

Core manifest inspection (`packages/core/Cargo.toml`): `default = []`; `discovery = ["http", "multicast"]`; `full = ["crypto","discovery","http","multicast","webrtc"]`; `http = ["crypto", ...]`; `multicast = ["if-addrs","socket2","tokio-util"]`.

Feature-graph build probe: a throwaway crate with
`localsend = { path = "../../third_party/localsend/packages/core", default-features = false, features = ["discovery"] }`
then `cargo build` in `spikes/core-feature-probe`. Observed:

```
    Finished `dev` profile [unoptimized + debuginfo] target(s) in 29.44s
```

(Re-run later against the checked-out submodule path: `Finished ... in 4.62s`, same pinned revision.)

15 upstream warnings were printed (dead-code/unused-item warnings in upstream modules); the crate compiled.

API inspection at the pinned revision (`/tmp/opencode/localsend-upstream/packages/core/src`):

- `ServerEventV2` variants and fields (src/http/server/v2.rs:31-145): `Register { ip, info }`, `PrepareUpload { session_id, ip, info, files, decision_tx }`, `FileUpload { session_id, file_id, file, target_tx }`, `SessionEnd { session_id, reason }`, `PrepareUploadAborted { session_id }`, `CancelReceived { ip, session_id }`, `ListenerFailed { error }`.
- `PrepareUploadDecisionV2 { Accept(HashSet<String>), Decline }`; `SessionEndReasonV2 { Finished, Cancelled }`.
- `FileUploadTarget` (src/http/server/common/save.rs:19-76): `Stream { binary_tx: mpsc::Sender<Bytes>, result_rx: oneshot::Receiver<Result<(), String>> }`, `Path { path, result_tx, progress_tx }`, `Fd` (android only).
- `start_with_port(port, tls_config: Option<TlsConfig>, info: ClientInfo, internal_config: Option<InternalConfig>, v2_config: Option<ServerConfigV2>, web_config: WebConfig, stop_rx: oneshot::Receiver<()>) -> anyhow::Result<ServerHandle>` (src/http/server/mod.rs:217-225). `ServerConfigV2` has `pin: Option<String>`, `verify_checksums: bool`, `event_tx: mpsc::Sender<ServerEventV2>`; the architecture's "takes a ServerConfigV2 with a pin field" is only true in the sense that the v2 config is a parameter and it has a `pin` field.
- `FileContent` (src/model/transfer.rs): `Stream(mpsc::Receiver<Bytes>)`, `Path(PathBuf)`, `Fd(RawFd)` (android only). `Stream` items are `Bytes` (no error channel); `Path` spawns a reader task and yields a final `Err(std::io::Error)` on open/read failure (see also the `unopenable_path_fails_the_stream` test in transfer.rs).
- Discovery API: `pub async fn start(config: DiscoveryConfig, stop_rx: oneshot::Receiver<()>) -> DiscoveryHandle`; `DiscoveryHandle::{announce, discover(host, port, protocol), discover_known_http_channels, discover_staged, scan_subnet, observe_inbound(device: DiscoveredDevice), report_outbound(fingerprint, channel, result), devices, unconfirmed_devices, device_by_fingerprint, wait_stopped, set_answer_announcements, multicast_error}`.
- `DiscoveryConfig { group, group_v6, port, interface_filter, device, identity, timeout, event_tx }`; `DiscoveryEvent::{Discovered, Updated, Unreachable, MulticastFailed}`.
- Multicast defaults (src/multicast/mod.rs:28,35-36): IPv4 group `224.0.0.167`, IPv6 group `ff12::fd3a:e420`.
- Identity: CLI `cli/src/storage/identity.rs` `Identity::load_or_generate(dir, alias, port)` persists cert+key in `identity.pem` (mode 0600) and derives the fingerprint from the certificate; the CLI reference is a binary crate, not a library API.
- TLS: `localsend::http::server::TlsConfig` exists; with `WebConfig::default()` client certificates are mandatory under TLS.

Blockers: none for build. Runtime LocalSend interoperability (a real or local test peer) was not exercised in this environment and is not claimed.

Architecture precision notes (informational; the frozen architecture was not edited):
- The architecture's §4.5 claim that `FileContent::Stream` wraps every chunk as success is accurate only for `Stream`; `Path` does propagate read errors.
- The architecture's description of `start_with_port` understates the real signature (seven arguments including `tls_config`, `info`, `internal_config`, `web_config`, `stop_rx`).
- The architecture's "decline or defer" for the single upload-session slot is not implementable as stated: the core claims the slot before emitting `PrepareUpload` and returns HTTP 409 to excess senders.

## Spike 2 — Receive lifecycle, approval, safe file writes, cancellation

Status: **PASS (static/reference)**; runtime receive test pending.

Commands (inspection only; no system state changed):

```sh
sed -n 1,360p /tmp/opencode/localsend-upstream/cli/src/app/receive.rs
sed -n 1,160p /tmp/opencode/localsend-upstream/cli/src/app/mod.rs
sed -n 1,160p /tmp/opencode/localsend-upstream/cli/src/util.rs
```

Observed reference behaviour of the CLI orchestration (the only reusable headless reference; it is a binary crate and must not be depended on as a library API):

- On `ServerEventV2::PrepareUpload`: `verified = self.web.is_none() && sender_fingerprint.is_some()`; unverified senders are prompted Y/N (N declines, P = accept-and-pair). The decision channel is answered with `PrepareUploadDecisionV2::Accept(ids)` or `Decline`.
- On `ServerEventV2::FileUpload`: the application creates a unique file with `File::create_new` (collision-safe, no overwrite) and answers with `FileUploadTarget::Path { path, result_tx, progress_tx }`; per-file results and the checksum are awaited before the session is finished.
- `SessionEnd` records the reason; `PrepareUploadAborted` drops the approval card; `CancelReceived` requires an IP check against the send session target before cancelling.
- A failed or short read aborts the upload: `FileContent::Path` read errors fail the request body (see spike 1). A short stream (fewer bytes than declared) must be treated by the engine as a failure, never as success.

Blockers: runtime receive against a local test peer was not performed (no second LocalSend device in this environment). No design-invalidating result.

## Spike 3 — Multicast discovery and manual IP fallback

Status: **BLOCKED (multicast unavailable in this environment)** for live multicast; manual fallback API verified statically.

Evidence:

- Multicast socket option probe: Python UDP socket attempts to set multicast options returned `Protocol not available` (`Errno 92`) for the probed groups; no live multicast test is possible here.
- API verification: `DiscoveryHandle::discover(host: &str, port: u16, protocol: ProtocolType) -> Result<Option<StatefulDevice>, ClientError>` exists at the pinned revision (discovery/mod.rs:297-305), so manual address probing does not depend on multicast.
- Default groups from source: `224.0.0.167` (IPv4), `ff12::fd3a:e420` (IPv6); default port 53317.
- No firewall changes were made (none requested or allowed).

Blockers: live multicast PASS requires a normal LAN host; manual IP/port outbound connection still needs a real test peer.

## Spike 4 — Hyprland IPC, workspace switching and event subscriptions

Status: **PASS (read-only IPC)**; workspace switching / event subscription not exercised (would change live session state; not requested).

Observed:

- `hyprctl version` → Hyprland 0.57.2 (commit 11cbc6c577b84ffb1edf4df3fc5b6128c3ae6947).
- `hyprctl workspaces`, `hyprctl monitors`, `hyprctl activewindow` returned live state (workspaces 1 and 2, monitor eDP-1, active window `OC | HyprLink Phase 0 foundation`).
- Config mode: the installed configuration is Lua (`~/.config/hypr/hyprland.lua`, `~/.config/hypr/hyprland/*.lua`). The architecture's Lua-mode dispatch rule (`hyprctl dispatch` arguments are evaluated as Lua; never interpolate free text) applies. `hyprctl getoption <name>` returned `no such option` for the names tried in this build, so it was not used as a detection mechanism.
- Hyprland IPC sockets exist under `/run/user/1000/hypr/<instance>/` (`.socket.sock`, `.socket2.sock`); a probe connected to `.socket2.sock` but received no event data during the idle probe window.
- `hyprctl dispatch` was not executed because it changes session state.

Blockers: workspace switch / focus / live event subscription require explicit approval to change session state; deferred to manual/user-run.

## Spike 5 — Quickshell 0.3.2 Unix socket and parser integration

Status: **PASS (empirical, isolated config)**

Commands:

```sh
mkdir -p spikes/quickshell-socket-probe
# shell.qml:
#   import QtQuick, Quickshell, Quickshell.Io
#   SocketServer { active: true; path: "/tmp/opencode/qsprobe/sock.sock";
#     handler: Socket { parser: SplitParser { splitMarker: "\n"; onRead: function(d){ console.log("GOTFRAME:" + d) } } } }
timeout 25 env WAYLAND_DISPLAY=wayland-1 XDG_RUNTIME_DIR=/run/user/1000 quickshell --path spikes/quickshell-socket-probe
# python3 client connects to /tmp/opencode/qsprobe/sock.sock and sends b'{"v":1,"id":"a"}\n{"v":1,"id":"b"}\n
```

Observed (quickshell 0.3.2, revision 9b0f339b19057f4731bf3b48293307d7ef241671):

- `SocketServer` created the socket file; a client connection produced handler connection (`conn changed connected=true`).
- Two newline-delimited frames sent in one write were delivered as two complete frames: `GOTFRAME:{"v":1,"id":"a"}`, `GOTFRAME:{"v":1,"id":"b"}` — the `SplitParser { splitMarker: "\n" }` split/reassembled frames correctly (a socket read does not equal one frame).
- On client disconnect the handler reported `connected=false`; a `QLocalSocket::PeerClosedError` warning appeared in Quickshell logs (cosmetic; the handler is destroyed and a new client gets a new handler instance).
- API facts (docs + source): `Socket` is a *client* (connects out to `path`); `SocketServer` listens; `DataStream.parser` must be set or no data is read; `DataStreamParser.read(data)` signal; `SplitParser.splitMarker` defaults to `"\n"`; Quickshell does not chmod socket files (mode follows umask), so a 0700 parent directory is the permission baseline.

Blockers: none for the framing requirement. The architecture's `Socket` + `SplitParser { splitMarker: "\n" }` statement matches the client API; the daemon side uses `SocketServer`.

## Spike 6 — Screenshot and clipboard quick-share using synthetic files

Status: **PASS (tool-level)**; synthetic-file lifecycle checks belong to the Phase 2 implementation.

Commands/evidence:

```sh
wl-copy "hello"; wl-paste          # round-trip: "hello"
grim /tmp/opencode/shot-test.png   # captured 131966-byte PNG
ls -la /tmp/opencode/shot-test.png
command -v grim wl-copy wl-paste cliphist
```

Observed: `wl-copy`/`wl-paste` round-trip works; `grim` captured a PNG; `cliphist` is present. No HyprLink code created or managed synthetic files yet (Phase 2 feature).

Blockers: allowed-root validation, recent-file listing, clipboard-to-temporary-file conversion, expiry and cleanup need the Phase 2 implementation; no design-invalidating finding.

## Spike 7 — Available input tools and preview capabilities

Status: **BLOCKED — approval required** for input-tool tests.

Detected tools/state:

- `ydotool` and `ydotoold` present; `ydotool key` failed: `failed to connect socket /run/user/1000/.ydotool_socket: No such file or directory` (ydotoold not running).
- `wtype` not installed.
- `/dev/input/event*` are `crw-rw---- root:input`; the current user is not in the `input` group.
- `/dev/uinput` exists (`crw-rw---- root:input`); the current user is not in the `input` group.
- `grim`, `wl-copy`, `wl-paste`, `cliphist`, `nmcli`, `bluetoothctl`, `xdg-user-dir`, `dbus-update-activation-environment`, `systemd-analyze` are installed; `wtype` is absent.

No input tool was exercised: that would require uinput/udev/group permission changes or package installation, which require separate approval.

## Spike 8 — HTTPS development CA requirements

Status: **BLOCKED — approval required** (CA generation / trust-store change not performed).

Observed:

- Tooling present: `openssl` 4.1.1.
- Requirements (static, from architecture §8.1 and §11): a separate development CA for the phone HTTPS API, distinct from the LocalSend device certificate; CA private key mode 0600; the phone must trust the CA manually (never installed on the phone by the coding agent); constrain the CA to HyprLink hostnames if the tooling supports it; include a stable `<hostname>.local` name and DHCP-reserved IP in SANs.
- The LocalSend identity certificate is separate (`~/.local/state/hyprlink/localsend/identity.pem`, mode 0600) and is produced by the pinned core/CLI identity code, not by the HyprLink CA workflow.
- No certificate or trust store was created or modified.

## Spike 9 — systemd service lifecycle and environment separation (static validation)

Status: **PASS (static only)**; no unit was installed, enabled or started.

Commands (draft units under `/tmp/opencode/systemd-probe`, not installed):

```sh
# hyprlink-engine.service: network process; no WAYLAND_DISPLAY / HYPRLAND_INSTANCE_SIGNATURE
# hyprlinkd.service: After=graphical-session.target; Wants=hyprlink-engine.service
systemd-analyze verify ./hyprlink-engine.service ./hyprlinkd.service
```

Observed output (systemd 262):

```
hyprlink-engine.service: Command /home/<user>/.local/share/hyprlink/bin/hyprlink-ls-engine is not executable: No such file or directory
hyprlinkd.service: Command /home/<user>/.local/share/hyprlink/bin/hyprlinkd is not executable: No such file or directory
verify rc=1
```

i.e. the unit syntax parsed and the only reported problems are the not-yet-existing executables. A minimal control unit (`ExecStart=/bin/true`) verified with rc=0.

Blockers: none for static validation. Installing/enabling the units requires separate approval.

---

## Phase 3 evidence (implementation, 2026-12-24)

Frozen architecture v3.6, Phase 3. Only what was actually run is recorded;
phone checks remain user-run.

### Hyprland IPC and desktop state (read-only against the live session)

Status: **PASS (read-only + approved live dispatch)**.

Commands:

```sh
# Daemon with temporary data/config/cache/state but the live session environment:
env HOME=/tmp/... XDG_CONFIG_HOME=/tmp/... XDG_DATA_HOME=/tmp/... \
    XDG_CACHE_HOME=/tmp/... XDG_STATE_HOME=/tmp/... \
    bun apps/daemon/src/main.ts --socket /tmp/.../daemon.sock \
      --engine-socket /tmp/.../localsend.sock --log-level info
# Client: hyprland.getSnapshot over the daemon Unix socket
```

Observed: `health.state = connected`, compositor `0.57.2`, active workspace
`2`, focused window address present, 3 workspaces, 3 windows, monitor
`eDP-1` (1920x1200). Event subscription succeeded on `.socket2.sock` and a
second subscriber received events while the user's daemon was running.

Live dispatch (2026-12-24, explicit user approval, production
`HyprlandActionService` with actions forced on for one-off scripts, every
change restored):

| Action | Exact Lua dispatch | Result |
|---|---|---|
| workspace.focus | `hl.dsp.focus({ workspace = 1 })` (+ back to 2) | PASS (2→1→2) |
| window.focus | `hl.dsp.focus({ window = "address:<test>" })` | PASS |
| window.toggleFloating | `hl.dsp.window.float({ action = "toggle", window = "address:<test>" })` | PASS (false→true→false) |
| window.toggleFullscreen | `hl.dsp.window.fullscreen({ mode = "fullscreen", window = "address:<test>" })` | PASS (0→2→0) |
| window.moveToWorkspace | focus + `hl.dsp.window.move({ workspace = 1 })` (+ back) | PASS (ws 2→1→2) |
| window.close | `hl.dsp.window.close({ window = "address:<test>" })` | PASS on a foot window; kitty ignored the close request |

A targeted probe with two disposable windows (focus B, target A) confirmed the
`window` argument is honoured by float/fullscreen/close even when another
window is focused.

Live REST/WebSocket path (temporary daemon on `127.0.0.1`, temp data dirs,
real Hyprland): **8/8 PASS** — HTTPS pairing, WebSocket snapshot, action with
grant (HTTP 200 and real dispatch), `state.delta` received on the phone socket,
action after permission revocation (403 `PERMISSION_DENIED`, no dispatch),
device revocation (`session.revoked`).

Bugs found and fixed by this validation:
- `hl.window.move` accepts no `window` argument; a targeted move is now a fixed
  focus (verified against `j/activewindow`) then move sequence.
- The event socket sends bare hex addresses (`5575db8df460`), not
  `0x5575db8df460`; event handlers now normalize both forms.
- A settings save rebuilt the configuration from only `share`/`localsend`,
  silently resetting `[phone]` and `[hyprland]`; unrelated sections are now
  preserved.

Not verified: the actual phone UI buttons (user-run), and dispatch templates on
other Hyprland versions.

### HTTPS development CA

Status: **PASS (temporary directories only)**; phone trust **USER TEST PENDING**.

The CA/server certificate generation, SAN coverage and rotation were exercised
by tests in `/tmp` directories only. No host trust store, phone, or live
service was touched. Android trust installation and real-phone pairing remain
in the user-run checklist.

### Quickshell pairing UI

Status: **PASS (load)**.

```sh
timeout 12 quickshell --path quickshell
```

Observed: `Configuration Loaded`, no QML errors; only the expected
`QLocalSocket::ServerNotFoundError` warnings while no daemon was running.
Rendering the QR canvas with a live challenge was not exercised at runtime.

### Pairing, REST API and WebSocket

Status: **PASS (automated, real TLS on loopback)**.

Covered by `bun test`: single-use challenges and tickets, token hashing and
persistence, rejection/expiry/reuse, rate limits, Host/Origin checks, body
limits, permission enforcement, snapshot + delta ordering, revocation closing
live sockets, restart persistence, and the full
pairing → approval → cookie → snapshot → WebSocket → Hyprland delta → action →
revocation chain. Tests bind `127.0.0.1` only; no LAN listener was started.

Final automated results for this phase: `bun test` = 234 passed, 0 failed
(38 files); `bun check` = no type errors (111 files); `cargo test --workspace` =
97 passed, 0 failed (Rust side unchanged); `cargo fmt` and `cargo clippy -D
warnings` clean (upstream LocalSend warnings only).

Real Android phone HTTPS pairing, QR scanning and browser background/resume
behaviour: **USER TEST PENDING** (see the Phase 3 phone checklist in the
architecture, Section 13).

---

## Summary table

| # | Area | Status |
|---|---|---|
| 1 | LocalSend core pin + APIs | PASS (build) / runtime pending |
| 2 | Receive lifecycle (reference) | PASS (static) / runtime pending |
| 3 | Multicast + manual fallback | BLOCKED (no multicast in env) / API verified |
| 4 | Hyprland IPC | PASS (read-only) / dispatch pending approval |
| 5 | Quickshell socket + SplitParser | PASS (empirical) |
| 6 | Screenshot/clipboard tools | PASS (tools) / lifecycle pending |
| 7 | Input tools | BLOCKED — approval required |
| 8 | HTTPS dev CA | PASS in temp dirs / phone trust user-run |
| 9 | systemd unit static validation | PASS (static) |

No physical-phone validation was performed. Mock/local harnesses are not claimed to prove real phone interoperability.
