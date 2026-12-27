//! Integration tests of the LocalSend engine against a second in-process
//! LocalSend peer (the same pinned core on both ends).
//!
//! These prove protocol interoperability between two HyprLink engines on
//! loopback. They do not prove interoperability with the official mobile app:
//! that remains a user-run phone check.

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::time::Duration;

use hyprlink_ls_engine::config::{EngineConfig, LocalSendSettings};
use hyprlink_ls_engine::engine::{Engine, EngineHandle};
use hyprlink_ls_engine::events::EngineEvent;
use hyprlink_ls_engine::identity::LocalSendIdentity;
use hyprlink_ls_engine::mode::ApprovalMode;
use hyprlink_ls_engine::receive::{
    IncomingDecision, IncomingOffer, PeerVerification, ResolveOutcome,
};
use hyprlink_ls_engine::send::SendTargetParams;
use localsend::http::client::v2::LsHttpClientV2;
use localsend::http::dto_v2::{PrepareUploadRequestDtoV2, RegisterDtoV2};
use localsend::http::server::v2::PrepareUploadDecisionV2;
use localsend::model::discovery::ProtocolType;
use localsend::model::transfer::FileDto;
use serde_json::Value;
use tokio::sync::broadcast;

const EVENT_TIMEOUT: Duration = Duration::from_secs(20);

struct TestEngine {
    handle: EngineHandle,
    _dir: tempfile::TempDir,
}

impl TestEngine {
    fn port(&self) -> u16 {
        self.handle.status()["port"].as_u64().unwrap() as u16
    }

    fn fingerprint(&self) -> String {
        self.handle.status()["fingerprint"]
            .as_str()
            .unwrap()
            .to_string()
    }

    fn receive_dir(&self) -> PathBuf {
        PathBuf::from(self.handle.status()["receiveDir"].as_str().unwrap())
    }
}

async fn start_engine(name: &str, offer_timeout: Duration) -> TestEngine {
    start_engine_with(name, offer_timeout, ApprovalMode::Harness, false).await
}

async fn start_engine_with(
    name: &str,
    offer_timeout: Duration,
    mode: ApprovalMode,
    auto_accept_paired: bool,
) -> TestEngine {
    let dir = tempfile::tempdir().expect("temp dir");
    let settings = LocalSendSettings {
        alias: format!("HyprLink · {name}"),
        port: 0,
        multicast_port: 0,
        state_dir: dir.path().join("localsend-state"),
        receive_dir: dir.path().join("receive"),
        offer_timeout,
        device_expiry: Duration::from_secs(60),
        max_file_bytes: 10 * 1024 * 1024,
        max_request_bytes: 20 * 1024 * 1024,
        max_files_per_request: 100,
        min_free_bytes: 0,
        auto_accept_paired,
    };
    let config = EngineConfig::from_values_with(dir.path(), None, Some("warn".into()), settings)
        .expect("config");
    let handle = Engine::new(config, mode)
        .start()
        .await
        .expect("engine start");
    TestEngine { handle, _dir: dir }
}

async fn next_event(
    events: &mut broadcast::Receiver<EngineEvent>,
    name: &str,
    timeout: Duration,
) -> Value {
    tokio::time::timeout(timeout, async {
        loop {
            match events.recv().await {
                Ok(event) if event.name == name => return event.data,
                Ok(_) => {}
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(error) => panic!("event stream failed: {error}"),
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {name}"))
}

async fn wait_for_path(path: &Path, timeout: Duration) -> bool {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        if path.exists() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    path.exists()
}

/// Discovers the receiver and explicitly trusts its fingerprint. Outgoing
/// sends require a saved pairing: a successful HTTPS probe alone is not an
/// approval.
async fn discover_and_pair(sender: &TestEngine, receiver: &TestEngine) {
    sender
        .handle
        .discover_manual("127.0.0.1", receiver.port())
        .await
        .expect("manual discovery");
    sender
        .handle
        .pair_device(&receiver.fingerprint())
        .expect("pair the receiver");
}

/// Answers the next incoming offer with `accept`.
async fn answer_next_offer(
    handle: &EngineHandle,
    events: &mut broadcast::Receiver<EngineEvent>,
    accept: bool,
) -> (IncomingOffer, ResolveOutcome) {
    let data = next_event(events, "localsend.incoming.request", EVENT_TIMEOUT).await;
    let offer: IncomingOffer = serde_json::from_value(data).expect("offer shape");
    let decision = if accept {
        IncomingDecision::Accept { file_ids: None }
    } else {
        IncomingDecision::Decline
    };
    let outcome = handle.resolve_incoming(&offer.request_id, decision);
    (offer, outcome)
}

async fn wait_for_transfer_state(
    handle: &EngineHandle,
    transfer_id: &str,
    states: &[&str],
    timeout: Duration,
) -> Value {
    let deadline = tokio::time::Instant::now() + timeout;
    while tokio::time::Instant::now() < deadline {
        let transfers = handle.transfers();
        if let Some(record) = transfers
            .iter()
            .find(|record| record.transfer_id == transfer_id)
        {
            let state = serde_json::to_value(record.state).unwrap();
            if states.contains(&state.as_str().unwrap()) {
                return serde_json::to_value(record).unwrap();
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("transfer {transfer_id} did not reach {states:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn send_and_receive_round_trip_with_collision_safe_names() {
    let receiver = start_engine("receiver", Duration::from_secs(10)).await;
    let sender = start_engine("sender", Duration::from_secs(10)).await;
    let mut sender_events = sender.handle.subscribe();
    let _ = &mut sender_events;
    let mut receiver_events = receiver.handle.subscribe();

    discover_and_pair(&sender, &receiver).await;

    let source_dir = tempfile::tempdir().unwrap();
    let source = source_dir.path().join("note.txt");
    std::fs::write(&source, b"hello localsend").unwrap();

    // First transfer: accept, wait for the published file.
    let transfer_id = sender
        .handle
        .send_files(
            SendTargetParams {
                require_paired: false,
                fingerprint: Some(receiver.fingerprint()),
                host: None,
                port: None,
            },
            vec![source.clone()],
        )
        .await
        .expect("send starts");
    let (offer, outcome) = answer_next_offer(&receiver.handle, &mut receiver_events, true).await;
    assert_eq!(outcome, ResolveOutcome::Accepted { files: 1 });
    assert_eq!(offer.verification, PeerVerification::VerifiedTls);
    assert_eq!(
        offer.sender_fingerprint.as_deref(),
        Some(sender.fingerprint().as_str()),
        "only the verified certificate fingerprint is exposed"
    );
    assert!(!offer.paired);

    wait_for_transfer_state(&sender.handle, &transfer_id, &["completed"], EVENT_TIMEOUT).await;
    assert!(wait_for_path(&receiver.receive_dir().join("note.txt"), EVENT_TIMEOUT).await);
    assert_eq!(
        std::fs::read(receiver.receive_dir().join("note.txt")).unwrap(),
        b"hello localsend"
    );

    // Second transfer of the same name must not overwrite.
    let transfer_id = sender
        .handle
        .send_files(
            SendTargetParams {
                require_paired: false,
                fingerprint: Some(receiver.fingerprint()),
                host: None,
                port: None,
            },
            vec![source.clone()],
        )
        .await
        .expect("send starts");
    let (_, outcome) = answer_next_offer(&receiver.handle, &mut receiver_events, true).await;
    assert_eq!(outcome, ResolveOutcome::Accepted { files: 1 });
    wait_for_transfer_state(&sender.handle, &transfer_id, &["completed"], EVENT_TIMEOUT).await;
    assert!(wait_for_path(&receiver.receive_dir().join("note (1).txt"), EVENT_TIMEOUT).await);
    assert_eq!(
        std::fs::read(receiver.receive_dir().join("note.txt")).unwrap(),
        b"hello localsend"
    );

    // A second decision for the same request is rejected, first decision wins.
    assert_eq!(
        receiver
            .handle
            .resolve_incoming(&offer.request_id, IncomingDecision::Decline),
        ResolveOutcome::AlreadyResolved
    );

    // Pairing records only a fingerprint the core proved over TLS.
    assert!(sender.handle.pair_device(&receiver.fingerprint()).unwrap());
    assert!(sender
        .handle
        .paired_devices()
        .iter()
        .any(|device| device["fingerprint"] == receiver.fingerprint()));
    assert!(sender.handle.pair_device("NOT-A-REAL-FINGERPRINT").is_err());
    assert!(sender
        .handle
        .forget_paired(&receiver.fingerprint())
        .unwrap());

    sender.handle.shutdown().await.unwrap();
    receiver.handle.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn declined_offers_fail_the_sender_and_expiry_declines() {
    let receiver = start_engine("receiver", Duration::from_millis(400)).await;
    let sender = start_engine("sender", Duration::from_secs(10)).await;
    let mut sender_events = sender.handle.subscribe();
    let _ = &mut sender_events;
    let mut receiver_events = receiver.handle.subscribe();

    discover_and_pair(&sender, &receiver).await;
    let source_dir = tempfile::tempdir().unwrap();
    let source = source_dir.path().join("declined.txt");
    std::fs::write(&source, b"nope").unwrap();

    let transfer_id = sender
        .handle
        .send_files(
            SendTargetParams {
                require_paired: false,
                fingerprint: Some(receiver.fingerprint()),
                host: None,
                port: None,
            },
            vec![source.clone()],
        )
        .await
        .expect("send starts");
    let (_, outcome) = answer_next_offer(&receiver.handle, &mut receiver_events, false).await;
    assert_eq!(outcome, ResolveOutcome::Declined);
    let record =
        wait_for_transfer_state(&sender.handle, &transfer_id, &["failed"], EVENT_TIMEOUT).await;
    assert!(record["reason"]
        .as_str()
        .unwrap_or_default()
        .contains("declined"));

    // Unanswered offer: the engine declines it after the timeout.
    let transfer_id = sender
        .handle
        .send_files(
            SendTargetParams {
                require_paired: false,
                fingerprint: Some(receiver.fingerprint()),
                host: None,
                port: None,
            },
            vec![source.clone()],
        )
        .await
        .expect("send starts");
    let offer = next_event(
        &mut receiver_events,
        "localsend.incoming.request",
        EVENT_TIMEOUT,
    )
    .await;
    let request_id = offer["requestId"].as_str().unwrap().to_string();
    let resolved = next_event(
        &mut receiver_events,
        "localsend.incoming.resolved",
        EVENT_TIMEOUT,
    )
    .await;
    assert_eq!(resolved["requestId"], request_id);
    assert_eq!(resolved["reason"], "expired");
    assert_eq!(
        receiver
            .handle
            .resolve_incoming(&request_id, IncomingDecision::Decline),
        ResolveOutcome::AlreadyResolved
    );
    wait_for_transfer_state(&sender.handle, &transfer_id, &["failed"], EVENT_TIMEOUT).await;

    // The sender event stream received terminal events, not just registry state.
    let mut saw_terminal = false;
    while let Ok(event) = sender_events.try_recv() {
        if matches!(
            event.name,
            "localsend.transfer.failed"
                | "localsend.transfer.cancelled"
                | "localsend.transfer.completed"
        ) {
            saw_terminal = true;
        }
    }
    assert!(saw_terminal, "terminal transfer event must be emitted");

    sender.handle.shutdown().await.unwrap();
    receiver.handle.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn offer_is_resolvable_as_soon_as_its_event_is_observed() {
    // Regression: `localsend.incoming.request` used to be published before the
    // offer was inserted into `pending`, so a consumer reacting on another
    // Tokio worker (under parallel test load) could call `resolve_incoming`
    // and receive `UnknownRequest`. No sleep or yield between observing the
    // event and resolving: the offer must already be registered.
    let receiver = start_engine("receiver", Duration::from_secs(10)).await;
    let sender = start_engine("sender", Duration::from_secs(10)).await;
    let mut receiver_events = receiver.handle.subscribe();

    discover_and_pair(&sender, &receiver).await;
    let source_dir = tempfile::tempdir().unwrap();
    let source = source_dir.path().join("immediately-resolvable.txt");
    std::fs::write(&source, b"data").unwrap();

    let transfer_id = sender
        .handle
        .send_files(
            SendTargetParams {
                require_paired: false,
                fingerprint: Some(receiver.fingerprint()),
                host: None,
                port: None,
            },
            vec![source],
        )
        .await
        .expect("send starts");

    let data = next_event(
        &mut receiver_events,
        "localsend.incoming.request",
        EVENT_TIMEOUT,
    )
    .await;
    let offer: IncomingOffer = serde_json::from_value(data).expect("offer shape");
    let pending_ids: Vec<String> = receiver
        .handle
        .pending_offers()
        .iter()
        .map(|pending| pending.request_id.clone())
        .collect();
    assert_eq!(
        pending_ids,
        vec![offer.request_id.clone()],
        "offer must be registered before its event is published"
    );
    let outcome = receiver
        .handle
        .resolve_incoming(&offer.request_id, IncomingDecision::Decline);
    assert_eq!(outcome, ResolveOutcome::Declined);
    wait_for_transfer_state(&sender.handle, &transfer_id, &["failed"], EVENT_TIMEOUT).await;

    sender.handle.shutdown().await.unwrap();
    receiver.handle.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_second_simultaneous_sender_is_answered_with_409() {
    let receiver = start_engine("receiver", Duration::from_secs(10)).await;
    let first = start_engine("first", Duration::from_secs(10)).await;
    let second = start_engine("second", Duration::from_secs(10)).await;
    let mut receiver_events = receiver.handle.subscribe();
    let mut second_events = second.handle.subscribe();

    discover_and_pair(&first, &receiver).await;
    discover_and_pair(&second, &receiver).await;

    let source_dir = tempfile::tempdir().unwrap();
    let source = source_dir.path().join("busy.txt");
    std::fs::write(&source, b"busy").unwrap();

    // First sender keeps the single session slot occupied (offer unanswered).
    let first_transfer = first
        .handle
        .send_files(
            SendTargetParams {
                require_paired: false,
                fingerprint: Some(receiver.fingerprint()),
                host: None,
                port: None,
            },
            vec![source.clone()],
        )
        .await
        .expect("first send starts");
    let offer = next_event(
        &mut receiver_events,
        "localsend.incoming.request",
        EVENT_TIMEOUT,
    )
    .await;
    let request_id = offer["requestId"].as_str().unwrap().to_string();

    // The second sender gets the core's 409 before the engine can approve it.
    let second_transfer = second
        .handle
        .send_files(
            SendTargetParams {
                require_paired: false,
                fingerprint: Some(receiver.fingerprint()),
                host: None,
                port: None,
            },
            vec![source.clone()],
        )
        .await
        .expect("second send starts");
    let record =
        wait_for_transfer_state(&second.handle, &second_transfer, &["failed"], EVENT_TIMEOUT).await;
    assert!(
        record["reason"]
            .as_str()
            .unwrap_or_default()
            .contains("blocked by another session"),
        "unexpected reason: {record}"
    );

    // Only one offer was ever shown; there is no hidden queue.
    assert_eq!(receiver.handle.pending_offers().len(), 1);
    assert_eq!(
        receiver
            .handle
            .resolve_incoming(&request_id, IncomingDecision::Decline),
        ResolveOutcome::Declined
    );
    wait_for_transfer_state(&first.handle, &first_transfer, &["failed"], EVENT_TIMEOUT).await;

    // No second offer arrived on the receiver: drain what is there.
    while let Ok(event) = second_events.try_recv() {
        assert_ne!(event.name, "localsend.incoming.request");
    }

    first.handle.shutdown().await.unwrap();
    second.handle.shutdown().await.unwrap();
    receiver.handle.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn unsafe_names_are_declined_and_nested_paths_are_preserved() {
    let receiver = start_engine("receiver", Duration::from_secs(10)).await;
    let mut receiver_events = receiver.handle.subscribe();

    let identity_dir = tempfile::tempdir().unwrap();
    let identity = LocalSendIdentity::load_or_generate(identity_dir.path()).unwrap();
    let client = LsHttpClientV2::try_new(
        identity.key_pem(),
        identity.cert_pem(),
        Some(receiver.fingerprint()),
        Some(Duration::from_secs(10)),
    )
    .unwrap();

    let sender_info = RegisterDtoV2 {
        alias: "Raw test peer".to_string(),
        version: "2.2".to_string(),
        device_model: None,
        device_type: None,
        fingerprint: identity.fingerprint().to_string(),
        port: 0,
        protocol: ProtocolType::Https,
        download: false,
    };

    // Absolute/traversal name: the engine declines the whole request.
    let file = FileDto {
        id: "evil".to_string(),
        file_name: "../../evil.txt".to_string(),
        size: 5,
        file_type: "text/plain".to_string(),
        sha256: None,
        preview: None,
        metadata: None,
    };
    let result = client
        .prepare_upload(
            ProtocolType::Https,
            "127.0.0.1",
            receiver.port(),
            None,
            PrepareUploadRequestDtoV2 {
                info: sender_info.clone(),
                files: HashMap::from([("evil".to_string(), file)]),
            },
            None,
            tokio_util::sync::CancellationToken::new(),
        )
        .await;
    assert!(
        matches!(
            result,
            Err(localsend::http::client::ClientError::StatusCode(ref error)) if error.status == 403
        ),
        "traversal must be declined: {:?}",
        result.err()
    );
    assert!(receiver.handle.pending_offers().is_empty());
    assert!(!receiver
        .receive_dir()
        .parent()
        .unwrap()
        .join("evil.txt")
        .exists());
    let resolved = next_event(
        &mut receiver_events,
        "localsend.incoming.resolved",
        EVENT_TIMEOUT,
    )
    .await;
    assert!(resolved["reason"]
        .as_str()
        .unwrap_or_default()
        .contains("unsafe file name"));

    // A nested relative name is preserved under the receive root.
    let file = FileDto {
        id: "nested".to_string(),
        file_name: "sub/dir/ok.txt".to_string(),
        size: 5,
        file_type: "text/plain".to_string(),
        sha256: None,
        preview: None,
        metadata: None,
    };
    // prepare-upload waits for the approval, so it must run concurrently
    // with the decision.
    let client = std::sync::Arc::new(client);
    let prepare_client = client.clone();
    let receiver_port = receiver.port();
    let prepare = tokio::spawn(async move {
        prepare_client
            .prepare_upload(
                ProtocolType::Https,
                "127.0.0.1",
                receiver_port,
                None,
                PrepareUploadRequestDtoV2 {
                    info: sender_info,
                    files: HashMap::from([("nested".to_string(), file)]),
                },
                None,
                tokio_util::sync::CancellationToken::new(),
            )
            .await
    });
    let (_, outcome) = answer_next_offer(&receiver.handle, &mut receiver_events, true).await;
    assert_eq!(outcome, ResolveOutcome::Accepted { files: 1 });
    let prepared = prepare
        .await
        .expect("prepare task")
        .expect("prepare accepted");
    let response = prepared.response.expect("tokens");

    let token = &response.files["nested"];
    let stream = futures_util::stream::iter(vec![Ok::<bytes::Bytes, anyhow::Error>(
        bytes::Bytes::from_static(b"hello"),
    )]);
    client
        .upload(
            ProtocolType::Https,
            "127.0.0.1",
            receiver.port(),
            None,
            &response.session_id,
            "nested",
            token,
            localsend::reqwest::Body::wrap_stream(stream),
            tokio_util::sync::CancellationToken::new(),
        )
        .await
        .expect("upload ok");

    let destination = receiver.receive_dir().join("sub/dir/ok.txt");
    assert!(wait_for_path(&destination, EVENT_TIMEOUT).await);
    assert_eq!(std::fs::read(&destination).unwrap(), b"hello");

    receiver.handle.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn plain_http_is_rejected_by_the_tls_listener() {
    let receiver = start_engine("receiver", Duration::from_secs(5)).await;
    let client = LsHttpClientV2::try_new_without_cert().unwrap();
    let info = RegisterDtoV2 {
        alias: "Plain HTTP".to_string(),
        version: "2.2".to_string(),
        device_model: None,
        device_type: None,
        fingerprint: "CLAIMED".to_string(),
        port: 0,
        protocol: ProtocolType::Http,
        download: false,
    };
    let result = client
        .prepare_upload(
            ProtocolType::Http,
            "127.0.0.1",
            receiver.port(),
            None,
            PrepareUploadRequestDtoV2 {
                info,
                files: HashMap::new(),
            },
            None,
            tokio_util::sync::CancellationToken::new(),
        )
        .await;
    assert!(result.is_err(), "plain HTTP must not be served");
    assert!(receiver.handle.pending_offers().is_empty());
    receiver.handle.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn partial_acceptance_transfers_only_accepted_files() {
    let receiver = start_engine("receiver", Duration::from_secs(10)).await;
    let sender = start_engine("sender", Duration::from_secs(10)).await;
    let mut receiver_events = receiver.handle.subscribe();

    discover_and_pair(&sender, &receiver).await;
    let source_dir = tempfile::tempdir().unwrap();
    let first = source_dir.path().join("a.txt");
    let second = source_dir.path().join("b.txt");
    std::fs::write(&first, b"aaaaa").unwrap();
    std::fs::write(&second, b"bbbbbbb").unwrap();

    let transfer_id = sender
        .handle
        .send_files(
            SendTargetParams {
                require_paired: false,
                fingerprint: Some(receiver.fingerprint()),
                host: None,
                port: None,
            },
            vec![first, second],
        )
        .await
        .expect("send starts");

    let data = next_event(
        &mut receiver_events,
        "localsend.incoming.request",
        EVENT_TIMEOUT,
    )
    .await;
    let offer: IncomingOffer = serde_json::from_value(data).expect("offer shape");
    assert_eq!(offer.files.len(), 2);
    let accepted_id = offer
        .files
        .iter()
        .find(|file| file.name == "a.txt")
        .expect("a.txt offered")
        .file_id
        .clone();
    let outcome = receiver.handle.resolve_incoming(
        &offer.request_id,
        IncomingDecision::Accept {
            file_ids: Some(vec![accepted_id]),
        },
    );
    assert_eq!(outcome, ResolveOutcome::Accepted { files: 1 });

    wait_for_transfer_state(&sender.handle, &transfer_id, &["completed"], EVENT_TIMEOUT).await;
    assert!(wait_for_path(&receiver.receive_dir().join("a.txt"), EVENT_TIMEOUT).await);
    assert!(!receiver.receive_dir().join("b.txt").exists());

    let record = sender
        .handle
        .transfers()
        .into_iter()
        .find(|record| record.transfer_id == transfer_id)
        .expect("transfer record");
    let states: Vec<&str> = record
        .files
        .iter()
        .map(|file| file.state.as_str())
        .collect();
    assert!(states.contains(&"completed"), "{states:?}");
    assert!(states.contains(&"declined"), "{states:?}");
    assert_eq!(record.total_bytes, 5, "only accepted bytes count");

    sender.handle.shutdown().await.unwrap();
    receiver.handle.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn large_file_streams_in_chunks() {
    let receiver = start_engine("receiver", Duration::from_secs(10)).await;
    let sender = start_engine("sender", Duration::from_secs(10)).await;
    let mut receiver_events = receiver.handle.subscribe();

    discover_and_pair(&sender, &receiver).await;
    let source_dir = tempfile::tempdir().unwrap();
    let source = source_dir.path().join("large.bin");
    // 5 MiB: several 512 KiB stream chunks, well above the channel capacity.
    let data: Vec<u8> = (0..5 * 1024 * 1024)
        .map(|index| (index % 251) as u8)
        .collect();
    std::fs::write(&source, &data).unwrap();

    let transfer_id = sender
        .handle
        .send_files(
            SendTargetParams {
                require_paired: false,
                fingerprint: Some(receiver.fingerprint()),
                host: None,
                port: None,
            },
            vec![source],
        )
        .await
        .expect("send starts");
    let (_, outcome) = answer_next_offer(&receiver.handle, &mut receiver_events, true).await;
    assert_eq!(outcome, ResolveOutcome::Accepted { files: 1 });

    wait_for_transfer_state(&sender.handle, &transfer_id, &["completed"], EVENT_TIMEOUT).await;
    let destination = receiver.receive_dir().join("large.bin");
    assert!(wait_for_path(&destination, EVENT_TIMEOUT).await);
    assert_eq!(std::fs::read(&destination).unwrap(), data);

    // Partial files are never left behind after a successful publish.
    let leftovers: Vec<PathBuf> = std::fs::read_dir(receiver.receive_dir())
        .unwrap()
        .filter_map(|entry| entry.ok().map(|entry| entry.path()))
        .filter(|path| {
            path.file_name()
                .and_then(|name| name.to_str())
                .is_some_and(|name| name.starts_with(".hyprlink-partial-"))
        })
        .collect();
    assert!(leftovers.is_empty(), "leftover partials: {leftovers:?}");

    sender.handle.shutdown().await.unwrap();
    receiver.handle.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn service_mode_declines_when_no_approval_client_is_connected() {
    let receiver = start_engine_with(
        "receiver",
        Duration::from_secs(10),
        ApprovalMode::Service,
        false,
    )
    .await;
    let sender = start_engine("sender", Duration::from_secs(10)).await;
    let mut receiver_events = receiver.handle.subscribe();

    discover_and_pair(&sender, &receiver).await;
    let source_dir = tempfile::tempdir().unwrap();
    let source = source_dir.path().join("nobody-home.txt");
    std::fs::write(&source, b"data").unwrap();

    let transfer_id = sender
        .handle
        .send_files(
            SendTargetParams {
                require_paired: false,
                fingerprint: Some(receiver.fingerprint()),
                host: None,
                port: None,
            },
            vec![source],
        )
        .await
        .expect("send starts");

    let resolved = next_event(
        &mut receiver_events,
        "localsend.incoming.resolved",
        EVENT_TIMEOUT,
    )
    .await;
    assert_eq!(resolved["reason"], "approval controller unavailable");
    assert!(receiver.handle.pending_offers().is_empty());
    wait_for_transfer_state(&sender.handle, &transfer_id, &["failed"], EVENT_TIMEOUT).await;

    sender.handle.shutdown().await.unwrap();
    receiver.handle.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn local_cancellation_aborts_the_transfer_and_clears_the_offer() {
    let receiver = start_engine("receiver", Duration::from_secs(10)).await;
    let sender = start_engine("sender", Duration::from_secs(10)).await;
    let mut receiver_events = receiver.handle.subscribe();

    discover_and_pair(&sender, &receiver).await;
    let source_dir = tempfile::tempdir().unwrap();
    let source = source_dir.path().join("cancel-me.bin");
    std::fs::write(&source, vec![9u8; 1024]).unwrap();

    let transfer_id = sender
        .handle
        .send_files(
            SendTargetParams {
                require_paired: false,
                fingerprint: Some(receiver.fingerprint()),
                host: None,
                port: None,
            },
            vec![source],
        )
        .await
        .expect("send starts");
    let offer = next_event(
        &mut receiver_events,
        "localsend.incoming.request",
        EVENT_TIMEOUT,
    )
    .await;
    assert_eq!(receiver.handle.pending_offers().len(), 1);

    assert!(sender.handle.cancel_transfer(&transfer_id).await);
    let record =
        wait_for_transfer_state(&sender.handle, &transfer_id, &["cancelled"], EVENT_TIMEOUT).await;
    assert_eq!(record["reason"], "cancelled locally");

    // The sender closing the request frees the receiver's slot.
    let resolved = next_event(
        &mut receiver_events,
        "localsend.incoming.resolved",
        EVENT_TIMEOUT,
    )
    .await;
    assert_eq!(resolved["requestId"], offer["requestId"]);
    assert_eq!(resolved["decision"], "aborted");
    assert!(receiver.handle.pending_offers().is_empty());

    sender.handle.shutdown().await.unwrap();
    receiver.handle.shutdown().await.unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn an_occupied_port_is_reported_instead_of_silently_running() {
    let occupied = std::net::TcpListener::bind(("0.0.0.0", 0)).expect("occupy a port");
    let port = occupied.local_addr().unwrap().port();
    let dir = tempfile::tempdir().unwrap();
    let settings = LocalSendSettings {
        alias: "HyprLink · conflict".to_string(),
        port,
        multicast_port: 0,
        state_dir: dir.path().join("state"),
        receive_dir: dir.path().join("receive"),
        offer_timeout: Duration::from_secs(1),
        device_expiry: Duration::from_secs(60),
        max_file_bytes: 1024,
        max_request_bytes: 1024,
        max_files_per_request: 1,
        min_free_bytes: 0,
        auto_accept_paired: false,
    };
    let config = EngineConfig::from_values_with(dir.path(), None, Some("warn".into()), settings)
        .expect("config");
    let error = match Engine::new(config, ApprovalMode::Harness).start().await {
        Ok(_) => panic!("a bound port must make startup fail"),
        Err(error) => error,
    };
    let message = format!("{error:#}");
    assert!(
        message.contains("LocalSend listener"),
        "unexpected error: {message}"
    );
    drop(occupied);
}

#[tokio::test(flavor = "multi_thread")]
async fn shutdown_releases_the_listener_port() {
    let engine = start_engine("shutdown", Duration::from_secs(5)).await;
    let port = engine.port();
    engine.handle.shutdown().await.unwrap();
    let rebound = std::net::TcpListener::bind(("0.0.0.0", port));
    assert!(rebound.is_ok(), "port {port} must be free after shutdown");
}

#[test]
fn harness_refuses_a_non_interactive_stdin() {
    use std::process::{Command, Stdio};

    let mut child = Command::new(env!("CARGO_BIN_EXE_engine-harness"))
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn harness");
    drop(child.stdin.take());
    let output = child.wait_with_output().expect("harness output");
    assert_eq!(output.status.code(), Some(2));
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("interactive terminal"), "{stderr}");
}

/// The decision responder type is part of the core's contract; this compile
/// check keeps the import honest if the pinned API changes.
#[allow(dead_code)]
fn _decision_type(_: PrepareUploadDecisionV2) {}
