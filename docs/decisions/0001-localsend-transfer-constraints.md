# Decision note 0001: LocalSend transfer constraints for Phase 1

Status: recorded for Phase 1 planning. This note does not modify the frozen
architecture v3.6; it records verified behaviour of the pinned LocalSend core
and the implementation rules that follow from it.

Upstream: `https://github.com/localsend/localsend` at
`c9c3e3fc01fbf96a835838b067a30f51787344bc`, crate
`third_party/localsend/packages/core`, features `discovery`
(`default-features = false`).

## 1. Inbound upload sessions cannot be queued or deferred

Evidence (`packages/core/src/http/server/v2.rs`, `prepare_upload`):

- The single session slot is claimed before the application sees the request
  (slot claim around lines 291-305, `ServerEventV2::PrepareUpload` emitted
  around lines 311-318).
- If the slot is occupied, the core itself answers
  `409 CONFLICT` with `"Blocked by another session"`; the engine never
  receives an event for the excess sender.
- The slot is held while the application is still deciding (`Pending`), and is
  freed on decline/abort (`PendingSessionGuard`, `clear_pending_session`).

Consequences:

- The architecture's "decline or defer excess requests" (§1, §4.6) cannot be
  implemented as written. The engine can only present one inbound offer at a
  time; the core declines the rest with 409.
- The UI must show a busy state rather than a queue. Do not build a fake
  parallel queue on top of a single-session core.
- The configurable offer timeout (default 60 s) matters: while an offer waits
  for approval, every other sender is rejected. Resolve offers promptly.
- Phase 1 acceptance should assert the 409 behaviour for a simultaneous
  second sender as the consistent handling of the limitation.

## 2. Streaming sends must detect read failures themselves

Evidence:

- `packages/core/src/model/transfer.rs:29-40`: `FileContent` is
  `Stream(mpsc::Receiver<Bytes>)`, `Path(PathBuf)` or Android-only `Fd`.
- `transfer.rs:54-59`: every `Stream` item is mapped with `.map(Ok)`; the
  channel item type is `Bytes`, so an I/O error cannot be delivered through it.
- `transfer.rs:104-132` and the `unopenable_path_fails_the_stream` test:
  `Path` *does* yield a final `Err(std::io::Error)` on open/read failure, and
  `http/client/mod.rs:189-207` maps `chunk?`, so a `Path` error aborts the
  request body.
- `packages/core/src/crypto/hash.rs`: hashing a `Stream` reads until the
  channel closes and does not compare against the declared size, so an
  early-closed stream still produces a "valid" hash of partial content.

The architecture (§4.5) forbids passing the original path to
`FileContent::Path` because of check-then-reopen races. Phase 1 therefore uses
`Stream` and must implement the mitigations itself:

- Open each file once (`openat2` with the documented `RESOLVE_*` flags), `fstat`
  the open handle and stream from that same handle.
- Count delivered bytes against the `fstat` size.
- On read error, early EOF or size change: record the failure and cancel that
  upload's cancellation token **before** dropping the channel sender.
- A transfer is `completed` only when exactly the declared bytes were delivered
  without error **and** the upload request succeeded.
- A recorded read failure wins over an HTTP success; report `failed` with a
  read-error reason (not user cancellation), and cancel the remote session when
  possible.
- If a checksum is computed through the core from a `Stream`, verify the byte
  count independently; the core's hash alone cannot prove completeness.
- Do not buffer whole files in memory.

## 3. Exact server API at the pin

`packages/core/src/http/server/mod.rs:217-225`:

```rust
pub async fn start_with_port(
    port: u16,
    tls_config: Option<TlsConfig>,
    info: ClientInfo,
    internal_config: Option<InternalConfig>,
    v2_config: Option<ServerConfigV2>,
    web_config: WebConfig,
    stop_rx: oneshot::Receiver<()>,
) -> anyhow::Result<ServerHandle>
```

`ServerConfigV2` (`mod.rs:40-50`): `pin: Option<String>`,
`verify_checksums: bool`, `event_tx: mpsc::Sender<ServerEventV2>`.

Rules:

- Leave `pin` unset for the MVP (if ever used, never log it).
- Set `verify_checksums: true`; a checksum supplied by the sender must be
  verified.
- Use `WebConfig::default()` (web sharing disabled, out of MVP scope).
- Configure TLS: the MVP is HTTPS-only, with no silent HTTP downgrade.

## 3a. Peer verification

`ServerEventV2` carries no TLS flag. `sender_fingerprint` is:

- `Some(cert-derived fingerprint)` when a client certificate was verified;
- the self-reported value on plain HTTP;
- `None` on TLS when the sender presented no certificate (anonymous).

The engine must derive `verified_tls` from `sender_fingerprint.is_some()`
**and** the knowledge that its own listener is TLS-only. Never infer trust
from `Option::Some` alone. `Register` events are only emitted on TLS when the
claimed fingerprint matches the certificate (and are best-effort `try_send`).

## 4. Session and listener edge cases

- `SessionEndReasonV2::Finished` means all accepted files reached a final
  state (finished *or failed*), not that every file succeeded. Track per-file
  results.
- A local `ServerHandle::cancel_v2_session()` emits no `SessionEnd`; synthesize
  the terminal event.
- `CancelReceived { ip, session_id }` must be checked against the target of
  the send session before cancelling.
- `ListenerFailed` is best-effort (`try_send`) and only covers the IPv4 accept
  loop; the server stops itself and the application must restart it with
  bounded backoff. While the listener is down, call
  `DiscoveryHandle::set_answer_announcements(false)` so the device is not
  advertised as reachable; re-enable after rebinding. Persistent port conflicts
  become actionable diagnostics instead of endless restarts.
- `FileUploadTarget::Path` is opened by the core with create/truncate and can
  follow symlinks. The engine must sanitize the name and pre-create the file
  exclusively (`create_new`) before handing the path over, or use `Stream`
  with its own handle. `Fd` is Android-only; Linux uses `Stream`.

## 5. Out of scope

`PrepareDownload` and `FileDownload` belong to `WebDownloadEvent` in
`http/server/web.rs`, not `ServerEventV2`. Web sharing stays out of the MVP and
must not be wired into the v2 upload loop.

## Open items for Phase 1

- Exercise a large `Stream` upload against a local test peer; upstream's CLI
  uses `Path` for files, so `Stream` for large uploads is unproven.
- Decide how received text messages are shown (recommended: text with a Copy
  button).
- Record a user-run phone interoperability checklist after a usable build.
