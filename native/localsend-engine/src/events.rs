//! Engine events published to every connected IPC client.
//!
//! The event names mirror the architecture's WebSocket projection. Payloads
//! carry metadata only: never file bytes, private keys or raw untrusted paths.

use serde::Serialize;
use tokio::sync::broadcast;

/// Capacity of the per-engine broadcast ring. Progress events are throttled,
/// so a lagging client only loses intermediate updates; it receives a
/// snapshot when it reconnects.
pub const EVENT_CHANNEL_CAPACITY: usize = 1024;

#[derive(Debug, Clone, Serialize)]
pub struct EngineEvent {
    pub name: &'static str,
    pub data: serde_json::Value,
}

impl EngineEvent {
    pub fn new(name: &'static str, data: impl Serialize) -> Self {
        Self {
            name,
            data: serde_json::to_value(data).unwrap_or(serde_json::Value::Null),
        }
    }
}

pub type EventSink = broadcast::Sender<EngineEvent>;

pub fn channel() -> (EventSink, broadcast::Receiver<EngineEvent>) {
    broadcast::channel(EVENT_CHANNEL_CAPACITY)
}

/// Publishes an event; nobody listening is not an error.
pub fn emit(sink: &EventSink, event: EngineEvent) {
    let _ = sink.send(event);
}
