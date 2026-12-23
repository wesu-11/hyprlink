use std::collections::VecDeque;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::time::Duration;

use hyprlink_ls_engine::config::{EngineConfig, LocalSendSettings};
use hyprlink_ls_engine::engine::Engine;
use hyprlink_ls_engine::ipc::{Envelope, LineFramer, Request, MAX_FRAME_BYTES, PROTOCOL_VERSION};
use hyprlink_ls_engine::mode::ApprovalMode;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::UnixStream;

fn test_config(socket_path: PathBuf, base: &Path) -> EngineConfig {
    EngineConfig::from_values_with(
        base,
        Some(socket_path.display().to_string()),
        Some("warn".to_string()),
        LocalSendSettings {
            alias: "HyprLink · test".to_string(),
            port: 0,
            multicast_port: 0,
            state_dir: base.join("localsend-state"),
            receive_dir: base.join("receive"),
            offer_timeout: Duration::from_secs(5),
            device_expiry: Duration::from_secs(60),
            max_file_bytes: 1024 * 1024,
            max_request_bytes: 4 * 1024 * 1024,
            max_files_per_request: 10,
            min_free_bytes: 0,
            auto_accept_paired: false,
        },
    )
    .expect("config")
}

struct FrameReader {
    framer: LineFramer,
    queue: VecDeque<String>,
}

impl FrameReader {
    fn new() -> Self {
        Self {
            framer: LineFramer::new(MAX_FRAME_BYTES),
            queue: VecDeque::new(),
        }
    }

    async fn next(&mut self, stream: &mut UnixStream) -> String {
        if let Some(frame) = self.queue.pop_front() {
            return frame;
        }
        let mut chunk = [0u8; 4096];
        loop {
            let read = stream.read(&mut chunk).await.expect("read from engine");
            assert!(read > 0, "engine closed the connection");
            let frames = self.framer.push(&chunk[..read]).expect("valid frames");
            self.queue.extend(frames);
            if let Some(frame) = self.queue.pop_front() {
                return frame;
            }
        }
    }
}

async fn wait_for_socket(path: &Path) -> UnixStream {
    for _ in 0..200 {
        if let Ok(stream) = UnixStream::connect(path).await {
            return stream;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    panic!("engine socket did not appear at {}", path.display());
}

async fn send(stream: &mut UnixStream, frame: &str) {
    stream.write_all(frame.as_bytes()).await.expect("write");
}

/// Reads frames until the response with `id` arrives, skipping engine events.
async fn next_response(
    reader: &mut FrameReader,
    stream: &mut UnixStream,
    id: &str,
) -> hyprlink_ls_engine::ipc::Response {
    loop {
        match Envelope::parse(&reader.next(stream).await).expect("frame") {
            Envelope::Response(response) if response.id == id => return response,
            Envelope::Event(_) => continue,
            other => panic!("expected response {id}, got {other:?}"),
        }
    }
}

#[tokio::test]
async fn ipc_handshake_status_errors_and_shutdown() {
    let directory = tempfile::tempdir().expect("temp dir");
    let socket_path = directory.path().join("hyprlink").join("localsend.sock");
    let config = test_config(socket_path.clone(), directory.path());
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let engine = tokio::spawn(async move {
        Engine::new(config, ApprovalMode::Service)
            .run(async move {
                let _ = shutdown_rx.await;
            })
            .await
            .expect("engine run");
    });

    let mut stream = wait_for_socket(&socket_path).await;
    let mut reader = FrameReader::new();

    // Socket and directory permissions are the baseline access control.
    let socket_mode = std::fs::metadata(&socket_path)
        .expect("socket metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(socket_mode, 0o600);
    let dir_mode = std::fs::metadata(socket_path.parent().expect("parent"))
        .expect("dir metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(dir_mode, 0o700);

    // The engine greets every connection with a versioned hello event.
    let hello = Envelope::parse(&reader.next(&mut stream).await).expect("hello frame");
    match hello {
        Envelope::Event(event) => {
            assert_eq!(event.event, "engine.hello");
            assert_eq!(event.data["protocolVersion"], PROTOCOL_VERSION);
            assert!(event.data["engineVersion"]
                .as_str()
                .is_some_and(|version| !version.is_empty()));
        }
        other => panic!("expected hello event, got {other:?}"),
    }

    // Before live events, a snapshot lets a reconnecting client recover.
    match Envelope::parse(&reader.next(&mut stream).await).expect("snapshot frame") {
        Envelope::Event(event) => {
            assert_eq!(event.event, "localsend.snapshot");
            assert!(event.data["devices"].is_array());
            assert!(event.data["incoming"].is_array());
            assert!(event.data["transfers"].is_array());
            assert_eq!(event.data["status"]["listener"]["state"], "listening");
        }
        other => panic!("expected snapshot event, got {other:?}"),
    }

    // engine.status reports real, validated values including the linked core protocol.
    let status_request = Envelope::Request(Request {
        v: PROTOCOL_VERSION,
        id: "t-status".to_string(),
        method: "engine.status".to_string(),
        params: serde_json::json!({}),
    });
    send(&mut stream, &status_request.encode().expect("encode")).await;
    match Envelope::parse(&reader.next(&mut stream).await).expect("status frame") {
        Envelope::Response(response) => {
            assert!(response.ok);
            let result = response.result.expect("result");
            assert_eq!(result["running"], true);
            assert_eq!(result["protocolVersion"], PROTOCOL_VERSION);
            assert_eq!(result["localsend"]["protocolVersion"], "2.2");
            assert_eq!(result["socketPath"], socket_path.display().to_string());
        }
        other => panic!("expected status response, got {other:?}"),
    }

    // Unknown methods are rejected explicitly.
    let unknown = Envelope::Request(Request {
        v: PROTOCOL_VERSION,
        id: "t-unknown".to_string(),
        method: "engine.noSuchMethod".to_string(),
        params: serde_json::json!({}),
    });
    send(&mut stream, &unknown.encode().expect("encode")).await;
    match Envelope::parse(&reader.next(&mut stream).await).expect("error frame") {
        Envelope::Response(response) => {
            assert!(!response.ok);
            assert_eq!(response.error.expect("error").code, "METHOD_NOT_FOUND");
        }
        other => panic!("expected error response, got {other:?}"),
    }

    // Runtime LocalSend settings are updated over IPC and reflected in status.
    let new_receive = directory.path().join("new-receive");
    let update = Envelope::Request(Request {
        v: PROTOCOL_VERSION,
        id: "t-settings".to_string(),
        method: "localsend.updateSettings".to_string(),
        params: serde_json::json!({
            "receiveDir": new_receive.display().to_string(),
            "autoAcceptPaired": true,
            "offerTimeoutSecs": 30
        }),
    });
    send(&mut stream, &update.encode().expect("encode")).await;
    {
        let response = next_response(&mut reader, &mut stream, "t-settings").await;
        assert!(response.ok, "{response:?}");
        let result = response.result.expect("result");
        assert_eq!(result["receiveDir"], new_receive.display().to_string());
        assert_eq!(result["autoAcceptPaired"], true);
        assert_eq!(result["offerTimeoutSecs"], 30);
    }
    let status_request = Envelope::Request(Request {
        v: PROTOCOL_VERSION,
        id: "t-status-2".to_string(),
        method: "localsend.getStatus".to_string(),
        params: serde_json::json!({}),
    });
    send(&mut stream, &status_request.encode().expect("encode")).await;
    {
        let response = next_response(&mut reader, &mut stream, "t-status-2").await;
        let result = response.result.expect("result");
        assert_eq!(result["receiveDir"], new_receive.display().to_string());
        assert_eq!(result["offerTimeoutSecs"], 30);
    }

    // The filesystem root is never an approved share root.
    let bad_roots = Envelope::Request(Request {
        v: PROTOCOL_VERSION,
        id: "t-roots-bad".to_string(),
        method: "localsend.setShareRoots".to_string(),
        params: serde_json::json!({ "roots": ["/"] }),
    });
    send(&mut stream, &bad_roots.encode().expect("encode")).await;
    match Envelope::parse(&reader.next(&mut stream).await).expect("roots frame") {
        Envelope::Response(response) => {
            assert!(!response.ok);
            assert_eq!(response.error.expect("error").code, "LOCALSEND_ERROR");
        }
        other => panic!("expected roots error, got {other:?}"),
    }

    // A valid quick-share root is canonicalized and accepted.
    let share_dir = directory.path().join("share");
    std::fs::create_dir_all(&share_dir).expect("share dir");
    let roots = Envelope::Request(Request {
        v: PROTOCOL_VERSION,
        id: "t-roots".to_string(),
        method: "localsend.setShareRoots".to_string(),
        params: serde_json::json!({ "roots": [share_dir.display().to_string()] }),
    });
    send(&mut stream, &roots.encode().expect("encode")).await;
    {
        let response = next_response(&mut reader, &mut stream, "t-roots").await;
        assert!(response.ok, "{response:?}");
        assert_eq!(response.result.expect("result")["count"], 1);
    }

    // Quick-share sends refuse a manual address: it is not a paired identity.
    let artifact = Envelope::Request(Request {
        v: PROTOCOL_VERSION,
        id: "t-artifact".to_string(),
        method: "localsend.sendArtifact".to_string(),
        params: serde_json::json!({
            "artifactId": "qs_0123456789abcdef0123456789abcdef",
            "path": share_dir.join("note.txt").display().to_string(),
            "target": { "host": "127.0.0.1", "port": 9, "requirePaired": true }
        }),
    });
    send(&mut stream, &artifact.encode().expect("encode")).await;
    {
        let response = next_response(&mut reader, &mut stream, "t-artifact").await;
        assert!(!response.ok);
        let error = response.error.expect("error");
        assert_eq!(error.code, "LOCALSEND_ERROR");
        assert!(error.message.contains("paired"), "{}", error.message);
    }

    // Unsupported protocol versions are answered, not guessed at.
    send(
        &mut stream,
        "{\"v\":2,\"id\":\"t-v2\",\"method\":\"engine.status\",\"params\":{}}\n",
    )
    .await;
    match Envelope::parse(&reader.next(&mut stream).await).expect("version error frame") {
        Envelope::Response(response) => {
            assert!(!response.ok);
            assert_eq!(response.error.expect("error").code, "VERSION_MISMATCH");
        }
        other => panic!("expected version error response, got {other:?}"),
    }

    // Malformed requests get a structured BAD_REQUEST, with the request id
    // recovered from the frame when possible.
    send(&mut stream, "{\"v\":1,\"id\":\"t-bad\",\"method\":123}\n").await;
    match Envelope::parse(&reader.next(&mut stream).await).expect("bad request frame") {
        Envelope::Response(response) => {
            assert!(!response.ok);
            assert_eq!(response.id, "t-bad");
            assert_eq!(response.error.expect("error").code, "BAD_REQUEST");
        }
        other => panic!("expected bad request response, got {other:?}"),
    }

    // Invalid JSON has no recoverable id but is still answered.
    send(&mut stream, "not json\n").await;
    match Envelope::parse(&reader.next(&mut stream).await).expect("invalid json frame") {
        Envelope::Response(response) => {
            assert!(!response.ok);
            assert_eq!(response.id, "unknown");
            assert_eq!(response.error.expect("error").code, "BAD_REQUEST");
        }
        other => panic!("expected bad request response, got {other:?}"),
    }

    shutdown_tx.send(()).expect("request shutdown");
    engine.await.expect("engine task");
    assert!(!socket_path.exists(), "socket must be removed on shutdown");
}

#[tokio::test]
async fn does_not_tighten_an_existing_socket_directory() {
    let directory = tempfile::tempdir().expect("temp dir");
    std::fs::set_permissions(directory.path(), std::fs::Permissions::from_mode(0o755))
        .expect("set mode");
    let socket_path = directory.path().join("engine.sock");
    let config = test_config(socket_path.clone(), directory.path());
    let (shutdown_tx, shutdown_rx) = tokio::sync::oneshot::channel::<()>();
    let engine = tokio::spawn(async move {
        Engine::new(config, ApprovalMode::Service)
            .run(async move {
                let _ = shutdown_rx.await;
            })
            .await
            .expect("engine run");
    });
    let _stream = wait_for_socket(&socket_path).await;
    let mode = std::fs::metadata(directory.path())
        .expect("dir metadata")
        .permissions()
        .mode()
        & 0o777;
    assert_eq!(mode, 0o755, "an existing directory must not be chmodded");
    shutdown_tx.send(()).expect("request shutdown");
    engine.await.expect("engine task");
}

#[tokio::test]
async fn refuses_to_share_a_live_socket() {
    let directory = tempfile::tempdir().expect("temp dir");
    let socket_path = directory.path().join("hyprlink").join("localsend.sock");
    let first = Engine::new(
        test_config(socket_path.clone(), directory.path()),
        ApprovalMode::Service,
    )
    .start()
    .await
    .expect("first engine");

    let second = Engine::new(
        test_config(socket_path.clone(), directory.path()),
        ApprovalMode::Service,
    )
    .start()
    .await;
    let error = match second {
        Ok(_) => panic!("a second engine must not steal the socket"),
        Err(error) => format!("{error:#}"),
    };
    assert!(error.contains("already listening"), "{error}");

    first.shutdown().await.expect("shutdown");
    assert!(!socket_path.exists());
}
