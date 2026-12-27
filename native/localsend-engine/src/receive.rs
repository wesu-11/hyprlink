//! Incoming LocalSend v2 transfer lifecycle.
//!
//! Every [`ServerEventV2`] variant is handled explicitly. Offers are published
//! to the approval controller, expire after a configurable timeout, and only
//! the first decision wins. Accepted files are written into an exclusive
//! temporary file and published atomically without overwriting anything.

use std::collections::{HashMap, HashSet};
use std::path::PathBuf;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use localsend::http::dto_v2::RegisterDtoV2;
use localsend::http::server::common::save::FileUploadTarget;
use localsend::http::server::v2::{PrepareUploadDecisionV2, ServerEventV2, SessionEndReasonV2};
use localsend::http::server::{PeerIp, ServerHandle};
use localsend::model::transfer::FileDto;
use serde::{Deserialize, Serialize};
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::config::LocalSendSettings;
use crate::discovery::{sanitize_display, DiscoveryService};
use crate::events::{emit, EngineEvent, EventSink};
use crate::identity::LocalSendIdentity;
use crate::mode::ApprovalMode;
use crate::pairing::PairedDevices;
use crate::safe_fs::{self, RelativePath, StagedDestination};
use crate::transfer::{
    epoch_ms, TransferDirection, TransferFile, TransferPeer, TransferRecord, TransferRegistry,
    TransferState,
};

/// How long a receive session may make no progress before it is cancelled.
const RECEIVE_IDLE_TIMEOUT: Duration = Duration::from_secs(300);
/// Expiry check interval.
const EXPIRY_TICK: Duration = Duration::from_millis(250);
/// Largest text message carried in an offer preview.
pub const MAX_MESSAGE_BYTES: usize = 16 * 1024;
/// How many resolved request ids are remembered to answer repeated decisions.
const MAX_RESOLVED: usize = 256;

/// Explicit peer verification state. Only the pinned core verifying the TLS
/// client certificate may produce [`PeerVerification::VerifiedTls`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PeerVerification {
    /// The core verified the sender certificate during the mTLS handshake.
    VerifiedTls,
    /// Plain HTTP: the fingerprint is self-reported. Never produced by this
    /// engine, which serves TLS only.
    UnverifiedHttp,
    /// TLS without a client certificate: the sender is anonymous.
    Unavailable,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingFile {
    pub file_id: String,
    /// Sanitized relative name for display.
    pub name: String,
    pub size: u64,
    pub file_type: String,
    pub sha256: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IncomingOffer {
    pub request_id: String,
    pub session_id: String,
    pub sender_alias: String,
    pub sender_version: String,
    pub sender_device_model: Option<String>,
    pub sender_device_type: Option<String>,
    pub sender_host: String,
    pub sender_port: u16,
    pub sender_protocol: String,
    /// Only set when the certificate was verified; never from request JSON.
    pub sender_fingerprint: Option<String>,
    pub verification: PeerVerification,
    pub paired: bool,
    pub files: Vec<IncomingFile>,
    pub total_bytes: u64,
    /// Text of a LocalSend message offer (single short text file).
    pub message_preview: Option<String>,
    pub expires_at_epoch_ms: u64,
}

/// The controller's answer for one offer.
#[derive(Clone, Debug)]
pub enum IncomingDecision {
    /// Accept every offered file, or only the given ids.
    Accept {
        file_ids: Option<Vec<String>>,
    },
    Decline,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "outcome", content = "details", rename_all = "snake_case")]
pub enum ResolveOutcome {
    Accepted {
        files: usize,
    },
    Declined,
    /// The offer had already been decided, expired or aborted.
    AlreadyResolved,
    Expired,
    UnknownRequest,
    InvalidFileIds,
    /// The sender is gone; the decision could not be delivered.
    Gone,
}

struct PendingOffer {
    offer: IncomingOffer,
    files: HashMap<String, FileDto>,
    decision_tx: oneshot::Sender<PrepareUploadDecisionV2>,
    deadline: Instant,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ReceiveFileState {
    Pending,
    Active,
    Finished,
    Failed,
}

struct ReceiveFile {
    dto: FileDto,
    relative: RelativePath,
    state: ReceiveFileState,
    transferred: u64,
    final_path: Option<PathBuf>,
    error: Option<String>,
}

struct ActiveReceive {
    session_id: String,
    offer: IncomingOffer,
    files: HashMap<String, ReceiveFile>,
    in_flight: usize,
    finished: usize,
    failed: usize,
    /// Set when the core (or this engine) ended the session.
    ended_reason: Option<String>,
    cancelled: bool,
    last_progress: Instant,
}

impl ActiveReceive {
    fn summary_state(&self) -> TransferState {
        if self.cancelled {
            TransferState::Cancelled
        } else if self.failed > 0 {
            TransferState::Failed
        } else {
            TransferState::Completed
        }
    }
}

struct Inner {
    settings: Arc<Mutex<LocalSendSettings>>,
    mode: ApprovalMode,
    events: EventSink,
    transfers: Arc<TransferRegistry>,
    pairing: Arc<Mutex<PairedDevices>>,
    discovery: Arc<DiscoveryService>,
    server: Arc<Mutex<Option<Arc<ServerHandle>>>>,
    clients: Arc<AtomicUsize>,
    identity: LocalSendIdentity,
    pending: Mutex<HashMap<String, PendingOffer>>,
    resolved: Mutex<HashMap<String, String>>,
    active: Mutex<HashMap<String, ActiveReceive>>,
}

#[derive(Clone)]
pub struct ReceiveService {
    inner: Arc<Inner>,
}

pub struct ReceiveDeps {
    pub settings: Arc<Mutex<LocalSendSettings>>,
    pub mode: ApprovalMode,
    pub events: EventSink,
    pub transfers: Arc<TransferRegistry>,
    pub pairing: Arc<Mutex<PairedDevices>>,
    pub discovery: Arc<DiscoveryService>,
    pub server: Arc<Mutex<Option<Arc<ServerHandle>>>>,
    pub clients: Arc<AtomicUsize>,
    pub identity: LocalSendIdentity,
}

impl ReceiveService {
    pub fn new(deps: ReceiveDeps) -> Self {
        Self {
            inner: Arc::new(Inner {
                settings: deps.settings,
                mode: deps.mode,
                events: deps.events,
                transfers: deps.transfers,
                pairing: deps.pairing,
                discovery: deps.discovery,
                server: deps.server,
                clients: deps.clients,
                identity: deps.identity,
                pending: Mutex::new(HashMap::new()),
                resolved: Mutex::new(HashMap::new()),
                active: Mutex::new(HashMap::new()),
            }),
        }
    }

    pub fn pending_offers(&self) -> Vec<IncomingOffer> {
        let mut offers: Vec<IncomingOffer> = self
            .inner
            .pending
            .lock()
            .unwrap()
            .values()
            .map(|pending| pending.offer.clone())
            .collect();
        offers.sort_by(|left, right| left.request_id.cmp(&right.request_id));
        offers
    }

    /// A consistent copy of the current runtime settings.
    pub fn settings(&self) -> LocalSendSettings {
        self.inner.settings.lock().unwrap().clone()
    }

    /// Declines every pending offer (for example when the last approval client
    /// disconnects).
    pub fn decline_all_pending(&self, reason: &str) -> usize {
        let pending: Vec<(String, PendingOffer)> = {
            let mut pending = self.inner.pending.lock().unwrap();
            let ids: Vec<String> = pending.keys().cloned().collect();
            ids.into_iter()
                .filter_map(|id| pending.remove(&id).map(|offer| (id, offer)))
                .collect()
        };
        let count = pending.len();
        for (id, pending) in pending {
            let _ = pending.decision_tx.send(PrepareUploadDecisionV2::Decline);
            self.mark_resolved(&id, "declined", reason);
        }
        count
    }

    /// Handles one event from the pinned core's v2 server.
    pub async fn handle_event(&self, event: ServerEventV2) {
        match event {
            ServerEventV2::Register { ip, info } => {
                // The core only emits this on TLS when the claimed
                // fingerprint matches the verified client certificate.
                self.inner
                    .discovery
                    .observe_inbound(ip, &info.fingerprint, &info)
                    .await;
                self.update_paired_channels(&info.fingerprint, &info.alias);
            }
            ServerEventV2::PrepareUpload {
                session_id,
                ip,
                info,
                sender_fingerprint,
                files,
                decision_tx,
            } => {
                self.handle_prepare_upload(
                    session_id,
                    ip,
                    info,
                    sender_fingerprint,
                    files,
                    decision_tx,
                )
                .await;
            }
            ServerEventV2::FileUpload {
                session_id,
                file_id,
                file,
                target_tx,
            } => self.handle_file_upload(session_id, file_id, file, target_tx),
            ServerEventV2::SessionEnd { session_id, reason } => {
                self.handle_session_end(&session_id, reason);
            }
            ServerEventV2::PrepareUploadAborted { session_id } => {
                let removed = {
                    let mut pending = self.inner.pending.lock().unwrap();
                    let removed = pending.remove(&session_id);
                    if removed.is_some() {
                        insert_resolved(&mut self.inner.resolved.lock().unwrap(), &session_id);
                    }
                    removed
                };
                if removed.is_some() {
                    self.mark_resolved(&session_id, "aborted", "sender aborted");
                }
            }
            // Outgoing transfers are cancelled by the send path; the event is
            // routed there by the engine.
            ServerEventV2::CancelReceived { .. } => {}
            // The listener is supervised by the engine's server loop.
            ServerEventV2::ListenerFailed { .. } => {}
        }
    }

    async fn handle_prepare_upload(
        &self,
        session_id: String,
        ip: PeerIp,
        info: RegisterDtoV2,
        sender_fingerprint: Option<String>,
        files: HashMap<String, FileDto>,
        decision_tx: oneshot::Sender<PrepareUploadDecisionV2>,
    ) {
        if decision_tx.is_closed() {
            return;
        }
        let settings = self.settings();
        // Only the core's verified certificate fingerprint can establish a
        // verified peer; `info.fingerprint` is self-reported.
        let verification = match &sender_fingerprint {
            Some(_) => PeerVerification::VerifiedTls,
            None => PeerVerification::Unavailable,
        };
        if verification == PeerVerification::VerifiedTls {
            if let Some(fingerprint) = &sender_fingerprint {
                self.inner
                    .discovery
                    .observe_inbound(ip, fingerprint, &info)
                    .await;
                self.update_paired_channels(fingerprint, &info.alias);
            }
        }

        let expires_at_epoch_ms = epoch_ms() + settings.offer_timeout.as_millis() as u64;
        let paired = verification == PeerVerification::VerifiedTls
            && sender_fingerprint.as_deref().is_some_and(|fingerprint| {
                self.inner.pairing.lock().unwrap().contains(fingerprint)
            });

        let mut incoming_files = Vec::new();
        let mut total_bytes = 0u64;
        let mut validation_error = None;
        if files.len() > settings.max_files_per_request {
            validation_error = Some(format!(
                "too many files: {} (limit {})",
                files.len(),
                settings.max_files_per_request
            ));
        }
        for dto in files.values() {
            total_bytes = total_bytes.saturating_add(dto.size);
            if dto.size > settings.max_file_bytes {
                validation_error = Some(format!(
                    "file too large: {} bytes (limit {})",
                    dto.size, settings.max_file_bytes
                ));
            }
            match RelativePath::parse(&dto.file_name) {
                Ok(relative) => incoming_files.push(IncomingFile {
                    file_id: dto.id.clone(),
                    name: relative.to_wire(),
                    size: dto.size,
                    file_type: dto.file_type.clone(),
                    sha256: dto.sha256.clone(),
                }),
                Err(error) => {
                    validation_error = Some(format!(
                        "unsafe file name {:?}: {error}",
                        sanitize_display(&dto.file_name)
                    ));
                }
            }
        }
        if total_bytes > settings.max_request_bytes {
            validation_error = Some(format!(
                "request too large: {total_bytes} bytes (limit {})",
                settings.max_request_bytes
            ));
        }
        if validation_error.is_none() {
            if let Err(error) =
                safe_fs::ensure_space(&settings.receive_dir, total_bytes, settings.min_free_bytes)
            {
                validation_error = Some(format!("not enough space: {error}"));
            }
        }
        incoming_files.sort_by(|left, right| left.name.cmp(&right.name));

        let message_preview = message_of(&files);
        let offer = IncomingOffer {
            request_id: session_id.clone(),
            session_id: session_id.clone(),
            sender_alias: sanitize_display(&info.alias),
            sender_version: info.version.clone(),
            sender_device_model: info.device_model.as_deref().map(sanitize_display),
            sender_device_type: info
                .device_type
                .as_ref()
                .map(|device_type| format!("{device_type:?}").to_lowercase()),
            sender_host: ip.to_string(),
            sender_port: info.port,
            sender_protocol: info.protocol.as_str().to_string(),
            sender_fingerprint: sender_fingerprint.clone(),
            verification,
            paired,
            files: incoming_files,
            total_bytes,
            message_preview,
            expires_at_epoch_ms,
        };

        // Approval-required offers are registered in `pending` before their
        // event is published (below), so a consumer reacting to the event on
        // another worker can always resolve the offer. The immediate-decision
        // paths keep their existing request-then-resolved event ordering.
        if let Some(reason) = validation_error {
            emit(
                &self.inner.events,
                EngineEvent::new("localsend.incoming.request", &offer),
            );
            let _ = decision_tx.send(PrepareUploadDecisionV2::Decline);
            self.mark_resolved(&session_id, "declined", &reason);
            return;
        }

        // Only an explicitly paired, TLS-verified peer may be auto-accepted,
        // and only in service mode: the harness asks for every offer.
        if self.inner.mode == ApprovalMode::Service && settings.auto_accept_paired && paired {
            emit(
                &self.inner.events,
                EngineEvent::new("localsend.incoming.request", &offer),
            );
            let accepted: HashSet<String> = files.keys().cloned().collect();
            if decision_tx
                .send(PrepareUploadDecisionV2::Accept(accepted.clone()))
                .is_ok()
            {
                self.begin_session(&offer, &files, &accepted);
            }
            self.mark_resolved(&session_id, "accepted", "paired auto-accept");
            return;
        }

        // Service mode without a connected authorized client has no approval
        // controller: decline instead of leaving the sender waiting.
        if self.inner.mode == ApprovalMode::Service
            && self.inner.clients.load(Ordering::SeqCst) == 0
        {
            emit(
                &self.inner.events,
                EngineEvent::new("localsend.incoming.request", &offer),
            );
            let _ = decision_tx.send(PrepareUploadDecisionV2::Decline);
            self.mark_resolved(&session_id, "declined", "approval controller unavailable");
            return;
        }

        // Register before publishing: the serialized event is built first so
        // the lock is held only for the insert and the broadcast send. A
        // consumer that observes the event can therefore always find the
        // offer in `pending` (or already resolved), never UnknownRequest.
        let deadline = Instant::now() + settings.offer_timeout;
        let event = EngineEvent::new("localsend.incoming.request", &offer);
        {
            let mut pending = self.inner.pending.lock().unwrap();
            pending.insert(
                session_id,
                PendingOffer {
                    offer,
                    files,
                    decision_tx,
                    deadline,
                },
            );
            emit(&self.inner.events, event);
        }
    }

    /// Applies the first decision for an offer. Later decisions report
    /// [`ResolveOutcome::AlreadyResolved`].
    pub fn resolve_incoming(&self, request_id: &str, decision: IncomingDecision) -> ResolveOutcome {
        let pending = {
            let mut pending_map = self.inner.pending.lock().unwrap();
            let Some(candidate) = pending_map.get(request_id) else {
                return if self.inner.resolved.lock().unwrap().contains_key(request_id) {
                    ResolveOutcome::AlreadyResolved
                } else {
                    ResolveOutcome::UnknownRequest
                };
            };
            if Instant::now() >= candidate.deadline {
                let expired = pending_map.remove(request_id).expect("checked above");
                insert_resolved(&mut self.inner.resolved.lock().unwrap(), request_id);
                drop(pending_map);
                let _ = expired.decision_tx.send(PrepareUploadDecisionV2::Decline);
                self.mark_resolved(request_id, "declined", "expired");
                return ResolveOutcome::Expired;
            }
            if let IncomingDecision::Accept {
                file_ids: Some(ids),
            } = &decision
            {
                let unique: HashSet<&String> = ids.iter().collect();
                if unique.is_empty() || !unique.iter().all(|id| candidate.files.contains_key(*id)) {
                    return ResolveOutcome::InvalidFileIds;
                }
            }
            let pending = pending_map.remove(request_id).expect("checked above");
            // Mark it resolved before releasing the lock, so a concurrent
            // decision can never see "neither pending nor resolved".
            insert_resolved(&mut self.inner.resolved.lock().unwrap(), request_id);
            pending
        };

        match decision {
            IncomingDecision::Decline => {
                let delivered = pending
                    .decision_tx
                    .send(PrepareUploadDecisionV2::Decline)
                    .is_ok();
                self.mark_resolved(request_id, "declined", "declined by controller");
                if delivered {
                    ResolveOutcome::Declined
                } else {
                    ResolveOutcome::Gone
                }
            }
            IncomingDecision::Accept { file_ids } => {
                let accepted: HashSet<String> = match file_ids {
                    Some(ids) => ids.into_iter().collect(),
                    None => pending.files.keys().cloned().collect(),
                };

                let is_message = pending.offer.message_preview.is_some();
                if is_message {
                    let _ = pending
                        .decision_tx
                        .send(PrepareUploadDecisionV2::Accept(HashSet::new()));
                    self.complete_message(&pending.offer);
                    self.mark_resolved(request_id, "accepted", "message accepted");
                    return ResolveOutcome::Accepted { files: 0 };
                }

                self.begin_session(&pending.offer, &pending.files, &accepted);
                if pending
                    .decision_tx
                    .send(PrepareUploadDecisionV2::Accept(accepted.clone()))
                    .is_err()
                {
                    self.mark_resolved(request_id, "failed", "sender gone");
                    return ResolveOutcome::Gone;
                }
                self.mark_resolved(request_id, "accepted", "accepted by controller");
                ResolveOutcome::Accepted {
                    files: accepted.len(),
                }
            }
        }
    }

    fn begin_session(
        &self,
        offer: &IncomingOffer,
        files: &HashMap<String, FileDto>,
        accepted: &HashSet<String>,
    ) {
        let mut receive_files = HashMap::new();
        let mut transfer_files = Vec::new();
        for (file_id, dto) in files {
            if !accepted.contains(file_id) {
                continue;
            }
            let relative = RelativePath::parse(&dto.file_name)
                .unwrap_or_else(|_| RelativePath::parse("untitled").expect("static name"));
            transfer_files.push(TransferFile {
                file_id: file_id.clone(),
                name: relative.to_wire(),
                size: dto.size,
                transferred: 0,
                state: "pending".to_string(),
                error: None,
                path: None,
            });
            receive_files.insert(
                file_id.clone(),
                ReceiveFile {
                    dto: dto.clone(),
                    relative,
                    state: ReceiveFileState::Pending,
                    transferred: 0,
                    final_path: None,
                    error: None,
                },
            );
        }

        let record = TransferRecord::new(
            offer.session_id.clone(),
            TransferDirection::Incoming,
            TransferPeer {
                alias: offer.sender_alias.clone(),
                fingerprint: offer.sender_fingerprint.clone(),
                host: offer.sender_host.clone(),
                port: offer.sender_port,
                verified_tls: offer.verification == PeerVerification::VerifiedTls,
            },
            transfer_files,
        );
        self.inner.transfers.insert(record.clone());
        emit(&self.inner.events, record.started_event());
        self.inner.active.lock().unwrap().insert(
            offer.session_id.clone(),
            ActiveReceive {
                session_id: offer.session_id.clone(),
                offer: offer.clone(),
                files: receive_files,
                in_flight: 0,
                finished: 0,
                failed: 0,
                ended_reason: None,
                cancelled: false,
                last_progress: Instant::now(),
            },
        );
    }

    fn complete_message(&self, offer: &IncomingOffer) {
        let mut record = TransferRecord::new(
            offer.session_id.clone(),
            TransferDirection::Incoming,
            TransferPeer {
                alias: offer.sender_alias.clone(),
                fingerprint: offer.sender_fingerprint.clone(),
                host: offer.sender_host.clone(),
                port: offer.sender_port,
                verified_tls: offer.verification == PeerVerification::VerifiedTls,
            },
            offer
                .files
                .iter()
                .map(|file| TransferFile {
                    file_id: file.file_id.clone(),
                    name: file.name.clone(),
                    size: file.size,
                    transferred: 0,
                    state: "completed".to_string(),
                    error: None,
                    path: None,
                })
                .collect(),
        );
        record.message = offer.message_preview.clone();
        record.state = TransferState::Completed;
        record.finished_epoch_ms = Some(epoch_ms());
        self.inner.transfers.insert(record.clone());
        emit(&self.inner.events, record.started_event());
        emit(&self.inner.events, record.terminal_event());
    }

    fn handle_file_upload(
        &self,
        session_id: String,
        file_id: String,
        dto: FileDto,
        target_tx: oneshot::Sender<FileUploadTarget>,
    ) {
        let settings = self.settings();
        let prepared = {
            let mut active = self.inner.active.lock().unwrap();
            let Some(session) = active.get_mut(&session_id) else {
                return;
            };
            let Some(file) = session.files.get_mut(&file_id) else {
                return;
            };
            if file.state != ReceiveFileState::Pending || file.dto.id != dto.id {
                return;
            }
            match StagedDestination::create(&settings.receive_dir, &file.relative) {
                Ok(staged) => {
                    file.state = ReceiveFileState::Active;
                    session.in_flight += 1;
                    session.last_progress = Instant::now();
                    Some(staged)
                }
                Err(error) => {
                    file.state = ReceiveFileState::Failed;
                    file.error = Some(error.to_string());
                    session.failed += 1;
                    session.last_progress = Instant::now();
                    None
                }
            }
        };

        let Some(staged) = prepared else {
            // Dropping the responder makes the core answer the sender with an
            // error instead of writing anywhere.
            return;
        };

        let (result_tx, result_rx) = oneshot::channel();
        let (progress_tx, progress_rx) = mpsc::channel::<u64>(16);
        let target = FileUploadTarget::Path {
            path: staged.temp_path().to_path_buf(),
            result_tx,
            progress_tx: Some(progress_tx),
        };
        if target_tx.send(target).is_err() {
            let mut active = self.inner.active.lock().unwrap();
            if let Some(session) = active.get_mut(&session_id) {
                session.in_flight = session.in_flight.saturating_sub(1);
                if let Some(file) = session.files.get_mut(&file_id) {
                    file.state = ReceiveFileState::Failed;
                    file.error = Some("upload request ended".to_string());
                }
                session.failed += 1;
            }
            drop(active);
            self.finalize_if_done(&session_id);
            return;
        }

        let service = self.clone();
        tokio::spawn(async move {
            service
                .finish_upload(session_id, file_id, staged, progress_rx, result_rx)
                .await;
        });
    }

    async fn finish_upload(
        &self,
        session_id: String,
        file_id: String,
        mut staged: StagedDestination,
        mut progress_rx: mpsc::Receiver<u64>,
        result_rx: oneshot::Receiver<Result<(), String>>,
    ) {
        let mut result_rx = result_rx;
        let outcome = loop {
            tokio::select! {
                progress = progress_rx.recv() => {
                    if let Some(bytes) = progress {
                        self.record_file_progress(&session_id, &file_id, bytes);
                    }
                }
                result = &mut result_rx => {
                    break match result {
                        Ok(Ok(())) => Ok(()),
                        Ok(Err(reason)) => Err(reason),
                        Err(_) => Err("upload aborted".to_string()),
                    };
                }
            }
        };

        let (final_state, error, final_path) = match outcome {
            Ok(()) => match staged.publish() {
                Ok(path) => (ReceiveFileState::Finished, None, Some(path)),
                Err(error) => (
                    ReceiveFileState::Failed,
                    Some(format!(
                        "file arrived but could not be published: {error}; \
                         the sender may believe the transfer succeeded"
                    )),
                    None,
                ),
            },
            Err(reason) => {
                staged.discard();
                (ReceiveFileState::Failed, Some(reason), None)
            }
        };

        {
            let mut active = self.inner.active.lock().unwrap();
            if let Some(session) = active.get_mut(&session_id) {
                session.in_flight = session.in_flight.saturating_sub(1);
                session.last_progress = Instant::now();
                if let Some(file) = session.files.get_mut(&file_id) {
                    file.state = final_state;
                    file.error = error.clone();
                    file.final_path = final_path.clone();
                }
                match final_state {
                    ReceiveFileState::Finished => session.finished += 1,
                    ReceiveFileState::Failed => session.failed += 1,
                    _ => {}
                }
            }
        }

        if let Some(record) = self.inner.transfers.update(&session_id, |record| {
            if let Some(file) = record.file_mut(&file_id) {
                file.state = match final_state {
                    ReceiveFileState::Finished => "completed",
                    _ => "failed",
                }
                .to_string();
                file.error = error.clone();
                file.path = final_path.as_ref().map(|path| path.display().to_string());
                if final_state == ReceiveFileState::Finished {
                    file.transferred = file.size;
                }
            }
            record.recompute();
        }) {
            emit(&self.inner.events, record.progress_event());
        }
        self.finalize_if_done(&session_id);
    }

    fn record_file_progress(&self, session_id: &str, file_id: &str, bytes: u64) {
        {
            let mut active = self.inner.active.lock().unwrap();
            if let Some(session) = active.get_mut(session_id) {
                session.last_progress = Instant::now();
                if let Some(file) = session.files.get_mut(file_id) {
                    file.transferred = bytes;
                }
            }
        }
        if let Some(record) = self.inner.transfers.update(session_id, |record| {
            if let Some(file) = record.file_mut(file_id) {
                file.transferred = bytes;
            }
            record.recompute();
            if record.should_emit_progress() {
                emit(&self.inner.events, record.progress_event());
            }
        }) {
            let _ = record;
        }
    }

    fn handle_session_end(&self, session_id: &str, reason: SessionEndReasonV2) {
        {
            let mut active = self.inner.active.lock().unwrap();
            let Some(session) = active.get_mut(session_id) else {
                return;
            };
            session.ended_reason = Some(match reason {
                SessionEndReasonV2::Finished => "finished".to_string(),
                SessionEndReasonV2::Cancelled => "cancelled by sender".to_string(),
            });
            if reason == SessionEndReasonV2::Cancelled {
                session.cancelled = true;
            }
        }
        self.finalize_if_done(session_id);
    }

    /// Cancels an active incoming session locally (IPC `localsend.cancelTransfer`).
    pub async fn cancel_incoming(&self, session_id: &str) -> bool {
        let sender = {
            let mut active = self.inner.active.lock().unwrap();
            let Some(session) = active.get_mut(session_id) else {
                return false;
            };
            if session.cancelled {
                return false;
            }
            session.cancelled = true;
            session.ended_reason = Some("cancelled locally".to_string());
            session.offer.clone()
        };
        let server = { self.inner.server.lock().unwrap().clone() };
        if let Some(server) = server {
            let _ = server.cancel_v2_session(session_id).await;
        }
        // Best effort: tell the sender over HTTPS, pinned to its certificate.
        if sender.sender_protocol == "https" {
            if let Some(fingerprint) = sender.sender_fingerprint.clone() {
                match localsend::http::client::LsHttpClientV2::try_new(
                    self.inner.identity.key_pem(),
                    self.inner.identity.cert_pem(),
                    Some(fingerprint),
                    Some(Duration::from_secs(5)),
                ) {
                    Ok(client) => {
                        let _ = client
                            .cancel(
                                localsend::model::discovery::ProtocolType::Https,
                                &sender.sender_host,
                                sender.sender_port,
                                session_id,
                            )
                            .await;
                    }
                    Err(error) => tracing::warn!(%error, "could not build cancel client"),
                }
            }
        }
        self.finalize_if_done(session_id);
        true
    }

    fn finalize_if_done(&self, session_id: &str) {
        let summary = {
            let mut active = self.inner.active.lock().unwrap();
            let Some(session) = active.get(session_id) else {
                return;
            };
            if session.ended_reason.is_none() || session.in_flight > 0 {
                return;
            }
            let session = active.remove(session_id).unwrap();
            Some(session)
        };
        let Some(session) = summary else {
            return;
        };
        let state = session.summary_state();
        let reason = session.ended_reason.clone();
        if let Some(record) = self.inner.transfers.finish(session_id, state, reason) {
            emit(&self.inner.events, record.terminal_event());
        }
    }

    fn update_paired_channels(&self, fingerprint: &str, alias: &str) {
        let channels = self
            .inner
            .discovery
            .device_by_fingerprint(fingerprint)
            .map(|stored| crate::pairing::PairedChannel::channels_of(&stored))
            .unwrap_or_default();
        if channels.is_empty() {
            return;
        }
        let mut pairing = self.inner.pairing.lock().unwrap();
        if pairing.contains(fingerprint) {
            let _ = pairing.update(fingerprint, alias, channels);
        }
    }

    fn mark_resolved(&self, request_id: &str, decision: &str, reason: &str) {
        insert_resolved(&mut self.inner.resolved.lock().unwrap(), request_id);
        emit(
            &self.inner.events,
            EngineEvent::new(
                "localsend.incoming.resolved",
                serde_json::json!({
                    "requestId": request_id,
                    "decision": decision,
                    "reason": reason,
                }),
            ),
        );
    }

    /// Spawns the offer expiry and receive idle-timeout loop.
    pub fn start_expiry(self: &Arc<Self>, stop: CancellationToken) -> JoinHandle<()> {
        let service = self.clone();
        tokio::spawn(async move {
            let mut interval = tokio::time::interval(EXPIRY_TICK);
            interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                tokio::select! {
                    _ = stop.cancelled() => break,
                    _ = interval.tick() => service.expire_once().await,
                }
            }
        })
    }

    async fn expire_once(&self) {
        let expired: Vec<(String, PendingOffer)> = {
            let mut pending = self.inner.pending.lock().unwrap();
            let mut resolved = self.inner.resolved.lock().unwrap();
            let now = Instant::now();
            let ids: Vec<String> = pending
                .iter()
                .filter(|(_, offer)| now >= offer.deadline)
                .map(|(id, _)| id.clone())
                .collect();
            ids.into_iter()
                .filter_map(|id| {
                    let offer = pending.remove(&id)?;
                    insert_resolved(&mut resolved, &id);
                    Some((id, offer))
                })
                .collect()
        };
        for (id, pending) in expired {
            let _ = pending.decision_tx.send(PrepareUploadDecisionV2::Decline);
            self.mark_resolved(&id, "declined", "expired");
        }

        // A session that stops making progress (sender vanished without a
        // cancel) would keep the core's single slot forever.
        let stale: Option<String> = {
            let active = self.inner.active.lock().unwrap();
            active
                .values()
                .find(|session| {
                    session.ended_reason.is_none()
                        && session.last_progress.elapsed() > RECEIVE_IDLE_TIMEOUT
                })
                .map(|session| session.session_id.clone())
        };
        if let Some(session_id) = stale {
            tracing::warn!(%session_id, "incoming session idle timeout");
            let server = { self.inner.server.lock().unwrap().clone() };
            if let Some(server) = server {
                let _ = server.cancel_v2_session(&session_id).await;
            }
            {
                let mut active = self.inner.active.lock().unwrap();
                if let Some(session) = active.get_mut(&session_id) {
                    session.cancelled = true;
                    session.ended_reason = Some("idle timeout".to_string());
                }
            }
            self.finalize_if_done(&session_id);
        }
    }
}

/// Remembers a resolved request id, bounded so a long-running engine does not
/// grow without limit.
fn insert_resolved(resolved: &mut HashMap<String, String>, request_id: &str) {
    if !resolved.contains_key(request_id) && resolved.len() >= MAX_RESOLVED {
        if let Some(oldest) = resolved.keys().next().cloned() {
            resolved.remove(&oldest);
        }
    }
    resolved.insert(request_id.to_string(), "resolved".to_string());
}

/// Returns the text of a LocalSend message: a single short text file whose
/// content is already carried in the preview.
fn message_of(files: &HashMap<String, FileDto>) -> Option<String> {
    if files.len() != 1 {
        return None;
    }
    let file = files.values().next()?;
    if file.file_type != "text" && !file.file_type.starts_with("text/") {
        return None;
    }
    if file.size > MAX_MESSAGE_BYTES as u64 {
        return None;
    }
    let preview = file.preview.as_deref()?;
    if preview.len() > MAX_MESSAGE_BYTES {
        return None;
    }
    Some(preview.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn text_file(preview: &str, size: u64) -> FileDto {
        FileDto {
            id: "id".to_string(),
            file_name: "id.txt".to_string(),
            size,
            file_type: "text/plain".to_string(),
            sha256: None,
            preview: Some(preview.to_string()),
            metadata: None,
        }
    }

    #[test]
    fn short_text_is_a_message() {
        let files = HashMap::from([("id".to_string(), text_file("hello", 5))]);
        assert_eq!(message_of(&files).as_deref(), Some("hello"));
    }

    #[test]
    fn oversized_text_is_not_a_message() {
        let long = "a".repeat(MAX_MESSAGE_BYTES + 1);
        let files = HashMap::from([(
            "id".to_string(),
            text_file(&long, (MAX_MESSAGE_BYTES + 1) as u64),
        )]);
        assert_eq!(message_of(&files), None);
        // A small claimed size does not bypass the preview length check.
        let files = HashMap::from([("id".to_string(), text_file(&long, 1))]);
        assert_eq!(message_of(&files), None);
    }

    #[test]
    fn multiple_files_are_not_a_message() {
        let files = HashMap::from([
            ("a".to_string(), text_file("a", 1)),
            ("b".to_string(), text_file("b", 1)),
        ]);
        assert_eq!(message_of(&files), None);
    }
}
