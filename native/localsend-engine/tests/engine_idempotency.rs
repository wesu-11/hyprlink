//! IPC idempotency regression tests: repeated `localsend.send` requests with
//! the same request id and payload must return the original transfer, a
//! reused id with a different payload must be rejected, and a retry on a new
//! connection must still see the original response.

use std::collections::VecDeque;
use std::path::PathBuf;
use std::time::Duration;

use hyprlink_ls_engine::config::{EngineConfig, LocalSendSettings};
use hyprlink_ls_engine::engine::{Engine, EngineHandle};
use hyprlink_ls_engine::events::EngineEvent;
use hyprlink_ls_engine::ipc::{
    Envelope, LineFramer, Request, Response, MAX_FRAME_BYTES, PROTOCOL_VERSION,
};
use hyprlink_ls_engine::mode::ApprovalMode;
use hyprlink_ls_engine::receive::{IncomingDecision, ResolveOutcome};
use hyprlink_ls_engine::transfer::{TransferDirection, TransferState};
use serde_json::{json, Value};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;
use tokio::sync::broadcast;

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

    fn socket_path(&self) -> PathBuf {
        self._dir.path().join("hyprlink").join("localsend.sock")
    }
}

async fn start_engine(name: &str, mode: ApprovalMode) -> TestEngine {
    let dir = tempfile::tempdir().unwrap();
    let settings = LocalSendSettings {
        alias: format!("HyprLink · {name}"),
        port: 0,
        multicast_port: 0,
        state_dir: dir.path().join("state"),
        receive_dir: dir.path().join("receive"),
        offer_timeout: Duration::from_secs(10),
        device_expiry: Duration::from_secs(60),
        max_file_bytes: 10 * 1024 * 1024,
        max_request_bytes: 20 * 1024 * 1024,
        max_files_per_request: 100,
        min_free_bytes: 0,
        auto_accept_paired: false,
    };
    let config = EngineConfig::from_values_with(dir.path(), None, Some("warn".into()), settings)
        .expect("config");
    let handle = Engine::new(config, mode)
        .start()
        .await
        .expect("engine start");
    TestEngine { handle, _dir: dir }
}

struct IpcClient {
    stream: UnixStream,
    framer: LineFramer,
    queue: VecDeque<String>,
}

impl IpcClient {
    async fn connect(path: &PathBuf) -> Self {
        let stream = loop {
            match UnixStream::connect(path).await {
                Ok(stream) => break stream,
                Err(_) => tokio::time::sleep(Duration::from_millis(10)).await,
            }
        };
        let mut client = Self {
            stream,
            framer: LineFramer::new(MAX_FRAME_BYTES),
            queue: VecDeque::new(),
        };
        // hello and the initial snapshot precede any response.
        assert_eq!(client.next_event().await, "engine.hello");
        assert_eq!(client.next_event().await, "localsend.snapshot");
        client
    }

    async fn next_frame(&mut self) -> Envelope {
        if let Some(frame) = self.queue.pop_front() {
            return Envelope::parse(&frame).expect("valid frame");
        }
        let mut chunk = [0u8; 4096];
        loop {
            let read = self.stream.read(&mut chunk).await.expect("read");
            assert!(read > 0, "engine closed the connection");
            let frames = self.framer.push(&chunk[..read]).expect("frames");
            self.queue.extend(frames);
            if let Some(frame) = self.queue.pop_front() {
                return Envelope::parse(&frame).expect("valid frame");
            }
        }
    }

    async fn next_event(&mut self) -> String {
        match self.next_frame().await {
            Envelope::Event(event) => event.event,
            Envelope::Response(_) => panic!("unexpected response while waiting for an event"),
            Envelope::Request(_) => unreachable!(),
        }
    }

    async fn request(&mut self, id: &str, method: &str, params: Value) -> Response {
        let request = Envelope::Request(Request {
            v: PROTOCOL_VERSION,
            id: id.to_string(),
            method: method.to_string(),
            params,
        });
        self.stream
            .write_all(request.encode().unwrap().as_bytes())
            .await
            .unwrap();
        loop {
            match self.next_frame().await {
                Envelope::Response(response) if response.id == id => return response,
                Envelope::Response(other) => panic!("unexpected response id {}", other.id),
                Envelope::Event(_) => {}
                Envelope::Request(_) => unreachable!(),
            }
        }
    }
}

async fn next_matching(events: &mut broadcast::Receiver<EngineEvent>, name: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            match events.recv().await {
                Ok(event) if event.name == name => return event.data,
                Ok(_) => {}
                Err(broadcast::error::RecvError::Lagged(_)) => {}
                Err(error) => panic!("event stream: {error}"),
            }
        }
    })
    .await
    .unwrap_or_else(|_| panic!("timed out waiting for {name}"))
}

async fn wait_for_completed(handle: &EngineHandle, transfer_id: &str) {
    let deadline = tokio::time::Instant::now() + Duration::from_secs(20);
    while tokio::time::Instant::now() < deadline {
        if let Some(record) = handle
            .transfers()
            .into_iter()
            .find(|record| record.transfer_id == transfer_id)
        {
            if record.state == TransferState::Completed {
                return;
            }
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("transfer {transfer_id} did not complete");
}

#[tokio::test(flavor = "multi_thread")]
async fn repeated_send_request_returns_the_original_transfer() {
    let receiver = start_engine("receiver", ApprovalMode::Harness).await;
    let sender = start_engine("sender", ApprovalMode::Service).await;
    let mut receiver_events = receiver.handle.subscribe();

    sender
        .handle
        .discover_manual("127.0.0.1", receiver.port())
        .await
        .expect("manual discovery");
    sender
        .handle
        .pair_device(&receiver.fingerprint())
        .expect("pair the receiver");

    let source_dir = tempfile::tempdir().unwrap();
    let source = source_dir.path().join("idempotent.txt");
    std::fs::write(&source, b"once").unwrap();
    let params = json!({
        "target": { "fingerprint": receiver.fingerprint() },
        "paths": [source.display().to_string()],
    });

    let mut client = IpcClient::connect(&sender.socket_path()).await;
    let first = client
        .request("send-1", "localsend.send", params.clone())
        .await;
    assert!(first.ok, "{first:?}");
    let transfer_id = first.result.unwrap()["transferId"]
        .as_str()
        .unwrap()
        .to_string();

    // Approve the incoming offer so the transfer can finish.
    let offer = next_matching(&mut receiver_events, "localsend.incoming.request").await;
    let request_id = offer["requestId"].as_str().unwrap();
    assert_eq!(
        receiver
            .handle
            .resolve_incoming(request_id, IncomingDecision::Accept { file_ids: None }),
        ResolveOutcome::Accepted { files: 1 }
    );
    wait_for_completed(&sender.handle, &transfer_id).await;

    // Same id and payload on the same connection: the original transfer.
    let repeated = client
        .request("send-1", "localsend.send", params.clone())
        .await;
    assert!(repeated.ok, "{repeated:?}");
    assert_eq!(
        repeated.result.unwrap()["transferId"].as_str().unwrap(),
        transfer_id
    );

    // Same id, different payload: rejected, no second transfer.
    let conflicting = json!({
        "target": { "fingerprint": receiver.fingerprint() },
        "paths": [source.display().to_string(), source.display().to_string()],
    });
    let conflict = client
        .request("send-1", "localsend.send", conflicting)
        .await;
    assert!(!conflict.ok);
    assert_eq!(conflict.error.unwrap().code, "IDEMPOTENCY_KEY_REUSED");

    // Retry after connection interruption: a fresh connection still sees the
    // original response for the same id and payload.
    drop(client);
    let mut retry = IpcClient::connect(&sender.socket_path()).await;
    let after_reconnect = retry.request("send-1", "localsend.send", params).await;
    assert!(after_reconnect.ok, "{after_reconnect:?}");
    assert_eq!(
        after_reconnect.result.unwrap()["transferId"]
            .as_str()
            .unwrap(),
        transfer_id
    );

    // Exactly one outgoing transfer was created.
    let outgoing = sender
        .handle
        .transfers()
        .into_iter()
        .filter(|record| record.direction == TransferDirection::Outgoing)
        .count();
    assert_eq!(outgoing, 1, "a duplicate request must not start a transfer");

    // Retry after an interruption *while the first request was in flight*:
    // the connection is dropped before its response is read, but the detached
    // operation finishes and the retry returns its transfer.
    let retry_source = source_dir.path().join("retry.txt");
    std::fs::write(&retry_source, b"retry").unwrap();
    let retry_params = json!({
        "target": { "fingerprint": receiver.fingerprint() },
        "paths": [retry_source.display().to_string()],
    });
    let mut interrupted = IpcClient::connect(&sender.socket_path()).await;
    let request = Envelope::Request(Request {
        v: PROTOCOL_VERSION,
        id: "send-2".to_string(),
        method: "localsend.send".to_string(),
        params: retry_params.clone(),
    });
    interrupted
        .stream
        .write_all(request.encode().unwrap().as_bytes())
        .await
        .unwrap();
    tokio::time::sleep(Duration::from_millis(200)).await;
    drop(interrupted);

    let in_flight = sender
        .handle
        .transfers()
        .into_iter()
        .find(|record| record.files.iter().any(|file| file.name == "retry.txt"))
        .expect("the interrupted request still started its transfer");
    let mut retried = IpcClient::connect(&sender.socket_path()).await;
    let retry_response = retried
        .request("send-2", "localsend.send", retry_params)
        .await;
    assert!(retry_response.ok, "{retry_response:?}");
    assert_eq!(
        retry_response.result.unwrap()["transferId"]
            .as_str()
            .unwrap(),
        in_flight.transfer_id,
        "a retry after interruption must return the original transfer"
    );
    let offer = next_matching(&mut receiver_events, "localsend.incoming.request").await;
    assert_eq!(
        receiver.handle.resolve_incoming(
            offer["requestId"].as_str().unwrap(),
            IncomingDecision::Accept { file_ids: None }
        ),
        ResolveOutcome::Accepted { files: 1 }
    );
    wait_for_completed(&sender.handle, &in_flight.transfer_id).await;

    sender.handle.shutdown().await.unwrap();
    receiver.handle.shutdown().await.unwrap();
}
