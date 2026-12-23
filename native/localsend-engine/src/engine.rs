//! Engine process and IPC listener.
//!
//! Phase 0 scope: bind the private Unix socket, verify peer credentials,
//! speak the versioned envelope protocol and answer status/ping. Discovery,
//! the LocalSend HTTP server and transfer orchestration belong to Phase 1.

use std::future::Future;
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

use anyhow::{bail, Context, Result};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{UnixListener, UnixStream};
use tokio::task::JoinSet;

use crate::config::EngineConfig;
use crate::ipc::{
    Envelope, Event, IpcError, LineFramer, Request, Response, MAX_FRAME_BYTES, PROTOCOL_VERSION,
};

pub const ENGINE_VERSION: &str = env!("CARGO_PKG_VERSION");
pub const ENGINE_METHOD_STATUS: &str = "engine.status";
pub const ENGINE_METHOD_PING: &str = "engine.ping";
pub const ENGINE_EVENT_HELLO: &str = "engine.hello";

const CONNECT_PROBE_TIMEOUT: Duration = Duration::from_millis(500);
const ACCEPT_ERROR_PAUSE: Duration = Duration::from_millis(50);

#[derive(Clone)]
struct ConnectionContext {
    started_at: Instant,
    socket_path: PathBuf,
}

pub struct Engine {
    config: EngineConfig,
    started_at: Instant,
}

impl Engine {
    #[must_use]
    pub fn new(config: EngineConfig) -> Self {
        Self {
            config,
            started_at: Instant::now(),
        }
    }

    #[must_use]
    pub fn socket_path(&self) -> &Path {
        &self.config.socket_path
    }

    /// Runs until `shutdown` resolves. Cleans up the socket file on exit.
    pub async fn run(self, shutdown: impl Future<Output = ()> + Send) -> Result<()> {
        let socket_path = self.config.socket_path.clone();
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

        prepare_socket_path(&socket_path).await?;
        let listener = UnixListener::bind(&socket_path)
            .with_context(|| format!("could not bind {}", socket_path.display()))?;
        std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600))
            .with_context(|| format!("could not restrict {}", socket_path.display()))?;
        tracing::info!(
            socket = %socket_path.display(),
            version = ENGINE_VERSION,
            "LocalSend engine IPC listening"
        );

        let context = ConnectionContext {
            started_at: self.started_at,
            socket_path: socket_path.clone(),
        };
        let mut connections = JoinSet::new();
        tokio::pin!(shutdown);

        loop {
            // Reap finished connections so the set does not grow without
            // bound under reconnect churn. Active tasks stay in the set.
            while let Some(finished) = connections.try_join_next() {
                if let Err(error) = finished {
                    tracing::warn!(%error, "IPC connection task failed");
                }
            }
            tokio::select! {
                () = &mut shutdown => {
                    tracing::info!("shutdown requested");
                    break;
                }
                accepted = listener.accept() => {
                    match accepted {
                        Ok((stream, _address)) => {
                            let context = context.clone();
                            connections.spawn(async move {
                                if let Err(error) = handle_connection(stream, context).await {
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
        Ok(())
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

async fn handle_connection(mut stream: UnixStream, context: ConnectionContext) -> Result<()> {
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

    let hello = Envelope::Event(Event {
        v: PROTOCOL_VERSION,
        event: ENGINE_EVENT_HELLO.to_string(),
        data: serde_json::json!({
            "protocolVersion": PROTOCOL_VERSION,
            "engineVersion": ENGINE_VERSION,
            "pid": std::process::id(),
        }),
    });
    write_envelope(&mut stream, &hello).await?;

    let mut framer = LineFramer::new(MAX_FRAME_BYTES);
    let mut chunk = [0u8; 8192];
    loop {
        let read = stream.read(&mut chunk).await?;
        if read == 0 {
            return Ok(());
        }
        let frames = match framer.push(&chunk[..read]) {
            Ok(frames) => frames,
            Err(error) => {
                tracing::warn!(%error, "invalid IPC frame");
                // No request id can be recovered from an over-long or
                // non-UTF-8 frame; answer once, then close.
                let response = Response::error("unknown", "BAD_REQUEST", error.to_string());
                let _ = write_envelope(&mut stream, &Envelope::Response(response)).await;
                return Ok(());
            }
        };
        for frame in frames {
            match Envelope::parse(&frame) {
                Ok(Envelope::Request(request)) => {
                    let response = dispatch(&request, &context);
                    write_envelope(&mut stream, &Envelope::Response(response)).await?;
                }
                Ok(other) => {
                    tracing::warn!(kind = other.kind(), "unexpected IPC envelope from client");
                    if let Envelope::Response(response) = &other {
                        let error = Response::error(
                            response.id.clone(),
                            "BAD_REQUEST",
                            "clients may only send request envelopes",
                        );
                        write_envelope(&mut stream, &Envelope::Response(error)).await?;
                    }
                }
                Err(IpcError::VersionMismatch { id, .. }) => {
                    let id = id.unwrap_or_else(|| "unknown".to_string());
                    let response =
                        Response::error(id, "VERSION_MISMATCH", "unsupported protocol version");
                    write_envelope(&mut stream, &Envelope::Response(response)).await?;
                }
                Err(error) => {
                    tracing::warn!(%error, "invalid IPC frame");
                    // Mirror the daemon: answer malformed frames with a
                    // structured error, using a recoverable request id.
                    let id = recover_request_id(&frame).unwrap_or_else(|| "unknown".to_string());
                    let response = Response::error(id, "BAD_REQUEST", error.to_string());
                    write_envelope(&mut stream, &Envelope::Response(response)).await?;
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

fn dispatch(request: &Request, context: &ConnectionContext) -> Response {
    let id = request.id.clone();
    if request
        .params
        .as_object()
        .is_some_and(|params| !params.is_empty())
    {
        return Response::error(
            id,
            "BAD_REQUEST",
            format!("{} takes no parameters", request.method),
        );
    }
    let uptime_ms = context.started_at.elapsed().as_millis() as u64;
    match request.method.as_str() {
        ENGINE_METHOD_PING => Response::success(
            id,
            serde_json::json!({ "pong": true, "uptimeMs": uptime_ms }),
        ),
        ENGINE_METHOD_STATUS => Response::success(
            id,
            serde_json::json!({
                "running": true,
                "uptimeMs": uptime_ms,
                "socketPath": context.socket_path.display().to_string(),
                "engineVersion": ENGINE_VERSION,
                "protocolVersion": PROTOCOL_VERSION,
                "localsend": {
                    // Proves the pinned upstream core is linked, not just vendored.
                    "protocolVersion": localsend::model::discovery::PROTOCOL_VERSION_V2,
                },
            }),
        ),
        _ => Response::error(
            id,
            "METHOD_NOT_FOUND",
            format!("unknown method: {}", request.method),
        ),
    }
}

async fn write_envelope(stream: &mut UnixStream, envelope: &Envelope) -> Result<()> {
    let frame = envelope.encode().map_err(|error| anyhow::anyhow!(error))?;
    stream.write_all(frame.as_bytes()).await?;
    stream.flush().await?;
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
