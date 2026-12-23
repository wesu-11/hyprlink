//! Outgoing LocalSend transfers.
//!
//! Files are opened exactly once with `openat2` (`RESOLVE_NO_SYMLINKS`) and
//! streamed from that same handle. The reader counts every byte against the
//! size taken from `fstat`; on a read error, early EOF or size change it
//! records the failure and cancels the upload token *before* dropping the
//! channel sender. A recorded read failure always wins over a misleading HTTP
//! success.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU16, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use bytes::{Bytes, BytesMut};
use futures_util::StreamExt;

use localsend::http::client::v2::LsHttpClientV2;
use localsend::http::client::ClientError;
use localsend::http::dto_v2::PrepareUploadRequestDtoV2;
use localsend::http::server::PeerIp;
use localsend::model::discovery::ProtocolType;
use localsend::model::transfer::{FileDto, FileMetadata};
use serde::Deserialize;
use tokio::io::AsyncReadExt;
use tokio::sync::mpsc;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

use crate::config::LocalSendSettings;
use crate::discovery::{sanitize_display, DiscoveryService};
use crate::events::{emit, EventSink};
use crate::identity::LocalSendIdentity;
use crate::pairing::PairedDevices;
use crate::safe_fs::{self, ApprovedRoots, OpenedFile, PathError};
use crate::transfer::{
    TransferDirection, TransferFile, TransferPeer, TransferRecord, TransferRegistry, TransferState,
};

/// Read buffer per chunk; the channel holds a few chunks, never the file.
const READ_CHUNK: usize = 512 * 1024;
const STREAM_CHANNEL_CAPACITY: usize = 4;

/// An explicit outgoing target: a discovered device or a manual LAN address.
#[derive(Clone, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SendTargetParams {
    #[serde(default)]
    pub fingerprint: Option<String>,
    #[serde(default)]
    pub host: Option<String>,
    #[serde(default)]
    pub port: Option<u16>,
    /// Refuse unless the target is an explicitly paired, TLS-verified peer.
    /// Quick-share sends set this; a manual address can never satisfy it.
    #[serde(default)]
    pub require_paired: bool,
}

#[derive(Clone, Debug)]
struct ResolvedTarget {
    fingerprint: String,
    alias: String,
    host: String,
    port: u16,
    verified_tls: bool,
}

#[derive(Clone)]
struct SendControl {
    cancel: CancellationToken,
    peer_cancelled: Arc<AtomicBool>,
    host: String,
    session_id: Arc<Mutex<Option<String>>>,
}

struct Inner {
    settings: LocalSendSettings,
    events: EventSink,
    transfers: Arc<TransferRegistry>,
    discovery: Arc<DiscoveryService>,
    identity: LocalSendIdentity,
    http_port: Arc<AtomicU16>,
    pairing: Arc<Mutex<PairedDevices>>,
    share_roots: Arc<Mutex<ApprovedRoots>>,
    controls: Mutex<std::collections::HashMap<String, SendControl>>,
}

#[derive(Clone)]
pub struct SendService {
    inner: Arc<Inner>,
}

pub struct SendDeps {
    pub settings: LocalSendSettings,
    pub events: EventSink,
    pub transfers: Arc<TransferRegistry>,
    pub discovery: Arc<DiscoveryService>,
    pub identity: LocalSendIdentity,
    pub http_port: Arc<AtomicU16>,
    pub pairing: Arc<Mutex<PairedDevices>>,
}

struct SendFile {
    id: String,
    dto: FileDto,
    file: std::fs::File,
    declared_size: u64,
}

impl SendService {
    pub fn new(deps: SendDeps) -> Self {
        Self {
            inner: Arc::new(Inner {
                settings: deps.settings,
                events: deps.events,
                transfers: deps.transfers,
                discovery: deps.discovery,
                identity: deps.identity,
                http_port: deps.http_port,
                pairing: deps.pairing,
                share_roots: Arc::new(Mutex::new(ApprovedRoots::default())),
                controls: Mutex::new(std::collections::HashMap::new()),
            }),
        }
    }

    /// Starts a transfer of selected files/directories and returns its id
    /// immediately. Progress and the final result are published as events.
    pub async fn send_files(
        &self,
        target: SendTargetParams,
        paths: Vec<PathBuf>,
    ) -> Result<String, String> {
        if paths.is_empty() {
            return Err("no files selected".to_string());
        }
        let resolved = self.resolve_target(target).await?;
        let opened = tokio::task::spawn_blocking(move || safe_fs::collect_send_paths(&paths))
            .await
            .map_err(|error| format!("file collection failed: {error}"))?;
        self.start_transfer(resolved, opened)
    }

    /// Sends one quick-share artifact. The path must be inside an approved
    /// root; it is opened once under `openat2` and streamed from that handle.
    pub async fn send_artifact(
        &self,
        path: PathBuf,
        target: SendTargetParams,
    ) -> Result<String, String> {
        let resolved = self.resolve_target(target).await?;
        let roots = self.inner.share_roots.clone();
        let opened = tokio::task::spawn_blocking(move || {
            let roots = roots.lock().unwrap();
            roots.open_file(&path)
        })
        .await
        .map_err(|error| format!("artifact open failed: {error}"))?
        .map(|file| (vec![file], Vec::new()));
        self.start_transfer(resolved, opened)
    }

    /// Sends files the user copied to the clipboard (`text/uri-list`). These
    /// are not artifacts: each path is opened from `/` with no symlink
    /// traversal and must be a regular file.
    pub async fn send_clipboard_files(
        &self,
        paths: Vec<PathBuf>,
        target: SendTargetParams,
    ) -> Result<String, String> {
        if paths.is_empty() {
            return Err("no clipboard files".to_string());
        }
        let resolved = self.resolve_target(target).await?;
        let opened = tokio::task::spawn_blocking(move || safe_fs::collect_clipboard_files(&paths))
            .await
            .map_err(|error| format!("clipboard file collection failed: {error}"))?;
        self.start_transfer(resolved, opened)
    }

    /// Replaces the approved quick-share roots. Returns how many distinct
    /// roots are active.
    pub fn set_share_roots(&self, roots: &[PathBuf]) -> Result<usize, String> {
        let approved = ApprovedRoots::new(roots).map_err(|error| error.to_string())?;
        let count = approved.roots().len();
        *self.inner.share_roots.lock().unwrap() = approved;
        Ok(count)
    }

    pub fn share_root_count(&self) -> usize {
        self.inner.share_roots.lock().unwrap().roots().len()
    }

    fn start_transfer(
        &self,
        resolved: ResolvedTarget,
        opened: Result<safe_fs::SendCollection, PathError>,
    ) -> Result<String, String> {
        let (opened, skipped) =
            opened.map_err(|error| format!("could not open the selected files: {error}"))?;
        for (path, reason) in &skipped {
            tracing::warn!(path = %path.display(), %reason, "skipping unsafe file");
        }
        if opened.is_empty() {
            return Err("no readable regular files selected".to_string());
        }

        let transfer_id = Uuid::new_v4().to_string();
        let mut files = Vec::new();
        let mut transfer_files = Vec::new();
        for OpenedFile {
            file,
            wire_name,
            size,
            metadata,
        } in opened
        {
            let id = Uuid::new_v4().to_string();
            let dto = FileDto {
                id: id.clone(),
                file_name: wire_name.clone(),
                size,
                file_type: file_type_for(&wire_name),
                // The receiver verifies checksums only when one is supplied;
                // the exact byte count is enforced on this side.
                sha256: None,
                preview: None,
                metadata: FileMetadata::from_fs_metadata(&metadata),
            };
            transfer_files.push(TransferFile {
                file_id: id.clone(),
                name: wire_name,
                size,
                transferred: 0,
                state: "pending".to_string(),
                error: None,
                path: None,
            });
            files.push(SendFile {
                id,
                dto,
                file,
                declared_size: size,
            });
        }

        let record = TransferRecord::new(
            transfer_id.clone(),
            TransferDirection::Outgoing,
            TransferPeer {
                alias: resolved.alias.clone(),
                fingerprint: Some(resolved.fingerprint.clone()),
                host: resolved.host.clone(),
                port: resolved.port,
                verified_tls: resolved.verified_tls,
            },
            transfer_files,
        );
        self.inner.transfers.insert(record.clone());
        emit(&self.inner.events, record.started_event());

        let control = SendControl {
            cancel: CancellationToken::new(),
            peer_cancelled: Arc::new(AtomicBool::new(false)),
            host: resolved.host.clone(),
            session_id: Arc::new(Mutex::new(None)),
        };
        self.inner
            .controls
            .lock()
            .unwrap()
            .insert(transfer_id.clone(), control.clone());

        let service = self.clone();
        let transfer_id_task = transfer_id.clone();
        tokio::spawn(async move {
            service
                .run_send(transfer_id_task, resolved, files, control)
                .await;
        });
        Ok(transfer_id)
    }

    async fn resolve_target(&self, target: SendTargetParams) -> Result<ResolvedTarget, String> {
        match (&target.fingerprint, &target.host, &target.port) {
            (Some(fingerprint), None, None) => {
                let stored = self
                    .inner
                    .discovery
                    .device_by_fingerprint(fingerprint)
                    .ok_or_else(|| format!("unknown or expired LocalSend device {fingerprint}"))?;
                // Reachability is not trust: the device must have been reached
                // over TLS *and* its fingerprint must be explicitly trusted.
                if !stored.verified {
                    return Err(
                        "the LocalSend device is not TLS-verified; refusing to send".to_string()
                    );
                }
                ensure_trusted(&self.inner.pairing.lock().unwrap(), fingerprint)?;
                let channel = DiscoveryService::https_channel(&stored)
                    .ok_or_else(|| "device has no HTTPS channel (HTTPS is required)".to_string())?;
                if channel.protocol != ProtocolType::Https {
                    return Err("plain HTTP peers are not supported".to_string());
                }
                Ok(ResolvedTarget {
                    fingerprint: stored.device.fingerprint.clone(),
                    alias: sanitize_display(&stored.device.alias),
                    host: channel.host,
                    port: channel.port,
                    verified_tls: true,
                })
            }
            (None, Some(host), Some(port)) => {
                if target.require_paired {
                    return Err(
                        "quick-share needs a paired LocalSend device; a manual address is not a paired identity"
                            .to_string(),
                    );
                }
                let view = self.inner.discovery.discover_manual(host, *port).await?;
                // A manual address follows exactly the same rules: the probe
                // must have confirmed an HTTPS identity, and that identity
                // must already be trusted. A successful unpinned probe is not
                // an approval.
                if !view.verified {
                    return Err(
                        "the device at the manual address is not TLS-verified; refusing to send"
                            .to_string(),
                    );
                }
                ensure_trusted(&self.inner.pairing.lock().unwrap(), &view.fingerprint)?;
                let channel = view
                    .channels
                    .iter()
                    .find(|channel| channel.protocol == "https")
                    .ok_or_else(|| "device has no HTTPS channel".to_string())?;
                Ok(ResolvedTarget {
                    fingerprint: view.fingerprint,
                    alias: view.alias,
                    host: channel.host.clone(),
                    port: channel.port,
                    verified_tls: true,
                })
            }
            _ => Err("provide either a fingerprint or a host and port".to_string()),
        }
    }

    async fn run_send(
        &self,
        transfer_id: String,
        target: ResolvedTarget,
        files: Vec<SendFile>,
        control: SendControl,
    ) {
        let result = self
            .run_send_inner(&transfer_id, &target, files, &control)
            .await;
        let (state, reason) = match result {
            Ok(()) => (TransferState::Completed, None),
            Err(SendFailure::CancelledByPeer) => (
                TransferState::Cancelled,
                Some("cancelled by peer".to_string()),
            ),
            Err(SendFailure::CancelledLocally) => (
                TransferState::Cancelled,
                Some("cancelled locally".to_string()),
            ),
            Err(SendFailure::Failed(reason)) => (TransferState::Failed, Some(reason)),
        };
        self.inner.controls.lock().unwrap().remove(&transfer_id);
        if let Some(record) = self.inner.transfers.finish(&transfer_id, state, reason) {
            emit(&self.inner.events, record.terminal_event());
        }
    }

    async fn run_send_inner(
        &self,
        transfer_id: &str,
        target: &ResolvedTarget,
        mut files: Vec<SendFile>,
        control: &SendControl,
    ) -> Result<(), SendFailure> {
        // Always pin the peer certificate to the verified fingerprint; there
        // is no unpinned fallback. resolve_target refuses unverified targets.
        if !target.verified_tls {
            return Err(SendFailure::Failed(
                "the peer is not TLS-verified; refusing to send".to_string(),
            ));
        }
        let client = LsHttpClientV2::try_new(
            self.inner.identity.key_pem(),
            self.inner.identity.cert_pem(),
            Some(target.fingerprint.clone()),
            None,
        )
        .map_err(|error| SendFailure::Failed(format!("could not create TLS client: {error}")))?;

        let payload = PrepareUploadRequestDtoV2 {
            info: self.inner.identity.register_dto(
                &self.inner.settings.alias,
                self.inner.http_port.load(Ordering::SeqCst),
            ),
            files: files
                .iter()
                .map(|file| (file.id.clone(), file.dto.clone()))
                .collect(),
        };
        let prepared = client
            .prepare_upload(
                ProtocolType::Https,
                &target.host,
                target.port,
                None,
                payload,
                None,
                control.cancel.clone(),
            )
            .await;

        let prepared = match prepared {
            Ok(prepared) => prepared,
            Err(ClientError::Cancelled) => {
                return Err(if control.peer_cancelled.load(Ordering::SeqCst) {
                    SendFailure::CancelledByPeer
                } else {
                    SendFailure::CancelledLocally
                })
            }
            Err(ClientError::StatusCode(error)) => {
                let reason = match error.status {
                    401 => "PIN required (not supported)".to_string(),
                    403 => "declined by receiver".to_string(),
                    409 => "blocked by another session".to_string(),
                    429 => "too many requests".to_string(),
                    status => format!(
                        "request failed with status {status}{}",
                        error
                            .message
                            .map(|message| format!(": {}", sanitize_display(&message)))
                            .unwrap_or_default()
                    ),
                };
                return Err(SendFailure::Failed(reason));
            }
            Err(error) => return Err(SendFailure::Failed(error.to_string())),
        };

        let Some(response) = prepared.response else {
            // 204: the receiver took no file (a text message, or nothing).
            self.mark_all_files(transfer_id, "completed", None);
            return Ok(());
        };
        if prepared.status_code != 200
            || response.session_id.is_empty()
            || response.files.is_empty()
        {
            return Err(SendFailure::Failed(
                "invalid prepare-upload response".to_string(),
            ));
        }
        *control.session_id.lock().unwrap() = Some(response.session_id.clone());

        // Only keep the accepted files, in a stable order.
        files.sort_by(|left, right| left.dto.file_name.cmp(&right.dto.file_name));
        let accepted_ids: std::collections::HashSet<String> =
            response.files.keys().cloned().collect();
        let _ = self.inner.transfers.update(transfer_id, |record| {
            for file in &mut record.files {
                if !accepted_ids.contains(&file.file_id) {
                    file.state = "declined".to_string();
                }
            }
            record.total_bytes = record
                .files
                .iter()
                .filter(|file| file.state != "declined")
                .map(|file| file.size)
                .sum();
        });
        let accepted: Vec<(String, SendFile)> = response
            .files
            .iter()
            .filter_map(|(file_id, token)| {
                files
                    .iter()
                    .position(|file| &file.id == file_id)
                    .map(|index| (token.clone(), files.remove(index)))
            })
            .collect();
        if accepted.is_empty() {
            return Err(SendFailure::Failed(
                "receiver returned no usable file tokens".to_string(),
            ));
        }

        for (token, file) in accepted {
            if control.cancel.is_cancelled() {
                return Err(if control.peer_cancelled.load(Ordering::SeqCst) {
                    SendFailure::CancelledByPeer
                } else {
                    SendFailure::CancelledLocally
                });
            }
            self.upload_one(
                transfer_id,
                &client,
                target,
                &response.session_id,
                &token,
                file,
                control,
            )
            .await?;
        }
        Ok(())
    }

    #[allow(clippy::too_many_arguments)]
    async fn upload_one(
        &self,
        transfer_id: &str,
        client: &LsHttpClientV2,
        target: &ResolvedTarget,
        session_id: &str,
        token: &str,
        file: SendFile,
        control: &SendControl,
    ) -> Result<(), SendFailure> {
        let file_id = file.id.clone();
        let declared_size = file.declared_size;
        let (tx, rx) = mpsc::channel::<Bytes>(STREAM_CHANNEL_CAPACITY);
        let failure: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let delivered = Arc::new(AtomicU64::new(0));

        let reader = tokio::spawn(stream_file(
            tokio::fs::File::from_std(file.file),
            declared_size,
            tx,
            control.cancel.clone(),
            failure.clone(),
            delivered.clone(),
        ));

        // Count bytes as the HTTP body consumes them; the reader's own count
        // is authoritative for correctness.
        let mut body_bytes = 0u64;
        let transfers = self.inner.transfers.clone();
        let events = self.inner.events.clone();
        let transfer_id_owned = transfer_id.to_string();
        let file_id_owned = file_id.clone();
        let body = localsend::reqwest::Body::wrap_stream(
            futures_util::stream::unfold(rx, |mut rx| async move {
                rx.recv().await.map(|chunk| (chunk, rx))
            })
            .map(move |chunk| {
                body_bytes += chunk.len() as u64;
                let bytes = body_bytes;
                if let Some(record) = transfers.update(&transfer_id_owned, |record| {
                    if let Some(file) = record.file_mut(&file_id_owned) {
                        file.transferred = bytes.min(file.size);
                    }
                    record.recompute();
                    if record.should_emit_progress() {
                        emit(&events, record.progress_event());
                    }
                }) {
                    let _ = record;
                }
                Ok::<Bytes, anyhow::Error>(chunk)
            }),
        );

        let upload = client
            .upload(
                ProtocolType::Https,
                &target.host,
                target.port,
                None,
                session_id,
                &file_id,
                token,
                body,
                control.cancel.clone(),
            )
            .await;

        // The reader returns the same handle it streamed from, so the size
        // check runs on that handle, not on a reopened path.
        let source = match reader.await {
            Ok(source) => Some(source),
            Err(error) => {
                record_failure(
                    &failure,
                    &control.cancel,
                    format!("file reader task failed: {error}"),
                );
                None
            }
        };
        if let Some(source) = &source {
            if let Ok(metadata) = source.metadata().await {
                if metadata.len() != declared_size {
                    record_failure(
                        &failure,
                        &control.cancel,
                        format!(
                            "file size changed while sending: {} instead of {declared_size}",
                            metadata.len()
                        ),
                    );
                }
            }
        }

        let read_failure = failure.lock().unwrap().clone();
        let delivered_bytes = delivered.load(Ordering::SeqCst);

        if let Some(reason) = read_failure {
            // A read failure wins over an HTTP success: the receiver may have
            // stored a truncated file.
            let _ = client
                .cancel(ProtocolType::Https, &target.host, target.port, session_id)
                .await;
            self.mark_file(transfer_id, &file_id, "failed", Some(reason.clone()));
            return Err(SendFailure::Failed(format!("file read failed: {reason}")));
        }

        match upload {
            Ok(()) if delivered_bytes == declared_size => {
                self.mark_file(transfer_id, &file_id, "completed", None);
                Ok(())
            }
            Ok(()) => {
                let reason = format!(
                    "upload reported success but only {delivered_bytes} of {declared_size} bytes were delivered"
                );
                let _ = client
                    .cancel(ProtocolType::Https, &target.host, target.port, session_id)
                    .await;
                self.mark_file(transfer_id, &file_id, "failed", Some(reason.clone()));
                Err(SendFailure::Failed(reason))
            }
            Err(error) => {
                let (state, reason) = match error {
                    ClientError::Cancelled if control.peer_cancelled.load(Ordering::SeqCst) => {
                        ("cancelled", "cancelled by peer".to_string())
                    }
                    ClientError::Cancelled => ("cancelled", "cancelled locally".to_string()),
                    other => ("failed", other.to_string()),
                };
                self.mark_file(transfer_id, &file_id, state, Some(reason.clone()));
                Err(if state == "cancelled" {
                    if control.peer_cancelled.load(Ordering::SeqCst) {
                        SendFailure::CancelledByPeer
                    } else {
                        SendFailure::CancelledLocally
                    }
                } else {
                    SendFailure::Failed(reason)
                })
            }
        }
    }

    fn mark_file(&self, transfer_id: &str, file_id: &str, state: &str, error: Option<String>) {
        if let Some(record) = self.inner.transfers.update(transfer_id, |record| {
            if let Some(file) = record.file_mut(file_id) {
                file.state = state.to_string();
                file.error = error.clone();
                if state == "completed" {
                    file.transferred = file.size;
                }
            }
            record.recompute();
        }) {
            emit(&self.inner.events, record.progress_event());
        }
    }

    fn mark_all_files(&self, transfer_id: &str, state: &str, error: Option<String>) {
        if let Some(record) = self.inner.transfers.update(transfer_id, |record| {
            for file in &mut record.files {
                file.state = state.to_string();
                file.error = error.clone();
            }
            record.recompute();
        }) {
            emit(&self.inner.events, record.progress_event());
        }
    }

    /// Cancels a transfer started by this engine. Returns `false` when the id
    /// is unknown or already terminal.
    pub fn cancel_transfer(&self, transfer_id: &str) -> bool {
        let controls = self.inner.controls.lock().unwrap();
        match controls.get(transfer_id) {
            Some(control) if !control.cancel.is_cancelled() => {
                control.cancel.cancel();
                true
            }
            _ => false,
        }
    }

    /// Cancels every running outgoing transfer (engine shutdown).
    pub fn cancel_all(&self) {
        for control in self.inner.controls.lock().unwrap().values() {
            control.cancel.cancel();
        }
    }

    /// A peer asked to cancel a transfer we are sending. The session id and
    /// the source address must both match; a peer cannot cancel someone
    /// else's transfer.
    pub fn cancel_from_peer(&self, ip: PeerIp, session_id: &str) -> bool {
        let host = ip.to_string();
        let controls = self.inner.controls.lock().unwrap();
        for control in controls.values() {
            if control.host != host {
                continue;
            }
            if control.session_id.lock().unwrap().as_deref() == Some(session_id) {
                control.peer_cancelled.store(true, Ordering::SeqCst);
                control.cancel.cancel();
                return true;
            }
        }
        false
    }
}

enum SendFailure {
    CancelledByPeer,
    CancelledLocally,
    Failed(String),
}

/// Outgoing sends require an explicitly trusted identity.
///
/// Trust is the persistent pairing record keyed by the exact TLS certificate
/// fingerprint. Reachability, an alias, an announcement or an IP address never
/// establishes it, and a successful unpinned probe is not an approval.
fn ensure_trusted(pairing: &PairedDevices, fingerprint: &str) -> Result<(), String> {
    if pairing.contains(fingerprint) {
        Ok(())
    } else {
        Err(format!(
            "the LocalSend device {} is not trusted; confirm its fingerprint in HyprLink first",
            sanitize_display(fingerprint)
        ))
    }
}

/// Streams `reader` into `tx`, enforcing the declared size.
///
/// On any read error, early EOF or size change, the failure is recorded and
/// the cancellation token is cancelled *before* this function returns and
/// drops `tx`: a closed channel must never look like a complete file.
async fn stream_file<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    declared_size: u64,
    tx: mpsc::Sender<Bytes>,
    cancel: CancellationToken,
    failure: Arc<Mutex<Option<String>>>,
    delivered: Arc<AtomicU64>,
) -> R {
    let mut buffer = BytesMut::zeroed(READ_CHUNK);
    let mut sent = 0u64;
    loop {
        if sent == declared_size {
            // One extra read detects a file that grew after fstat.
            match reader.read(&mut buffer[..]).await {
                Ok(0) => {}
                Ok(_) => record_failure(&failure, &cancel, "file changed size while sending"),
                Err(error) => {
                    record_failure(&failure, &cancel, format!("file read failed: {error}"))
                }
            }
            break;
        }
        match reader.read(&mut buffer[..]).await {
            Ok(0) => {
                record_failure(
                    &failure,
                    &cancel,
                    format!("unexpected EOF after {sent} of {declared_size} bytes"),
                );
                break;
            }
            Ok(read) => {
                let read = read as u64;
                let remaining = declared_size - sent;
                let take = read.min(remaining);
                if tx
                    .send(Bytes::copy_from_slice(&buffer[..take as usize]))
                    .await
                    .is_err()
                {
                    // The HTTP body stopped consuming; the upload reports the
                    // real error.
                    break;
                }
                sent += take;
                delivered.store(sent, Ordering::SeqCst);
                if read > remaining {
                    record_failure(&failure, &cancel, "file changed size while sending");
                    break;
                }
            }
            Err(error) => {
                record_failure(
                    &failure,
                    &cancel,
                    format!("file read failed after {sent} bytes: {error}"),
                );
                break;
            }
        }
    }
    reader
}

fn record_failure(
    failure: &Mutex<Option<String>>,
    cancel: &CancellationToken,
    reason: impl Into<String>,
) {
    let mut failure = failure.lock().unwrap();
    if failure.is_none() {
        *failure = Some(reason.into());
        // Cancel before the caller drops the channel sender.
        cancel.cancel();
    }
}

/// Small, dependency-free MIME table; unknown extensions are binary.
pub fn file_type_for(name: &str) -> String {
    let extension = name
        .rsplit_once('.')
        .map(|(_, extension)| extension.to_ascii_lowercase())
        .unwrap_or_default();
    let mime = match extension.as_str() {
        "txt" | "log" => "text/plain",
        "md" => "text/markdown",
        "json" => "application/json",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "mp4" => "video/mp4",
        "mp3" => "audio/mpeg",
        "zip" => "application/zip",
        "gz" | "zst" => "application/octet-stream",
        _ => "application/octet-stream",
    };
    mime.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;

    struct FailingReader {
        data: Cursor<Vec<u8>>,
        fail_after: usize,
    }

    impl tokio::io::AsyncRead for FailingReader {
        fn poll_read(
            mut self: std::pin::Pin<&mut Self>,
            _context: &mut std::task::Context<'_>,
            buffer: &mut tokio::io::ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            if self.data.position() as usize >= self.fail_after {
                return std::task::Poll::Ready(Err(std::io::Error::other("injected read error")));
            }
            let remaining = self.fail_after - self.data.position() as usize;
            let take = remaining.min(buffer.remaining());
            let mut chunk = vec![0u8; take];
            let read = std::io::Read::read(&mut self.data, &mut chunk).unwrap();
            buffer.put_slice(&chunk[..read]);
            std::task::Poll::Ready(Ok(()))
        }
    }

    struct EarlyEof {
        data: Cursor<Vec<u8>>,
    }

    impl tokio::io::AsyncRead for EarlyEof {
        fn poll_read(
            mut self: std::pin::Pin<&mut Self>,
            _context: &mut std::task::Context<'_>,
            buffer: &mut tokio::io::ReadBuf<'_>,
        ) -> std::task::Poll<std::io::Result<()>> {
            let mut chunk = vec![0u8; buffer.remaining()];
            let read = std::io::Read::read(&mut self.data, &mut chunk).unwrap();
            buffer.put_slice(&chunk[..read]);
            std::task::Poll::Ready(Ok(()))
        }
    }

    async fn run_reader<R: tokio::io::AsyncRead + Unpin + Send + 'static>(
        reader: R,
        declared: u64,
    ) -> (Option<String>, u64, usize) {
        let (tx, mut rx) = mpsc::channel::<Bytes>(4);
        let failure: Arc<Mutex<Option<String>>> = Arc::new(Mutex::new(None));
        let delivered = Arc::new(AtomicU64::new(0));
        let cancel = CancellationToken::new();
        let failure_task = failure.clone();
        let delivered_task = delivered.clone();
        let cancel_task = cancel.clone();

        // The same reader used in production, over a fault-injecting source.
        let reader_task = tokio::spawn(async move {
            stream_file(
                reader,
                declared,
                tx,
                cancel_task,
                failure_task,
                delivered_task,
            )
            .await
        });
        let mut total = 0usize;
        while let Some(chunk) = rx.recv().await {
            total += chunk.len();
        }
        reader_task.await.unwrap();
        let failure = failure.lock().unwrap().clone();
        (failure, delivered.load(Ordering::SeqCst), total)
    }

    #[tokio::test]
    async fn exact_bytes_are_delivered() {
        let data = vec![7u8; 10_000];
        let (failure, delivered, total) = run_reader(Cursor::new(data.clone()), 10_000).await;
        assert_eq!(failure, None);
        assert_eq!(delivered, 10_000);
        assert_eq!(total, 10_000);
    }

    #[tokio::test]
    async fn a_read_error_is_recorded_and_cancelled() {
        let reader = FailingReader {
            data: Cursor::new(vec![1u8; 10_000]),
            fail_after: 4_000,
        };
        let (failure, delivered, _total) = run_reader(reader, 10_000).await;
        assert!(failure.unwrap().contains("injected read error"));
        assert_eq!(delivered, 4_000);
    }

    #[tokio::test]
    async fn an_early_eof_is_recorded() {
        let (failure, delivered, _total) = run_reader(
            EarlyEof {
                data: Cursor::new(vec![1u8; 100]),
            },
            1_000,
        )
        .await;
        assert!(failure.unwrap().contains("unexpected EOF"));
        assert_eq!(delivered, 100);
    }

    #[tokio::test]
    async fn a_growing_file_is_recorded() {
        let (failure, _delivered, total) = run_reader(Cursor::new(vec![1u8; 2_000]), 1_000).await;
        assert!(failure.unwrap().contains("size"));
        assert_eq!(total, 1_000, "never more than the declared size is sent");
    }

    #[test]
    fn mime_types_are_mapped() {
        assert_eq!(file_type_for("a/b.jpg"), "image/jpeg");
        assert_eq!(file_type_for("note.TXT"), "text/plain");
        assert_eq!(file_type_for("archive.unknown"), "application/octet-stream");
        assert_eq!(file_type_for("noext"), "application/octet-stream");
    }

    #[test]
    fn trust_requires_the_exact_normalized_fingerprint() {
        let dir = tempfile::tempdir().unwrap();
        let mut pairing = PairedDevices::load(dir.path()).unwrap();
        let trusted = "ab".repeat(32);
        pairing
            .insert(trusted.clone(), "Phone".to_string(), vec![])
            .unwrap();

        // Exact fingerprint, any case.
        assert!(ensure_trusted(&pairing, &trusted).is_ok());
        assert!(ensure_trusted(&pairing, &trusted.to_uppercase()).is_ok());
        // A different identity never inherits the trust.
        assert!(ensure_trusted(&pairing, &"cd".repeat(32)).is_err());
        assert!(ensure_trusted(&pairing, "").is_err());
    }
}
