# hyprlink-ls-engine

Rust sidecar of HyprLink. It embeds the official LocalSend Rust core and owns
the LocalSend identity, discovery, protocol listener and transfer lifecycle.
It is independent of Quickshell and of the phone-facing HTTP server: the Bun
daemon talks to it over a private, versioned Unix-socket IPC.

## Upstream pin

- LocalSend: <https://github.com/localsend/localsend>
- Revision: `c9c3e3fc01fbf96a835838b067a30f51787344bc`
- Core crate: `third_party/localsend/packages/core`
- Cargo features: `discovery` (`default-features = false`)
- License: Apache-2.0 (upstream `LICENSE` preserved in the checkout; see
  `THIRD_PARTY_NOTICES.md` at the repository root)

The machine-readable pin lives in `deps.json`. Do not update the revision
without a separate compatibility task and real-client tests.

## Layout

```text
src/main.rs            service binary entry point (ApprovalMode::Service)
src/bin/engine-harness.rs
                       development-only interactive harness
src/lib.rs             library root
src/engine.rs          runtime, listener supervision, IPC dispatch
src/config.rs          typed environment configuration
src/identity.rs        persistent LocalSend certificate/private key
src/pairing.rs         paired-v2.json peer trust records
src/discovery.rs       core DiscoveryHandle adapter + manual fallback
src/receive.rs         incoming v2 lifecycle, approval, safe writes
src/send.rs            outgoing transfers with exact byte accounting
src/safe_fs.rs         openat2-based opening, sanitizing, atomic publish
src/transfer.rs        transfer registry, progress/speed, events
src/events.rs          broadcast event sink
src/mode.rs            explicit approval mode (Service | Harness)
src/ipc.rs             versioned NDJSON envelopes and framing
src/logging.rs         tracing setup
tests/                 IPC and two-engine LocalSend integration tests
```

## Runtime data

```text
~/.local/state/hyprlink/localsend/identity.pem   # cert + key, mode 0600
~/.local/state/hyprlink/localsend/paired-v2.json  # verified peer fingerprints
~/Downloads/HyprLink/                            # receive directory (0700)
$XDG_RUNTIME_DIR/hyprlink/localsend.sock          # private IPC socket (0600)
```

The LocalSend identity is separate from HyprLink's phone pairing tokens and
from the HyprLink HTTPS development CA. Regenerating `identity.pem` changes the
device fingerprint and invalidates peer trust.

## Configuration

Environment only; the engine never reads Wayland/Hyprland session variables.

| Variable | Default |
|---|---|
| `HYPRLINK_ENGINE_SOCKET` | `$XDG_RUNTIME_DIR/hyprlink/localsend.sock` |
| `HYPRLINK_LOG_LEVEL` | `info` |
| `HYPRLINK_LOCALSEND_ALIAS` | `HyprLink · <hostname>` |
| `HYPRLINK_LOCALSEND_PORT` | `53317` (TCP, TLS; `0` picks a free port) |
| `HYPRLINK_LOCALSEND_MULTICAST_PORT` | `53317` (UDP) |
| `HYPRLINK_LOCALSEND_STATE_DIR` | `~/.local/state/hyprlink/localsend` |
| `HYPRLINK_RECEIVE_DIR` | `~/Downloads/HyprLink` |
| `HYPRLINK_OFFER_TIMEOUT_SECS` | `60` |
| `HYPRLINK_DEVICE_EXPIRY_SECS` | `300` |
| `HYPRLINK_MAX_FILE_BYTES` | `8589934592` |
| `HYPRLINK_MAX_REQUEST_BYTES` | `17179869184` |
| `HYPRLINK_MAX_FILES_PER_REQUEST` | `1000` |
| `HYPRLINK_MIN_FREE_BYTES` | `268435456` |
| `HYPRLINK_AUTO_ACCEPT_PAIRED` | `false` |

## Modes

- **Service** (`hyprlink-ls-engine`): serves the private IPC socket. Incoming
  offers are decided by an authorized daemon client; without a connected
  client they are declined. This is the only installed mode.
- **Harness** (`engine-harness`): drives the library directly, asks for every
  offer on the terminal, opens no control socket and is never installed. It
  refuses to run without an interactive stdin and declines pending offers on
  EOF or input error.

## Build and run

```sh
cargo build -p hyprlink-ls-engine
cargo run -p hyprlink-ls-engine --bin engine-harness
cargo test -p hyprlink-ls-engine
```

Harness commands: `help`, `status`, `devices`, `discover <ip> <port>`,
`send <fingerprint> <path>...`, `send-ip <ip> <port> <path>...`, `offers`,
`accept <requestId> [fileId...]`, `decline <requestId>`, `transfers`,
`cancel <transferId>`, `refresh`, `quit`.

## Known limitations

- Multicast discovery is not exercised in this development environment
  (multicast socket options are unavailable in the container). Manual
  IP/port discovery is the tested fallback; live multicast remains a
  user-run LAN check.
- Interoperability with the official LocalSend mobile app is a user-run
  phone check, not an automated test.
- Listener-failure restart is implemented with bounded backoff but is not
  runtime-injected in tests; an occupied port is covered.
- Orphaned `.hyprlink-partial-*` files from a hard crash are not swept on the
  next start; normal failures and cancellations remove them.
