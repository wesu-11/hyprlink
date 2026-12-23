//! Transfer tracking shared by the receive and send paths.
//!
//! Records are metadata only. Progress events are throttled; terminal events
//! are always emitted.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde::Serialize;

use crate::events::EngineEvent;

/// Minimum interval between two progress events of the same transfer.
pub const PROGRESS_INTERVAL: Duration = Duration::from_millis(250);

/// How many finished transfers are kept for `localsend.listTransfers`.
const MAX_RETAINED: usize = 100;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferDirection {
    Incoming,
    Outgoing,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum TransferState {
    WaitingApproval,
    Active,
    Completed,
    Failed,
    Cancelled,
}

impl TransferState {
    fn is_terminal(self) -> bool {
        matches!(
            self,
            TransferState::Completed | TransferState::Failed | TransferState::Cancelled
        )
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferPeer {
    pub alias: String,
    pub fingerprint: Option<String>,
    pub host: String,
    pub port: u16,
    /// Only true when the peer certificate was verified by the pinned core.
    pub verified_tls: bool,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferFile {
    pub file_id: String,
    pub name: String,
    pub size: u64,
    pub transferred: u64,
    /// `pending`, `active`, `completed` or `failed`.
    pub state: String,
    pub error: Option<String>,
    /// Final on-disk path for a published incoming file, if any.
    pub path: Option<String>,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TransferRecord {
    pub transfer_id: String,
    pub direction: TransferDirection,
    pub state: TransferState,
    pub peer: TransferPeer,
    pub files: Vec<TransferFile>,
    pub total_bytes: u64,
    pub transferred_bytes: u64,
    /// Smoothed transfer speed in bytes per second.
    pub speed_bytes_per_sec: f64,
    pub reason: Option<String>,
    /// Text of a LocalSend message transfer.
    pub message: Option<String>,
    pub started_epoch_ms: u64,
    pub finished_epoch_ms: Option<u64>,
    #[serde(skip)]
    last_progress_emit: Option<Instant>,
    #[serde(skip)]
    speed_sample: Option<(Instant, u64)>,
}

impl TransferRecord {
    pub fn new(
        transfer_id: impl Into<String>,
        direction: TransferDirection,
        peer: TransferPeer,
        files: Vec<TransferFile>,
    ) -> Self {
        let total_bytes = files.iter().map(|file| file.size).sum();
        Self {
            transfer_id: transfer_id.into(),
            direction,
            state: TransferState::WaitingApproval,
            peer,
            files,
            total_bytes,
            transferred_bytes: 0,
            speed_bytes_per_sec: 0.0,
            reason: None,
            message: None,
            started_epoch_ms: epoch_ms(),
            finished_epoch_ms: None,
            last_progress_emit: None,
            speed_sample: None,
        }
    }

    pub fn file_mut(&mut self, file_id: &str) -> Option<&mut TransferFile> {
        self.files.iter_mut().find(|file| file.file_id == file_id)
    }

    /// Recomputes the byte counters from the per-file state and updates the
    /// smoothed speed estimate.
    pub fn recompute(&mut self) {
        self.transferred_bytes = self.files.iter().map(|file| file.transferred).sum();
        let now = Instant::now();
        match self.speed_sample {
            Some((last_time, last_bytes)) => {
                let seconds = now.duration_since(last_time).as_secs_f64();
                if seconds >= 0.1 {
                    let bytes = self.transferred_bytes.saturating_sub(last_bytes);
                    let instant = bytes as f64 / seconds;
                    self.speed_bytes_per_sec = if self.speed_bytes_per_sec == 0.0 {
                        instant
                    } else {
                        0.7 * self.speed_bytes_per_sec + 0.3 * instant
                    };
                    self.speed_sample = Some((now, self.transferred_bytes));
                }
            }
            None => self.speed_sample = Some((now, self.transferred_bytes)),
        }
    }

    /// Whether a progress event should be emitted now (throttling).
    pub fn should_emit_progress(&mut self) -> bool {
        let now = Instant::now();
        match self.last_progress_emit {
            Some(last) if now.duration_since(last) < PROGRESS_INTERVAL => false,
            _ => {
                self.last_progress_emit = Some(now);
                true
            }
        }
    }

    pub fn progress_event(&self) -> EngineEvent {
        EngineEvent::new("localsend.transfer.progress", self)
    }

    pub fn started_event(&self) -> EngineEvent {
        EngineEvent::new("localsend.transfer.started", self)
    }

    pub fn terminal_event(&self) -> EngineEvent {
        let name = match self.state {
            TransferState::Completed => "localsend.transfer.completed",
            TransferState::Cancelled => "localsend.transfer.cancelled",
            _ => "localsend.transfer.failed",
        };
        EngineEvent::new(name, self)
    }
}

#[derive(Default)]
pub struct TransferRegistry {
    records: Mutex<HashMap<String, TransferRecord>>,
}

impl TransferRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&self, record: TransferRecord) {
        let mut records = self.records.lock().unwrap();
        records.insert(record.transfer_id.clone(), record);
        prune(&mut records);
    }

    /// Applies `update` to one record and returns a clone. The closure runs
    /// under the registry lock, so updates of one transfer are ordered.
    pub fn update(
        &self,
        transfer_id: &str,
        update: impl FnOnce(&mut TransferRecord),
    ) -> Option<TransferRecord> {
        let mut records = self.records.lock().unwrap();
        let record = records.get_mut(transfer_id)?;
        update(record);
        Some(record.clone())
    }

    pub fn get(&self, transfer_id: &str) -> Option<TransferRecord> {
        self.records.lock().unwrap().get(transfer_id).cloned()
    }

    /// Marks a transfer terminal (unless it already is) and returns it.
    pub fn finish(
        &self,
        transfer_id: &str,
        state: TransferState,
        reason: Option<String>,
    ) -> Option<TransferRecord> {
        self.update(transfer_id, |record| {
            if record.state.is_terminal() {
                return;
            }
            record.state = state;
            record.reason = reason;
            record.finished_epoch_ms = Some(epoch_ms());
            record.recompute();
        })
    }

    /// All transfers, newest first.
    pub fn list(&self) -> Vec<TransferRecord> {
        let mut records: Vec<TransferRecord> =
            self.records.lock().unwrap().values().cloned().collect();
        records.sort_by_key(|record| std::cmp::Reverse(record.started_epoch_ms));
        records
    }

    pub fn remove(&self, transfer_id: &str) -> Option<TransferRecord> {
        self.records.lock().unwrap().remove(transfer_id)
    }
}

fn prune(records: &mut HashMap<String, TransferRecord>) {
    if records.len() <= MAX_RETAINED {
        return;
    }
    let mut finished: Vec<(u64, String)> = records
        .values()
        .filter(|record| record.state.is_terminal())
        .map(|record| (record.started_epoch_ms, record.transfer_id.clone()))
        .collect();
    finished.sort();
    let excess = records.len().saturating_sub(MAX_RETAINED);
    for (_, transfer_id) in finished.into_iter().take(excess) {
        records.remove(&transfer_id);
    }
}

pub fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn record(id: &str) -> TransferRecord {
        TransferRecord::new(
            id,
            TransferDirection::Incoming,
            TransferPeer {
                alias: "Peer".to_string(),
                fingerprint: Some("FP".to_string()),
                host: "192.168.1.2".to_string(),
                port: 53317,
                verified_tls: true,
            },
            vec![TransferFile {
                file_id: "f1".to_string(),
                name: "a.txt".to_string(),
                size: 10,
                transferred: 0,
                state: "pending".to_string(),
                error: None,
                path: None,
            }],
        )
    }

    #[test]
    fn progress_is_throttled_but_terminal_is_not() {
        let registry = TransferRegistry::new();
        registry.insert(record("t1"));
        let first = registry
            .update("t1", |record| {
                record.file_mut("f1").unwrap().transferred = 5;
                record.recompute();
                assert!(record.should_emit_progress());
            })
            .unwrap();
        assert_eq!(first.transferred_bytes, 5);
        registry.update("t1", |record| {
            assert!(!record.should_emit_progress());
        });
        let finished = registry
            .finish("t1", TransferState::Completed, None)
            .unwrap();
        assert_eq!(finished.state, TransferState::Completed);
        assert!(finished.finished_epoch_ms.is_some());
        assert_eq!(
            finished.terminal_event().name,
            "localsend.transfer.completed"
        );
    }

    #[test]
    fn terminal_state_is_sticky() {
        let registry = TransferRegistry::new();
        registry.insert(record("t1"));
        registry.finish("t1", TransferState::Failed, Some("boom".into()));
        let after = registry
            .finish("t1", TransferState::Completed, None)
            .unwrap();
        assert_eq!(after.state, TransferState::Failed);
        assert_eq!(after.reason.as_deref(), Some("boom"));
    }

    #[test]
    fn old_finished_records_are_pruned() {
        let registry = TransferRegistry::new();
        for index in 0..MAX_RETAINED + 10 {
            registry.insert(record(&format!("t{index}")));
            registry.finish(&format!("t{index}"), TransferState::Completed, None);
        }
        let list = registry.list();
        assert!(list.len() <= MAX_RETAINED);
    }
}
