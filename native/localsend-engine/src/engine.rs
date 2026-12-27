//! Engine process, LocalSend runtime and the private IPC surface.
//!
//! The engine owns the LocalSend identity, discovery, listener and transfer
//! lifecycle. IPC clients (the Bun daemon) see only sanitized, versioned
//! metadata through NDJSON envelopes; LocalSend core DTOs never leave this
//! crate.

use std::future::Future;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU16, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use localsend::http::server::v2::ServerEventV2;
use localsend::http::server::web::WebConfig;
use localsend::http::server::{start_with_port, ServerConfigV2, ServerHandle};
use serde::de::DeserializeOwned;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::sync::{broadcast, mpsc, oneshot, Notify};
use tokio::task::{JoinHandle, JoinSet};
use tokio_util::sync::CancellationToken;

use crate::config::{EngineConfig, LocalSendSettings};
use crate::discovery::{DiscoveryService, UnconfirmedView};
use crate::events::{channel, emit, EngineEvent, EventSink};
use crate::idempotency::{canonical_json, Begin, Cache};
use crate::identity::LocalSendIdentity;
use crate::ipc::{
    Envelope, Event, IpcError, LineFramer, Request, Response, MAX_FRAME_BYTES, PROTOCOL_VERSION,
};
use crate::mode::ApprovalMode;
use crate::pairing::PairedDevices;
use crate::receive::{
    IncomingDecision, IncomingOffer, ReceiveDeps, ReceiveService, ResolveOutcome,
};
use crate::safe_fs;
use crate::send::{SendDeps, SendService, SendTargetParams};
use crate::transfer::{TransferRecord, TransferRegistry};

pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const ENGINE_METHOD_STATUS: &str = "engine.status";
pub const ENGINE_METHOD_PING: &str = "engine.ping";
pub const ENGINE_EVENT_HELLO: &str = "engine.hello";

const CONNECT_PROBE_TIMEOUT: Duration = Duration::from_millis(500);
const ACCEPT_ERROR_PAUSE: Duration = Duration::from_millis(50);
const SERVER_EVENT_CHANNEL: usize = 32;
const MAX_LISTENER_RESTARTS: u32 = 5;
const STOP_TIMEOUT: Duration = Duration::from_secs(2);

/// State of the LocalSend listener, as shown to clients.
#[derive(Clone, Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ListenerStatus {
    pub state: String,
    pub error: Option<String>,
    pub restart_attempt: u32,
}

impl ListenerStatus {
    fn listening() -> Self {
        Self {
            state: "listening".to_string(),
            error: None,
            restart_attempt: 0,
        }
    }
}

/// Everything the IPC handlers, receive path and send path share.
pub struct Shared {
    pub config: EngineConfig,
    /// Runtime-mutable LocalSend settings, shared with the receive path.
    pub settings: Arc<Mutex<LocalSendSettings>>,
    pub mode: ApprovalMode,
    pub started_at: Instant,
    pub socket_path: PathBuf,
    pub identity: LocalSendIdentity,
    pub pairing: Arc<Mutex<PairedDevices>>,
    pub events: EventSink,
    pub transfers: Arc<TransferRegistry>,
    pub discovery: Arc<DiscoveryService>,
    pub receive: Arc<ReceiveService>,
    pub send: SendService,
    pub server: Arc<Mutex<Option<Arc<ServerHandle>>>>,
    pub http_port: Arc<AtomicU16>,
    pub clients: Arc<AtomicUsize>,
    listener: Mutex<ListenerStatus>,
    restart_listener: Notify,
    shutdown: CancellationToken,
    idempotency: Arc<Cache>,
    /// Test-only entry point for fault injection; not present in normal builds.
    #[cfg(test)]
    server_events: mpsc::Sender<ServerEventV2>,
}

impl Shared {
    pub fn listener_status(&self) -> ListenerStatus {
        self.listener.lock().unwrap().clone()
    }

    fn set_listener(&self, status: ListenerStatus) {
        *self.listener.lock().unwrap() = status;
        emit(&self.events, self.status_event());
    }

    fn mark_listener_failed(&self, error: String) {
        self.set_listener(ListenerStatus {
            state: "failed".to_string(),
            error: Some(error),
            restart_attempt: 0,
        });
    }

    /// Test-only fault injection into the server event loop.
    #[cfg(test)]
    pub(crate) fn inject_server_event(&self, event: ServerEventV2) {
        let _ = self.server_events.try_send(event);
    }

    /// Sanitized engine status. Contains no secrets and no raw peer paths.
    pub fn status(&self) -> Value {
        let listener = self.listener_status();
        let settings = self.settings.lock().unwrap().clone();
        let multicast_error = self.discovery.multicast_error();
        let device_count = self.discovery.devices().len();
        let unconfirmed_count = self.discovery.unconfirmed().len();
        let pending_count = self.receive.pending_offers().len();
        let transfer_count = self.transfers.list().len();
        let paired_device_count = self.pairing.lock().unwrap().len();
        json!({
            "alias": settings.alias,
            "fingerprint": self.identity.fingerprint(),
            "port": self.http_port.load(Ordering::SeqCst),
            "receiveDir": settings.receive_dir.display().to_string(),
            "approvalMode": match self.mode {
                ApprovalMode::Service => "service",
                ApprovalMode::Harness => "harness",
            },
            "approvalClients": self.clients.load(Ordering::SeqCst),
            "listener": {
                "state": listener.state,
                "error": listener.error,
                "restartAttempt": listener.restart_attempt,
            },
            "discovery": {
                "multicastError": multicast_error,
                "deviceCount": device_count,
                "unconfirmedCount": unconfirmed_count,
            },
            "incoming": {
                "pendingCount": pending_count,
            },
            "transferCount": transfer_count,
            "pairedDeviceCount": paired_device_count,
            "autoAcceptPaired": settings.auto_accept_paired,
            "offerTimeoutSecs": settings.offer_timeout.as_secs(),
            "shareRootCount": self.send.share_root_count(),
        })
    }

    pub fn status_event(&self) -> EngineEvent {
        EngineEvent::new("localsend.status", self.status())
    }

    /// Snapshot sent to every new IPC connection before live events.
    pub fn snapshot(&self) -> EngineEvent {
        EngineEvent::new(
            "localsend.snapshot",
            json!({
                "devices": self.discovery.devices(),
                "unconfirmed": self.discovery.unconfirmed(),
                "incoming": self.receive.pending_offers(),
                "transfers": self.transfers.list(),
                "status": self.status(),
            }),
        )
    }
}

/// Engine facade. `ApprovalMode` must be chosen explicitly by the caller.
pub struct Engine {
    config: EngineConfig,
    mode: ApprovalMode,
    started_at: Instant,
}

impl Engine {
    pub fn new(config: EngineConfig, mode: ApprovalMode) -> Self {
        Self {
            config,
            mode,
            started_at: Instant::now(),
        }
    }

    pub fn socket_path(&self) -> &Path {
        &self.config.socket_path
    }

    /// Runs until `shutdown` resolves, cleaning up the socket and listeners.
    pub async fn run(self, shutdown: impl Future<Output = ()> + Send) -> Result<()> {
        let handle = self.start().await?;
        handle.wait(shutdown).await
    }

    /// Starts the LocalSend runtime (and, in service mode, the IPC socket)
    /// and returns a control handle.
    pub async fn start(self) -> Result<EngineHandle> {
        let settings = self.config.localsend.clone();
        // Creates the receive root (0700) before any space check or offer.
        prepare_receive_dir(&settings.receive_dir)?;
        // Crash recovery: remove only old partial files inside the receive
        // root. Recent ones may belong to another running instance.
        let cleanup =
            safe_fs::cleanup_partial_files(&settings.receive_dir, safe_fs::PARTIAL_MAX_AGE);
        if cleanup.removed > 0 {
            tracing::warn!(
                removed = cleanup.removed,
                bytes = cleanup.bytes,
                "removed orphaned partial receive files"
            );
        }
        let (events, _) = channel();
        let transfers = Arc::new(TransferRegistry::new());
        let pairing = Arc::new(Mutex::new(PairedDevices::load(&settings.state_dir)?));
        let identity = LocalSendIdentity::load_or_generate(&settings.state_dir)?;
        let clients = Arc::new(AtomicUsize::new(0));
        let http_port = Arc::new(AtomicU16::new(0));
        let server_slot: Arc<Mutex<Option<Arc<ServerHandle>>>> = Arc::new(Mutex::new(None));
        let shutdown = CancellationToken::new();

        // LocalSend listener first: discovery must advertise the port the OS
        // actually assigned (relevant when the configured port is 0).
        let (server_tx, server_rx) = mpsc::channel::<ServerEventV2>(SERVER_EVENT_CHANNEL);
        let (server, server_stop_tx) = bind_listener(&settings, &identity, server_tx.clone())
            .await
            .context("could not start the LocalSend listener")?;
        let bound_port = server.port();
        http_port.store(bound_port, Ordering::SeqCst);
        *server_slot.lock().unwrap() = Some(Arc::new(server));

        let discovery = Arc::new(
            DiscoveryService::start(&identity, &settings, bound_port, events.clone()).await?,
        );

        // Runtime-mutable LocalSend settings (receive folder, auto-accept,
        // offer timeout) are shared by the IPC handlers and the receive path.
        let runtime_settings = Arc::new(Mutex::new(settings.clone()));

        let receive = Arc::new(ReceiveService::new(ReceiveDeps {
            settings: runtime_settings.clone(),
            mode: self.mode,
            events: events.clone(),
            transfers: transfers.clone(),
            pairing: pairing.clone(),
            discovery: discovery.clone(),
            server: server_slot.clone(),
            clients: clients.clone(),
            identity: identity.clone(),
        }));
        let send = SendService::new(SendDeps {
            settings,
            events: events.clone(),
            transfers: transfers.clone(),
            discovery: discovery.clone(),
            identity: identity.clone(),
            http_port: http_port.clone(),
            pairing: pairing.clone(),
        });

        let shared = Arc::new(Shared {
            config: self.config.clone(),
            settings: runtime_settings,
            mode: self.mode,
            started_at: self.started_at,
            socket_path: self.config.socket_path.clone(),
            identity,
            pairing,
            events: events.clone(),
            transfers,
            discovery: discovery.clone(),
            receive: receive.clone(),
            send,
            server: server_slot,
            http_port,
            clients,
            listener: Mutex::new(ListenerStatus::listening()),
            restart_listener: Notify::new(),
            shutdown: shutdown.clone(),
            idempotency: Arc::new(Cache::new()),
            #[cfg(test)]
            server_events: server_tx.clone(),
        });

        // Service mode serves the private IPC socket; harness mode never
        // opens one. Bind before spawning any task: a socket that is already
        // in use is a startup error, and nothing is left running on failure.
        let ipc = if self.mode == ApprovalMode::Service {
            Some((
                bind_ipc(&self.config.socket_path).await?,
                self.config.socket_path.clone(),
            ))
        } else {
            None
        };

        let mut tasks: Vec<JoinHandle<()>> = Vec::new();

        // The server event loop also supervises listener restarts.
        tasks.push(tokio::spawn(run_server_loop(
            shared.clone(),
            server_rx,
            ListenerRuntime {
                stop_tx: Some(server_stop_tx),
                handle: shared.server.lock().unwrap().clone(),
            },
            server_tx,
        )));

        let expiry = receive.start_expiry(shutdown.clone());
        tasks.push(expiry);

        if let Some((listener, socket_path)) = ipc {
            let shared = shared.clone();
            tasks.push(tokio::spawn(async move {
                serve_ipc(listener, socket_path, shared).await;
            }));
        }

        emit(&shared.events, shared.status_event());

        Ok(EngineHandle {
            shared,
            tasks: Mutex::new(tasks),
        })
    }
}

/// Handle to a running engine: controls it and shuts it down.
pub struct EngineHandle {
    shared: Arc<Shared>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
}

impl EngineHandle {
    pub fn shared(&self) -> Arc<Shared> {
        self.shared.clone()
    }

    pub fn subscribe(&self) -> broadcast::Receiver<EngineEvent> {
        self.shared.events.subscribe()
    }

    pub fn status(&self) -> Value {
        self.shared.status()
    }

    pub fn devices(&self) -> Vec<crate::discovery::DeviceView> {
        self.shared.discovery.devices()
    }

    pub fn unconfirmed(&self) -> Vec<UnconfirmedView> {
        self.shared.discovery.unconfirmed()
    }

    pub fn pending_offers(&self) -> Vec<IncomingOffer> {
        self.shared.receive.pending_offers()
    }

    pub fn transfers(&self) -> Vec<TransferRecord> {
        self.shared.transfers.list()
    }

    pub fn resolve_incoming(&self, request_id: &str, decision: IncomingDecision) -> ResolveOutcome {
        self.shared.receive.resolve_incoming(request_id, decision)
    }

    pub fn decline_all_pending(&self, reason: &str) -> usize {
        self.shared.receive.decline_all_pending(reason)
    }

    pub async fn discover_manual(
        &self,
        host: &str,
        port: u16,
    ) -> Result<crate::discovery::DeviceView, String> {
        self.shared.discovery.discover_manual(host, port).await
    }

    pub fn refresh_discovery(&self) {
        let known = self.shared.pairing.lock().unwrap().known_http_channels();
        self.shared.discovery.refresh(known);
    }

    pub async fn send_files(
        &self,
        target: SendTargetParams,
        paths: Vec<PathBuf>,
    ) -> Result<String, String> {
        self.shared.send.send_files(target, paths).await
    }

    /// Cancels an incoming or outgoing transfer by id.
    pub async fn cancel_transfer(&self, transfer_id: &str) -> bool {
        if self.shared.send.cancel_transfer(transfer_id) {
            return true;
        }
        self.shared.receive.cancel_incoming(transfer_id).await
    }

    pub fn paired_devices(&self) -> Vec<Value> {
        self.shared
            .pairing
            .lock()
            .unwrap()
            .iter()
            .map(|(fingerprint, device)| {
                json!({
                    "fingerprint": fingerprint,
                    "alias": device.alias,
                    "channels": device.channels.iter().map(|channel| json!({
                        "host": channel.host,
                        "port": channel.port,
                        "protocol": channel.protocol.as_str(),
                    })).collect::<Vec<_>>(),
                })
            })
            .collect()
    }

    pub fn forget_paired(&self, fingerprint: &str) -> Result<bool> {
        self.shared.pairing.lock().unwrap().remove(fingerprint)
    }

    /// Pairs a discovered device. Only a fingerprint the core proved over TLS
    /// can be paired; a self-reported one never can.
    pub fn pair_device(&self, fingerprint: &str) -> Result<bool> {
        let stored = self
            .shared
            .discovery
            .device_by_fingerprint(fingerprint)
            .ok_or_else(|| anyhow::anyhow!("unknown or expired LocalSend device"))?;
        if !stored.verified {
            bail!("the device fingerprint was not verified over TLS");
        }
        let channels = crate::pairing::PairedChannel::channels_of(&stored);
        self.shared.pairing.lock().unwrap().insert(
            fingerprint.to_string(),
            stored.device.alias.clone(),
            channels,
        )?;
        Ok(true)
    }

    pub async fn wait(self, external: impl Future<Output = ()>) -> Result<()> {
        tokio::select! {
            _ = external => {}
            _ = self.shared.shutdown.cancelled() => {}
        }
        self.shutdown().await
    }

    pub async fn shutdown(self) -> Result<()> {
        // Stop accepting new work, decline unanswered offers cleanly and
        // cancel running outgoing transfers before the runtime is torn down.
        self.shared
            .receive
            .decline_all_pending("engine shutting down");
        self.shared.send.cancel_all();
        self.shared.shutdown.cancel();
        let tasks = std::mem::take(&mut *self.tasks.lock().unwrap());
        for task in tasks {
            let _ = task.await;
        }
        self.shared.discovery.shutdown().await;
        Ok(())
    }
}

/// Binds the LocalSend HTTP/TLS listener.
async fn bind_listener(
    settings: &crate::config::LocalSendSettings,
    identity: &LocalSendIdentity,
    event_tx: mpsc::Sender<ServerEventV2>,
) -> Result<(ServerHandle, oneshot::Sender<()>)> {
    let (stop_tx, stop_rx) = oneshot::channel();
    let handle = start_with_port(
        settings.port,
        Some(identity.tls_config()),
        identity.client_info(&settings.alias),
        None,
        Some(ServerConfigV2 {
            pin: None,
            verify_checksums: true,
            event_tx,
        }),
        WebConfig::default(),
        stop_rx,
    )
    .await?;
    Ok((handle, stop_tx))
}

struct ListenerRuntime {
    stop_tx: Option<oneshot::Sender<()>>,
    handle: Option<Arc<ServerHandle>>,
}

/// Consumes server events and supervises listener restarts with bounded
/// backoff. Persistent failures become an actionable status instead of an
/// endless restart loop.
async fn run_server_loop(
    shared: Arc<Shared>,
    mut server_rx: mpsc::Receiver<ServerEventV2>,
    mut listener: ListenerRuntime,
    server_tx: mpsc::Sender<ServerEventV2>,
) {
    loop {
        tokio::select! {
            _ = shared.shutdown.cancelled() => break,
            _ = shared.restart_listener.notified() => {
                if listener.handle.is_some() {
                    continue;
                }
                let _ = restart_listener(&shared, &mut listener, &server_tx).await;
            }
            event = server_rx.recv() => {
                let Some(event) = event else { break };
                match event {
                    ServerEventV2::ListenerFailed { error } => {
                        tracing::error!(%error, "LocalSend listener failed");
                        shared.mark_listener_failed(error);
                        // Do not advertise a server that is not reachable.
                        shared.discovery.set_answering(false);
                        // The server normally stopped itself; sending the stop
                        // signal is harmless then and reaps it when the failure
                        // was injected or reported by a still-running server.
                        if let Some(stop_tx) = listener.stop_tx.take() {
                            let _ = stop_tx.send(());
                        }
                        if let Some(handle) = listener.handle.take() {
                            let _ = tokio::time::timeout(STOP_TIMEOUT, handle.wait_stopped()).await;
                        }
                        let _ = restart_listener(&shared, &mut listener, &server_tx).await;
                    }
                    ServerEventV2::CancelReceived { ip, session_id } => {
                        // Only a matching send session of that peer may be
                        // cancelled.
                        shared.send.cancel_from_peer(ip, &session_id);
                    }
                    other => shared.receive.handle_event(other).await,
                }
            }
        }
    }

    if let Some(stop_tx) = listener.stop_tx.take() {
        let _ = stop_tx.send(());
    }
    if let Some(handle) = listener.handle.take() {
        let _ = tokio::time::timeout(STOP_TIMEOUT, handle.wait_stopped()).await;
    }
}

/// Restarts the listener with bounded exponential backoff. Returns whether it
/// is listening again.
async fn restart_listener(
    shared: &Shared,
    listener: &mut ListenerRuntime,
    server_tx: &mpsc::Sender<ServerEventV2>,
) -> bool {
    let bound = bind_with_backoff(
        &shared.shutdown,
        MAX_LISTENER_RESTARTS,
        Duration::from_secs(1),
        || {
            bind_listener(
                &shared.config.localsend,
                &shared.identity,
                server_tx.clone(),
            )
        },
        |status| {
            tracing::warn!(
                state = %status.state,
                attempt = status.restart_attempt,
                error = status.error.as_deref().unwrap_or(""),
                "LocalSend listener restart failed"
            );
            shared.set_listener(status);
        },
    )
    .await;

    let Some((handle, stop_tx)) = bound else {
        return false;
    };
    shared.http_port.store(handle.port(), Ordering::SeqCst);
    *shared.server.lock().unwrap() = Some(Arc::new(handle));
    listener.handle = shared.server.lock().unwrap().clone();
    listener.stop_tx = Some(stop_tx);
    shared.discovery.set_answering(true);
    shared.set_listener(ListenerStatus::listening());
    true
}

/// Runs `bind` until it succeeds, reporting every failure, with bounded
/// exponential backoff. Returns `None` after `max_attempts` failures or when
/// shutdown is requested. Kept generic so the policy can be exercised with
/// scripted failures and with a real occupied port.
async fn bind_with_backoff<T, F, Fut>(
    shutdown: &CancellationToken,
    max_attempts: u32,
    base_delay: Duration,
    mut bind: F,
    mut on_failure: impl FnMut(ListenerStatus),
) -> Option<T>
where
    F: FnMut() -> Fut,
    Fut: Future<Output = anyhow::Result<T>>,
{
    let mut attempt = 0u32;
    loop {
        if shutdown.is_cancelled() {
            return None;
        }
        attempt += 1;
        match bind().await {
            Ok(value) => return Some(value),
            Err(error) => {
                let reason = format!("{error:#}");
                if attempt >= max_attempts {
                    on_failure(ListenerStatus {
                        state: "unavailable".to_string(),
                        error: Some(format!(
                            "could not bind the LocalSend port after {attempt} attempts: {reason}; \
                             check for another LocalSend instance or a port conflict"
                        )),
                        restart_attempt: attempt,
                    });
                    return None;
                }
                on_failure(ListenerStatus {
                    state: "restarting".to_string(),
                    error: Some(reason),
                    restart_attempt: attempt,
                });
                let delay = base_delay.saturating_mul(1u32 << (attempt - 1).min(5));
                tokio::select! {
                    _ = shutdown.cancelled() => return None,
                    _ = tokio::time::sleep(delay) => {}
                }
            }
        }
    }
}

/// Binds the private Unix socket (and prepares its directory).
async fn bind_ipc(socket_path: &Path) -> Result<UnixListener> {
    let parent = socket_path
        .parent()
        .context("engine socket path has no parent directory")?;
    // Only tighten a directory this process creates: an explicit socket
    // override may point into a directory we do not own (e.g. /tmp).
    let parent_existed = parent.exists();
    std::fs::create_dir_all(parent)
        .with_context(|| format!("could not create {}", parent.display()))?;
    let parent_metadata = std::fs::symlink_metadata(parent)
        .with_context(|| format!("could not inspect {}", parent.display()))?;
    if !parent_metadata.is_dir() {
        bail!("{} is not a directory", parent.display());
    }
    if !parent_existed {
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
            .with_context(|| format!("could not restrict {}", parent.display()))?;
    }

    prepare_socket_path(socket_path).await?;
    let listener = UnixListener::bind(socket_path)
        .with_context(|| format!("could not bind {}", socket_path.display()))?;
    std::fs::set_permissions(socket_path, std::fs::Permissions::from_mode(0o600))
        .with_context(|| format!("could not restrict {}", socket_path.display()))?;
    tracing::info!(
        socket = %socket_path.display(),
        version = ENGINE_VERSION,
        "LocalSend engine IPC listening"
    );
    Ok(listener)
}

/// Accepts IPC connections until shutdown, then removes the socket.
async fn serve_ipc(listener: UnixListener, socket_path: PathBuf, shared: Arc<Shared>) {
    let mut connections = JoinSet::new();
    loop {
        // Reap finished connections so the set does not grow without bound
        // under reconnect churn. Active tasks stay in the set.
        while let Some(finished) = connections.try_join_next() {
            if let Err(error) = finished {
                tracing::warn!(%error, "IPC connection task failed");
            }
        }
        tokio::select! {
            _ = shared.shutdown.cancelled() => break,
            accepted = listener.accept() => {
                match accepted {
                    Ok((stream, _address)) => {
                        let shared = shared.clone();
                        connections.spawn(async move {
                            if let Err(error) = handle_connection(stream, shared).await {
                                tracing::warn!(%error, "IPC connection failed");
                            }
                        });
                    }
                    Err(error) => {
                        tracing::warn!(%error, "IPC accept failed");
                        tokio::time::sleep(ACCEPT_ERROR_PAUSE).await;
                    }
                }
            }
        }
    }

    drop(listener);
    connections.abort_all();
    while connections.join_next().await.is_some() {}
    match std::fs::remove_file(&socket_path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => tracing::warn!(%error, "could not remove engine socket"),
    }
}

/// Refuses to steal a live socket; removes a stale one left by a crash.
async fn prepare_socket_path(path: &Path) -> Result<()> {
    let metadata = match std::fs::symlink_metadata(path) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => {
            return Err(error).with_context(|| format!("could not inspect {}", path.display()))
        }
    };
    if !metadata.file_type().is_socket() {
        bail!("{} exists and is not a Unix socket", path.display());
    }
    match tokio::time::timeout(CONNECT_PROBE_TIMEOUT, UnixStream::connect(path)).await {
        Ok(Ok(stream)) => {
            drop(stream);
            bail!("another engine is already listening at {}", path.display());
        }
        Ok(Err(_)) => {
            std::fs::remove_file(path)
                .with_context(|| format!("could not remove stale socket {}", path.display()))?;
            tracing::warn!(socket = %path.display(), "removed stale engine socket");
            Ok(())
        }
        Err(_) => bail!(
            "{} did not answer within {}ms; refusing to remove it",
            path.display(),
            CONNECT_PROBE_TIMEOUT.as_millis()
        ),
    }
}

/// Decrements the approval-client count and declines pending offers when the
/// last controller disconnects.
struct ClientGuard {
    shared: Arc<Shared>,
}

impl ClientGuard {
    fn new(shared: Arc<Shared>) -> Self {
        shared.clients.fetch_add(1, Ordering::SeqCst);
        Self { shared }
    }
}

impl Drop for ClientGuard {
    fn drop(&mut self) {
        let previous = self.shared.clients.fetch_sub(1, Ordering::SeqCst);
        if previous == 1 && self.shared.mode == ApprovalMode::Service {
            let receive = self.shared.receive.clone();
            tokio::spawn(async move {
                receive.decline_all_pending("approval controller unavailable");
            });
        }
    }
}

async fn handle_connection(mut stream: UnixStream, shared: Arc<Shared>) -> Result<()> {
    let peer_uid = peer_uid(&stream).context("could not read IPC peer credentials")?;
    // SAFETY: geteuid has no preconditions and cannot fail.
    let own_uid = unsafe { libc::geteuid() };
    if peer_uid != own_uid {
        tracing::warn!(
            peer_uid,
            own_uid,
            "rejecting IPC client with a different uid"
        );
        return Ok(());
    }

    let _guard = ClientGuard::new(shared.clone());

    let hello = Envelope::Event(Event {
        v: PROTOCOL_VERSION,
        event: ENGINE_EVENT_HELLO.to_string(),
        data: json!({
            "protocolVersion": PROTOCOL_VERSION,
            "engineVersion": ENGINE_VERSION,
            "pid": std::process::id(),
        }),
    });
    write_envelope(&mut stream, &hello).await?;

    // Snapshot before live events, so a reconnecting consumer recovers.
    let snapshot = shared.snapshot();
    write_engine_event(&mut stream, &snapshot).await?;

    let mut events = shared.events.subscribe();
    let (mut reader, mut writer) = stream.into_split();
    let mut framer = LineFramer::new(MAX_FRAME_BYTES);
    let mut chunk = [0u8; 8192];
    loop {
        tokio::select! {
            _ = shared.shutdown.cancelled() => return Ok(()),
            event = events.recv() => {
                match event {
                    Ok(event) => write_engine_event(&mut writer, &event).await?,
                    Err(broadcast::error::RecvError::Lagged(skipped)) => {
                        tracing::debug!(skipped, "IPC event subscriber lagged; sending a snapshot");
                        write_engine_event(&mut writer, &shared.snapshot()).await?;
                    }
                    Err(broadcast::error::RecvError::Closed) => return Ok(()),
                }
            }
            read = reader.read(&mut chunk) => {
                let read = read?;
                if read == 0 {
                    return Ok(());
                }
                let frames = match framer.push(&chunk[..read]) {
                    Ok(frames) => frames,
                    Err(error) => {
                        tracing::warn!(%error, "invalid IPC frame");
                        let response = Response::error("unknown", "BAD_REQUEST", error.to_string());
                        write_envelope(&mut writer, &Envelope::Response(response)).await?;
                        return Ok(());
                    }
                };
                for frame in frames {
                    match Envelope::parse(&frame) {
                        Ok(Envelope::Request(request)) => {
                            let response = dispatch(&shared, &request).await;
                            write_envelope(&mut writer, &Envelope::Response(response)).await?;
                        }
                        Ok(other) => {
                            tracing::warn!(kind = other.kind(), "unexpected IPC envelope from client");
                            if let Envelope::Response(response) = &other {
                                let error = Response::error(
                                    response.id.clone(),
                                    "BAD_REQUEST",
                                    "clients may only send request envelopes",
                                );
                                write_envelope(&mut writer, &Envelope::Response(error)).await?;
                            }
                        }
                        Err(IpcError::VersionMismatch { id, .. }) => {
                            let id = id.unwrap_or_else(|| "unknown".to_string());
                            let response = Response::error(
                                id,
                                "VERSION_MISMATCH",
                                "unsupported protocol version",
                            );
                            write_envelope(&mut writer, &Envelope::Response(response)).await?;
                        }
                        Err(error) => {
                            tracing::warn!(%error, "invalid IPC frame");
                            let id = recover_request_id(&frame).unwrap_or_else(|| "unknown".to_string());
                            let response = Response::error(id, "BAD_REQUEST", error.to_string());
                            write_envelope(&mut writer, &Envelope::Response(response)).await?;
                        }
                    }
                }
            }
        }
    }
}

fn recover_request_id(frame: &str) -> Option<String> {
    let value: serde_json::Value = serde_json::from_str(frame).ok()?;
    value
        .get("id")
        .and_then(serde_json::Value::as_str)
        .map(ToOwned::to_owned)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DiscoverParams {
    host: String,
    port: u16,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct DecideParams {
    request_id: String,
    accept: bool,
    #[serde(default)]
    file_ids: Option<Vec<String>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SendParams {
    target: SendTargetParams,
    paths: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct TransferIdParams {
    transfer_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct FingerprintParams {
    fingerprint: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct UpdateSettingsParams {
    #[serde(default)]
    receive_dir: Option<String>,
    #[serde(default)]
    reset_receive_dir: bool,
    #[serde(default)]
    auto_accept_paired: Option<bool>,
    #[serde(default)]
    offer_timeout_secs: Option<u64>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ShareRootsParams {
    roots: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArtifactSendParams {
    artifact_id: String,
    path: String,
    target: SendTargetParams,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ClipboardSendParams {
    paths: Vec<String>,
    target: SendTargetParams,
}

/// One state-changing send, executed at most once per request id.
enum SendOperation {
    Paths(SendParams),
    Artifact(ArtifactSendParams),
    Clipboard(ClipboardSendParams),
}

/// Upper bound on paths in one send request (mirrors the daemon's limit).
const MAX_SEND_PATHS: usize = 1000;
const MAX_ARTIFACT_ID_LENGTH: usize = 128;

fn no_params(params: &Value) -> Result<(), String> {
    match params.as_object() {
        Some(object) if object.is_empty() => Ok(()),
        _ => Err("this method takes no parameters".to_string()),
    }
}

fn parse_params<T: DeserializeOwned>(params: &Value) -> Result<T, String> {
    serde_json::from_value(params.clone()).map_err(|error| format!("invalid parameters: {error}"))
}

fn to_value<T: serde::Serialize>(value: T) -> Value {
    serde_json::to_value(value).unwrap_or(Value::Null)
}

/// Runs a state-changing send at most once per request id.
///
/// The execution is detached from the connection: if the connection is lost
/// before the response is written, the operation still finishes and a retry
/// with the same id and payload returns its original response. A request id
/// reused with different parameters is rejected instead of running again.
async fn dispatch_idempotent_send(
    shared: &Arc<Shared>,
    id: String,
    method: &'static str,
    operation: SendOperation,
    raw_params: &Value,
) -> Response {
    let payload = canonical_json(raw_params);
    match shared.idempotency.begin(&id, method, &payload) {
        Begin::Cached(response) => response,
        Begin::Conflict => Response::error(
            id,
            "IDEMPOTENCY_KEY_REUSED",
            "the request id was already used with different parameters",
        ),
        Begin::Wait(result) => match result.await {
            Ok(response) => response,
            Err(_) => Response::error(
                id,
                "INTERRUPTED",
                "the original request was interrupted; retry",
            ),
        },
        Begin::Execute { permit, result } => {
            let shared = shared.clone();
            let request_id = id.clone();
            tokio::spawn(async move {
                let response = perform_send(&shared, &request_id, operation).await;
                permit.complete(response);
            });
            match result.await {
                Ok(response) => response,
                Err(_) => Response::error(
                    id,
                    "INTERRUPTED",
                    "the original request was interrupted; retry",
                ),
            }
        }
    }
}

async fn perform_send(shared: &Shared, id: &str, operation: SendOperation) -> Response {
    let result = match operation {
        SendOperation::Paths(params) => {
            let paths: Vec<PathBuf> = params.paths.into_iter().map(PathBuf::from).collect();
            shared.send.send_files(params.target, paths).await
        }
        SendOperation::Artifact(params) => {
            shared
                .send
                .send_artifact(PathBuf::from(params.path), params.target)
                .await
        }
        SendOperation::Clipboard(params) => {
            let paths: Vec<PathBuf> = params.paths.into_iter().map(PathBuf::from).collect();
            shared.send.send_clipboard_files(paths, params.target).await
        }
    };
    match result {
        Ok(transfer_id) => Response::success(id, json!({ "transferId": transfer_id })),
        Err(message) => Response::error(id, "LOCALSEND_ERROR", message),
    }
}

async fn dispatch(shared: &Arc<Shared>, request: &Request) -> Response {
    let id = request.id.clone();
    let bad_request = |message: String| Response::error(id.clone(), "BAD_REQUEST", message);

    match request.method.as_str() {
        ENGINE_METHOD_PING => {
            if let Err(message) = no_params(&request.params) {
                return bad_request(message);
            }
            Response::success(
                id,
                json!({
                    "pong": true,
                    "uptimeMs": shared.started_at.elapsed().as_millis() as u64,
                }),
            )
        }
        ENGINE_METHOD_STATUS => {
            if let Err(message) = no_params(&request.params) {
                return bad_request(message);
            }
            // Keep the Phase 0 shape stable for the existing daemon client.
            Response::success(
                id,
                json!({
                    "running": true,
                    "uptimeMs": shared.started_at.elapsed().as_millis() as u64,
                    "socketPath": shared.socket_path.display().to_string(),
                    "engineVersion": ENGINE_VERSION,
                    "protocolVersion": PROTOCOL_VERSION,
                    "localsend": {
                        "protocolVersion": localsend::model::discovery::PROTOCOL_VERSION_V2,
                    },
                }),
            )
        }
        "localsend.getStatus" => match no_params(&request.params) {
            Ok(()) => Response::success(id, shared.status()),
            Err(message) => bad_request(message),
        },
        "localsend.snapshot" => match no_params(&request.params) {
            Ok(()) => Response::success(id, shared.snapshot().data),
            Err(message) => bad_request(message),
        },
        "localsend.listDevices" => match no_params(&request.params) {
            Ok(()) => Response::success(
                id,
                json!({
                    "devices": shared.discovery.devices(),
                    "unconfirmed": shared.discovery.unconfirmed(),
                }),
            ),
            Err(message) => bad_request(message),
        },
        "localsend.refreshDiscovery" => match no_params(&request.params) {
            Ok(()) => {
                let known = shared.pairing.lock().unwrap().known_http_channels();
                shared.discovery.refresh(known);
                Response::success(id, json!({ "refreshing": true }))
            }
            Err(message) => bad_request(message),
        },
        "localsend.restartListener" => match no_params(&request.params) {
            Ok(()) => {
                shared.restart_listener.notify_one();
                Response::success(id, json!({ "requested": true }))
            }
            Err(message) => bad_request(message),
        },
        "localsend.discover" => {
            let params: DiscoverParams = match parse_params(&request.params) {
                Ok(params) => params,
                Err(message) => return bad_request(message),
            };
            match shared
                .discovery
                .discover_manual(&params.host, params.port)
                .await
            {
                Ok(device) => Response::success(id, to_value(device)),
                Err(message) => Response::error(id, "LOCALSEND_ERROR", message),
            }
        }
        "localsend.listIncoming" => match no_params(&request.params) {
            Ok(()) => Response::success(id, json!({ "offers": shared.receive.pending_offers() })),
            Err(message) => bad_request(message),
        },
        "localsend.decideIncoming" => {
            let params: DecideParams = match parse_params(&request.params) {
                Ok(params) => params,
                Err(message) => return bad_request(message),
            };
            let decision = if params.accept {
                IncomingDecision::Accept {
                    file_ids: params.file_ids,
                }
            } else {
                IncomingDecision::Decline
            };
            Response::success(
                id,
                to_value(
                    shared
                        .receive
                        .resolve_incoming(&params.request_id, decision),
                ),
            )
        }
        "localsend.send" => {
            let params: SendParams = match parse_params(&request.params) {
                Ok(params) => params,
                Err(message) => return bad_request(message),
            };
            if params.paths.is_empty() {
                return bad_request("paths must not be empty".to_string());
            }
            if params.paths.len() > MAX_SEND_PATHS {
                return bad_request(format!("at most {MAX_SEND_PATHS} paths are allowed"));
            }
            dispatch_idempotent_send(
                shared,
                id,
                "localsend.send",
                SendOperation::Paths(params),
                &request.params,
            )
            .await
        }
        "localsend.sendArtifact" => {
            let params: ArtifactSendParams = match parse_params(&request.params) {
                Ok(params) => params,
                Err(message) => return bad_request(message),
            };
            if params.artifact_id.is_empty()
                || params.artifact_id.len() > MAX_ARTIFACT_ID_LENGTH
                || params.artifact_id.chars().any(char::is_control)
            {
                return bad_request("artifact id is invalid".to_string());
            }
            if !Path::new(&params.path).is_absolute() {
                return bad_request("path must be absolute".to_string());
            }
            dispatch_idempotent_send(
                shared,
                id,
                "localsend.sendArtifact",
                SendOperation::Artifact(params),
                &request.params,
            )
            .await
        }
        "localsend.sendClipboardFiles" => {
            let params: ClipboardSendParams = match parse_params(&request.params) {
                Ok(params) => params,
                Err(message) => return bad_request(message),
            };
            if params.paths.is_empty() {
                return bad_request("paths must not be empty".to_string());
            }
            if params.paths.len() > MAX_SEND_PATHS {
                return bad_request(format!("at most {MAX_SEND_PATHS} paths are allowed"));
            }
            dispatch_idempotent_send(
                shared,
                id,
                "localsend.sendClipboardFiles",
                SendOperation::Clipboard(params),
                &request.params,
            )
            .await
        }
        "localsend.setShareRoots" => {
            let params: ShareRootsParams = match parse_params(&request.params) {
                Ok(params) => params,
                Err(message) => return bad_request(message),
            };
            if params.roots.len() > crate::safe_fs::MAX_APPROVED_ROOTS {
                return bad_request("too many share roots".to_string());
            }
            let roots: Vec<PathBuf> = params.roots.into_iter().map(PathBuf::from).collect();
            match shared.send.set_share_roots(&roots) {
                Ok(count) => {
                    emit(&shared.events, shared.status_event());
                    Response::success(id, json!({ "count": count }))
                }
                Err(message) => Response::error(id, "LOCALSEND_ERROR", message),
            }
        }
        "localsend.updateSettings" => {
            let params: UpdateSettingsParams = match parse_params(&request.params) {
                Ok(params) => params,
                Err(message) => return bad_request(message),
            };
            let view = {
                let mut settings = shared.settings.lock().unwrap();
                if let Some(receive_dir) = &params.receive_dir {
                    if receive_dir.is_empty() || receive_dir.len() > 4096 {
                        return bad_request("receiveDir must be 1..=4096 characters".to_string());
                    }
                    let path = PathBuf::from(receive_dir);
                    if !path.is_absolute() {
                        return bad_request("receiveDir must be absolute".to_string());
                    }
                    if path == Path::new("/") {
                        return bad_request("receiveDir must not be /".to_string());
                    }
                    if let Err(error) = prepare_receive_dir(&path) {
                        return Response::error(
                            id,
                            "LOCALSEND_ERROR",
                            format!("could not use the receive directory: {error:#}"),
                        );
                    }
                    settings.receive_dir = path;
                } else if params.reset_receive_dir {
                    match LocalSendSettings::defaults() {
                        Ok(defaults) => {
                            if let Err(error) = prepare_receive_dir(&defaults.receive_dir) {
                                return Response::error(
                                    id,
                                    "LOCALSEND_ERROR",
                                    format!(
                                        "could not use the default receive directory: {error:#}"
                                    ),
                                );
                            }
                            settings.receive_dir = defaults.receive_dir;
                        }
                        Err(_) => {
                            return Response::error(
                                id,
                                "LOCALSEND_ERROR",
                                "could not resolve the default receive directory",
                            )
                        }
                    }
                }
                if let Some(auto_accept) = params.auto_accept_paired {
                    settings.auto_accept_paired = auto_accept;
                }
                if let Some(seconds) = params.offer_timeout_secs {
                    if seconds == 0 {
                        return bad_request(
                            "offerTimeoutSecs must be greater than zero".to_string(),
                        );
                    }
                    settings.offer_timeout = Duration::from_secs(seconds);
                }
                json!({
                    "receiveDir": settings.receive_dir.display().to_string(),
                    "autoAcceptPaired": settings.auto_accept_paired,
                    "offerTimeoutSecs": settings.offer_timeout.as_secs(),
                })
            };
            emit(&shared.events, shared.status_event());
            Response::success(id, view)
        }
        "localsend.cancelTransfer" => {
            let params: TransferIdParams = match parse_params(&request.params) {
                Ok(params) => params,
                Err(message) => return bad_request(message),
            };
            let cancelled = if shared.send.cancel_transfer(&params.transfer_id) {
                true
            } else {
                shared.receive.cancel_incoming(&params.transfer_id).await
            };
            Response::success(id, json!({ "cancelled": cancelled }))
        }
        "localsend.listTransfers" => match no_params(&request.params) {
            Ok(()) => Response::success(id, json!({ "transfers": shared.transfers.list() })),
            Err(message) => bad_request(message),
        },
        "localsend.listPaired" => match no_params(&request.params) {
            Ok(()) => {
                let devices: Vec<Value> = shared
                    .pairing
                    .lock()
                    .unwrap()
                    .iter()
                    .map(|(fingerprint, device)| {
                        json!({
                            "fingerprint": fingerprint,
                            "alias": device.alias,
                            "channels": device.channels.iter().map(|channel| json!({
                                "host": channel.host,
                                "port": channel.port,
                                "protocol": channel.protocol.as_str(),
                            })).collect::<Vec<_>>(),
                        })
                    })
                    .collect();
                Response::success(id, json!({ "devices": devices }))
            }
            Err(message) => bad_request(message),
        },
        "localsend.forgetPaired" => {
            let params: FingerprintParams = match parse_params(&request.params) {
                Ok(params) => params,
                Err(message) => return bad_request(message),
            };
            match shared.pairing.lock().unwrap().remove(&params.fingerprint) {
                Ok(removed) => Response::success(id, json!({ "removed": removed })),
                Err(error) => Response::error(id, "ENGINE_ERROR", format!("{error:#}")),
            }
        }
        "localsend.pairDevice" => {
            let params: FingerprintParams = match parse_params(&request.params) {
                Ok(params) => params,
                Err(message) => return bad_request(message),
            };
            let stored = shared
                .discovery
                .device_by_fingerprint(&params.fingerprint)
                .filter(|stored| stored.verified);
            match stored {
                Some(stored) => {
                    let channels = crate::pairing::PairedChannel::channels_of(&stored);
                    match shared.pairing.lock().unwrap().insert(
                        params.fingerprint,
                        stored.device.alias.clone(),
                        channels,
                    ) {
                        Ok(()) => Response::success(id, json!({ "paired": true })),
                        Err(error) => Response::error(id, "ENGINE_ERROR", format!("{error:#}")),
                    }
                }
                None => Response::error(
                    id,
                    "LOCALSEND_ERROR",
                    "unknown, expired or unverified LocalSend device",
                ),
            }
        }
        _ => Response::error(
            id,
            "METHOD_NOT_FOUND",
            format!("unknown method: {}", request.method),
        ),
    }
}

async fn write_engine_event(
    writer: &mut (impl AsyncWriteExt + Unpin),
    event: &EngineEvent,
) -> Result<()> {
    let envelope = Envelope::Event(Event {
        v: PROTOCOL_VERSION,
        event: event.name.to_string(),
        data: event.data.clone(),
    });
    write_envelope(writer, &envelope).await
}

async fn write_envelope(
    writer: &mut (impl AsyncWriteExt + Unpin),
    envelope: &Envelope,
) -> Result<()> {
    let frame = envelope.encode().map_err(|error| anyhow::anyhow!(error))?;
    writer.write_all(frame.as_bytes()).await?;
    writer.flush().await?;
    Ok(())
}

fn peer_uid(stream: &UnixStream) -> std::io::Result<u32> {
    use std::os::fd::AsRawFd;

    let mut credentials = libc::ucred {
        pid: 0,
        uid: 0,
        gid: 0,
    };
    let mut length = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
    // SAFETY: the descriptor is valid for the lifetime of `stream`, the option
    // buffer points to a properly sized `ucred`, and `length` is initialized.
    let result = unsafe {
        libc::getsockopt(
            stream.as_raw_fd(),
            libc::SOL_SOCKET,
            libc::SO_PEERCRED,
            std::ptr::addr_of_mut!(credentials).cast::<libc::c_void>(),
            &mut length,
        )
    };
    if result != 0 {
        return Err(std::io::Error::last_os_error());
    }
    Ok(credentials.uid)
}

/// Creates the receive directory with owner-only permissions if needed. Kept
/// here so the harness can report an unusable receive directory early.
pub fn prepare_receive_dir(path: &Path) -> Result<()> {
    safe_fs::ensure_destination_dir(path, &[])
        .map(|_| ())
        .map_err(|error| anyhow::anyhow!(error))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::LocalSendSettings;
    use localsend::http::server::PeerIp;

    fn settings(base: &Path) -> LocalSendSettings {
        LocalSendSettings {
            alias: "HyprLink · test".to_string(),
            port: 0,
            multicast_port: 0,
            state_dir: base.join("state"),
            receive_dir: base.join("receive"),
            offer_timeout: Duration::from_secs(1),
            device_expiry: Duration::from_secs(60),
            max_file_bytes: 1024 * 1024,
            max_request_bytes: 4 * 1024 * 1024,
            max_files_per_request: 10,
            min_free_bytes: 0,
            auto_accept_paired: false,
        }
    }

    #[tokio::test]
    async fn status_reports_identity_and_listener_without_secrets() {
        let dir = tempfile::tempdir().unwrap();
        let config = EngineConfig::from_values_with(
            Path::new("/run/user/1000"),
            None,
            Some("warn".to_string()),
            settings(dir.path()),
        )
        .unwrap();
        let handle = Engine::new(config, ApprovalMode::Harness)
            .start()
            .await
            .unwrap();
        let status = handle.status();
        assert_eq!(status["approvalMode"], "harness");
        assert_eq!(status["listener"]["state"], "listening");
        assert!(status["fingerprint"].as_str().unwrap().len() == 64);
        assert_eq!(status["discovery"]["deviceCount"], 0);
        assert!(status.get("keyPem").is_none());
        handle.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn startup_removes_only_old_partial_files() {
        let dir = tempfile::tempdir().unwrap();
        let settings = settings(dir.path());
        std::fs::create_dir_all(&settings.receive_dir).unwrap();
        let staging = || {
            format!(
                "{}{}-{}{}",
                safe_fs::PARTIAL_PREFIX,
                std::process::id(),
                uuid::Uuid::new_v4(),
                safe_fs::PARTIAL_SUFFIX
            )
        };
        let old = settings.receive_dir.join(staging());
        let recent = settings.receive_dir.join(staging());
        let unrelated = settings.receive_dir.join("keep.txt");
        // A completed file with a reserved-looking name must survive.
        let legit = settings
            .receive_dir
            .join(format!("{}legit.txt", safe_fs::PARTIAL_PREFIX));
        for path in [&old, &recent, &unrelated, &legit] {
            std::fs::write(path, b"x").unwrap();
        }
        let file = std::fs::OpenOptions::new().write(true).open(&old).unwrap();
        file.set_times(std::fs::FileTimes::new().set_modified(
            std::time::SystemTime::now() - safe_fs::PARTIAL_MAX_AGE - Duration::from_secs(60),
        ))
        .unwrap();

        let config = EngineConfig::from_values_with(
            Path::new("/run/user/1000"),
            None,
            Some("warn".to_string()),
            settings,
        )
        .unwrap();
        let handle = Engine::new(config, ApprovalMode::Harness)
            .start()
            .await
            .unwrap();
        assert!(!old.exists(), "old orphan must be removed");
        assert!(recent.exists(), "recent partial must be protected");
        assert!(unrelated.exists(), "unrelated file must be kept");
        assert!(legit.exists(), "completed file must be kept");
        handle.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn listener_failed_event_restarts_the_listener() {
        let dir = tempfile::tempdir().unwrap();
        let config = EngineConfig::from_values_with(
            Path::new("/run/user/1000"),
            None,
            Some("warn".to_string()),
            settings(dir.path()),
        )
        .unwrap();
        let handle = Engine::new(config, ApprovalMode::Harness)
            .start()
            .await
            .unwrap();
        let shared = handle.shared();
        let mut events = handle.subscribe();

        shared.inject_server_event(ServerEventV2::ListenerFailed {
            error: "injected listener failure".to_string(),
        });

        let timeout = tokio::time::Instant::now() + Duration::from_secs(10);
        let mut saw_failure = false;
        while tokio::time::Instant::now() < timeout {
            let remaining = timeout.saturating_duration_since(tokio::time::Instant::now());
            let Ok(event) = tokio::time::timeout(remaining, events.recv()).await else {
                break;
            };
            let Ok(event) = event else { continue };
            if event.name != "localsend.status" {
                continue;
            }
            let state = event.data["listener"]["state"].as_str().unwrap_or("");
            if state == "failed" {
                saw_failure = true;
            }
            if saw_failure && state == "listening" {
                break;
            }
        }
        assert!(saw_failure, "the failure must be published");
        assert_eq!(shared.listener_status().state, "listening");
        handle.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn backoff_recovers_after_transient_failures() {
        let shutdown = CancellationToken::new();
        let mut attempts = 0u32;
        let mut statuses = Vec::new();
        let result = bind_with_backoff(
            &shutdown,
            5,
            Duration::from_millis(1),
            || {
                attempts += 1;
                let attempt = attempts;
                async move {
                    if attempt < 3 {
                        Err(anyhow::anyhow!("temporarily busy"))
                    } else {
                        Ok(42)
                    }
                }
            },
            |status| statuses.push(status),
        )
        .await;
        assert_eq!(result, Some(42));
        assert_eq!(attempts, 3);
        assert_eq!(statuses.len(), 2);
        assert!(statuses.iter().all(|status| status.state == "restarting"));
        assert_eq!(statuses[0].restart_attempt, 1);
        assert_eq!(statuses[1].restart_attempt, 2);
    }

    #[tokio::test]
    async fn backoff_gives_up_on_a_persistent_port_conflict() {
        let occupied = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = occupied.local_addr().unwrap().port();
        let shutdown = CancellationToken::new();
        let mut statuses = Vec::new();

        let result = bind_with_backoff(
            &shutdown,
            3,
            Duration::from_millis(1),
            || async move {
                let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
                Ok::<_, anyhow::Error>(listener)
            },
            |status| statuses.push(status),
        )
        .await;

        assert!(result.is_none());
        assert_eq!(statuses.len(), 3);
        assert_eq!(statuses[0].state, "restarting");
        assert_eq!(statuses[2].state, "unavailable");
        assert_eq!(statuses[2].restart_attempt, 3);
        assert!(statuses[2]
            .error
            .as_deref()
            .unwrap()
            .contains("port conflict"));

        // Once the conflict is gone, the same policy binds successfully.
        drop(occupied);
        let recovered = bind_with_backoff(
            &shutdown,
            3,
            Duration::from_millis(1),
            || async move {
                let listener = tokio::net::TcpListener::bind(("127.0.0.1", port)).await?;
                Ok::<_, anyhow::Error>(listener)
            },
            |_| {},
        )
        .await;
        assert!(recovered.is_some());
    }

    #[tokio::test]
    async fn backoff_stops_on_shutdown() {
        let shutdown = CancellationToken::new();
        let cancel = shutdown.clone();
        let mut statuses = 0usize;
        let result = bind_with_backoff(
            &shutdown,
            10,
            Duration::from_millis(1),
            || async { Err::<(), _>(anyhow::anyhow!("busy")) },
            |_| {
                statuses += 1;
                cancel.cancel();
            },
        )
        .await;
        assert!(result.is_none());
        assert_eq!(statuses, 1);
    }

    #[tokio::test]
    async fn unverified_device_cannot_receive_a_transfer() {
        let dir = tempfile::tempdir().unwrap();
        let config = EngineConfig::from_values_with(
            Path::new("/run/user/1000"),
            None,
            Some("warn".to_string()),
            settings(dir.path()),
        )
        .unwrap();
        let handle = Engine::new(config, ApprovalMode::Harness)
            .start()
            .await
            .unwrap();
        let shared = handle.shared();
        let fingerprint = "D".repeat(64);
        let info = shared.identity.register_dto("Unverified peer", 9);
        // The peer reached us inbound, but dial-back to port 9 fails, so the
        // core never marks it verified.
        shared
            .discovery
            .observe_inbound(
                PeerIp {
                    ip: "127.0.0.1".parse().unwrap(),
                    scope_id: None,
                },
                &fingerprint,
                &info,
            )
            .await;
        tokio::time::sleep(Duration::from_millis(200)).await;

        let file = dir.path().join("payload.txt");
        std::fs::write(&file, b"data").unwrap();
        let error = shared
            .send
            .send_files(
                SendTargetParams {
                    fingerprint: Some(fingerprint),
                    host: None,
                    port: None,
                    require_paired: false,
                },
                vec![file],
            )
            .await
            .unwrap_err();
        assert!(error.contains("not TLS-verified"), "{error}");
        handle.shutdown().await.unwrap();
    }

    async fn inject_offer(
        shared: &Arc<Shared>,
        session: &str,
        claimed_fingerprint: &str,
        verified_fingerprint: Option<String>,
    ) -> localsend::http::server::v2::PrepareUploadDecisionV2 {
        use localsend::model::transfer::FileDto;

        let (decision_tx, decision_rx) = oneshot::channel();
        let mut files = std::collections::HashMap::new();
        files.insert(
            "f1".to_string(),
            FileDto {
                id: "f1".to_string(),
                file_name: "note.txt".to_string(),
                size: 4,
                file_type: "text/plain".to_string(),
                sha256: None,
                preview: None,
                metadata: None,
            },
        );
        let mut info = shared.identity.register_dto("Peer", 9);
        info.fingerprint = claimed_fingerprint.to_string();
        shared.inject_server_event(ServerEventV2::PrepareUpload {
            session_id: session.to_string(),
            ip: PeerIp {
                ip: "127.0.0.1".parse().unwrap(),
                scope_id: None,
            },
            info,
            sender_fingerprint: verified_fingerprint,
            files,
            decision_tx,
        });
        tokio::time::timeout(Duration::from_secs(5), decision_rx)
            .await
            .expect("decision in time")
            .expect("decision delivered")
    }

    #[tokio::test]
    async fn auto_accept_requires_both_pairing_and_verification() {
        use localsend::http::server::v2::PrepareUploadDecisionV2;

        let dir = tempfile::tempdir().unwrap();
        let runtime_dir = tempfile::tempdir().unwrap();
        let mut settings = settings(dir.path());
        settings.auto_accept_paired = true;
        let config = EngineConfig::from_values_with(
            runtime_dir.path(),
            None,
            Some("warn".to_string()),
            settings,
        )
        .unwrap();
        let handle = Engine::new(config, ApprovalMode::Service)
            .start()
            .await
            .unwrap();
        let shared = handle.shared();
        let paired = "E".repeat(64);
        shared
            .pairing
            .lock()
            .unwrap()
            .insert(paired.clone(), "Paired peer".to_string(), vec![])
            .unwrap();

        // The paired fingerprint is only *claimed*: no TLS verification.
        let decision = inject_offer(&shared, "s1", &paired, None).await;
        assert!(
            matches!(decision, PrepareUploadDecisionV2::Decline),
            "paired-but-unverified must not auto-accept"
        );

        // Verified over TLS, but not paired.
        let other = "F".repeat(64);
        let decision = inject_offer(&shared, "s2", &other, Some(other.clone())).await;
        assert!(
            matches!(decision, PrepareUploadDecisionV2::Decline),
            "verified-but-unpaired must not auto-accept"
        );

        // Both conditions hold: auto-accept.
        let decision = inject_offer(&shared, "s3", &paired, Some(paired.clone())).await;
        assert!(
            matches!(decision, PrepareUploadDecisionV2::Accept(_)),
            "paired and verified must auto-accept"
        );

        handle.shutdown().await.unwrap();
    }

    fn free_port() -> u16 {
        let listener = std::net::TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        port
    }

    async fn test_engine(dir: &Path, port: u16) -> EngineHandle {
        let mut settings = settings(dir);
        settings.port = port;
        let config = EngineConfig::from_values_with(
            Path::new("/run/user/1000"),
            None,
            Some("warn".to_string()),
            settings,
        )
        .unwrap();
        Engine::new(config, ApprovalMode::Harness)
            .start()
            .await
            .unwrap()
    }

    #[tokio::test]
    async fn verified_but_untrusted_device_cannot_receive_a_transfer() {
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b = tempfile::tempdir().unwrap();
        let handle_a = test_engine(dir_a.path(), 0).await;
        let handle_b = test_engine(dir_b.path(), 0).await;
        let port_b = handle_b.shared().http_port.load(Ordering::SeqCst);

        // The unpinned probe learns B's identity and reaches it over HTTPS.
        let device = handle_a
            .discover_manual("127.0.0.1", port_b)
            .await
            .expect("manual discovery");
        assert!(device.verified, "the probe reached B over HTTPS");

        let file = dir_a.path().join("payload.txt");
        std::fs::write(&file, b"data").unwrap();
        let target = SendTargetParams {
            fingerprint: Some(device.fingerprint.clone()),
            host: None,
            port: None,
            require_paired: false,
        };
        let error = handle_a
            .shared()
            .send
            .send_files(target.clone(), vec![file.clone()])
            .await
            .unwrap_err();
        assert!(error.contains("not trusted"), "{error}");

        // Explicit approval of the exact fingerprint is what enables a send.
        handle_a.pair_device(&device.fingerprint).expect("pair");
        let transfer_id = handle_a
            .shared()
            .send
            .send_files(target, vec![file])
            .await
            .expect("trusted send starts");
        assert!(!transfer_id.is_empty());

        handle_a.shutdown().await.unwrap();
        handle_b.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn changed_identity_cannot_inherit_a_pairing() {
        let dir_a = tempfile::tempdir().unwrap();
        let dir_b1 = tempfile::tempdir().unwrap();
        let dir_b2 = tempfile::tempdir().unwrap();
        let port = free_port();

        let handle_a = test_engine(dir_a.path(), 0).await;
        let handle_b1 = test_engine(dir_b1.path(), port).await;

        let device = handle_a
            .discover_manual("127.0.0.1", port)
            .await
            .expect("discover the first identity");
        handle_a.pair_device(&device.fingerprint).expect("pair");
        let old = device.fingerprint.clone();
        handle_b1.shutdown().await.unwrap();

        // A different identity now answers on the previously paired channel.
        let handle_b2 = test_engine(dir_b2.path(), port).await;
        handle_a.refresh_discovery();

        let deadline = tokio::time::Instant::now() + Duration::from_secs(10);
        let mut changed = None;
        while tokio::time::Instant::now() < deadline {
            for device in handle_a.devices() {
                if device.fingerprint != old {
                    changed = Some(device.fingerprint);
                    break;
                }
            }
            if changed.is_some() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        let changed = changed.expect("the changed identity was observed on the known channel");
        assert!(
            !handle_a.shared().pairing.lock().unwrap().contains(&changed),
            "a changed identity must not inherit the old pairing"
        );

        let file = dir_a.path().join("payload.txt");
        std::fs::write(&file, b"data").unwrap();
        let error = handle_a
            .shared()
            .send
            .send_files(
                SendTargetParams {
                    fingerprint: Some(changed),
                    host: None,
                    port: None,
                    require_paired: false,
                },
                vec![file],
            )
            .await
            .unwrap_err();
        assert!(error.contains("not trusted"), "{error}");

        // The old trust remains until explicitly forgotten.
        {
            let shared = handle_a.shared();
            let mut pairing = shared.pairing.lock().unwrap();
            assert!(pairing.contains(&old));
            assert!(pairing.remove(&old).unwrap());
            assert!(!pairing.contains(&old));
        }

        handle_a.shutdown().await.unwrap();
        handle_b2.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn pinned_client_rejects_a_certificate_mismatch() {
        let dir = tempfile::tempdir().unwrap();
        let config = EngineConfig::from_values_with(
            Path::new("/run/user/1000"),
            None,
            Some("warn".to_string()),
            settings(dir.path()),
        )
        .unwrap();
        let handle = Engine::new(config, ApprovalMode::Harness)
            .start()
            .await
            .unwrap();
        let shared = handle.shared();
        let port = shared.http_port.load(Ordering::SeqCst);

        // A client that pins the wrong fingerprint must fail the handshake
        // (this is the mechanism outgoing transfers rely on).
        let client = localsend::http::client::v2::LsHttpClientV2::try_new(
            shared.identity.key_pem(),
            shared.identity.cert_pem(),
            Some("0".repeat(64)),
            Some(Duration::from_secs(2)),
        )
        .unwrap();
        let payload = shared.identity.register_dto("Pin probe", port);
        let result = client
            .register(
                localsend::model::discovery::ProtocolType::Https,
                "127.0.0.1",
                port,
                payload,
            )
            .await;
        assert!(result.is_err(), "a mismatched certificate must be rejected");

        handle.shutdown().await.unwrap();
    }
}
