# hyprlink-ls-engine

Rust sidecar of HyprLink. It embeds the official LocalSend Rust core and owns
LocalSend identity, discovery, protocol listeners and transfer lifecycle. In
Phase 0 it provides the process skeleton, typed configuration and the
versioned IPC foundation only.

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
src/main.rs      binary entry point
src/lib.rs       library root (used by tests and, later, engine-harness)
src/engine.rs    socket lifecycle, peer credentials, request dispatch
src/config.rs    typed environment configuration
src/ipc.rs       versioned NDJSON envelopes and framing
src/logging.rs   tracing setup
tests/           integration tests against a real Unix socket
```
