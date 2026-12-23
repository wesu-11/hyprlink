//! Idempotency cache for state-changing IPC requests.
//!
//! A request id identifies one logical operation: repeating it with the same
//! method and payload returns the original response (also after the connection
//! that issued it was interrupted), while reusing it for a different payload
//! is rejected. The executing request is detached from its connection by the
//! caller, so dropping that connection cannot lose the result.

use std::collections::{HashMap, VecDeque};
use std::sync::Arc;

use tokio::sync::oneshot;

use crate::ipc::Response;

/// How many request ids are remembered. A retry after eviction would start a
/// new operation, which is the documented bound of this cache.
pub const MAX_ENTRIES: usize = 256;

/// What a caller should do for its request id.
pub(crate) enum Begin {
    /// First time: run the operation and complete the permit.
    Execute {
        permit: Permit,
        result: oneshot::Receiver<Response>,
    },
    /// The same request is already running: wait for its response.
    Wait(oneshot::Receiver<Response>),
    /// The same request already completed: reuse the response.
    Cached(Response),
    /// The request id was used for a different method or payload.
    Conflict,
}

enum State {
    Pending(Vec<oneshot::Sender<Response>>),
    Done(Response),
}

struct Entry {
    method: String,
    payload: String,
    state: State,
}

#[derive(Default)]
struct Inner {
    entries: HashMap<String, Entry>,
    order: VecDeque<String>,
}

pub(crate) struct Cache {
    inner: std::sync::Mutex<Inner>,
}

impl Cache {
    pub fn new() -> Self {
        Self {
            inner: std::sync::Mutex::new(Inner::default()),
        }
    }

    pub fn begin(self: &Arc<Self>, request_id: &str, method: &str, payload: &str) -> Begin {
        let mut inner = self.inner.lock().unwrap();
        if let Some(entry) = inner.entries.get_mut(request_id) {
            if entry.method != method || entry.payload != payload {
                return Begin::Conflict;
            }
            return match &mut entry.state {
                State::Done(response) => Begin::Cached(response.clone()),
                State::Pending(waiters) => {
                    let (sender, receiver) = oneshot::channel();
                    waiters.push(sender);
                    Begin::Wait(receiver)
                }
            };
        }

        let (done_tx, done_rx) = oneshot::channel();
        inner.entries.insert(
            request_id.to_string(),
            Entry {
                method: method.to_string(),
                payload: payload.to_string(),
                state: State::Pending(vec![done_tx]),
            },
        );
        inner.order.push_back(request_id.to_string());
        inner.evict();
        Begin::Execute {
            permit: Permit {
                cache: self.clone(),
                request_id: request_id.to_string(),
                completed: false,
            },
            result: done_rx,
        }
    }

    fn finish(&self, request_id: &str, response: Response) {
        let waiters = {
            let mut inner = self.inner.lock().unwrap();
            let Some(entry) = inner.entries.get_mut(request_id) else {
                return;
            };
            match std::mem::replace(&mut entry.state, State::Done(response.clone())) {
                State::Pending(waiters) => waiters,
                done @ State::Done(_) => {
                    entry.state = done;
                    return;
                }
            }
        };
        for waiter in waiters {
            let _ = waiter.send(response.clone());
        }
    }

    fn abort(&self, request_id: &str) {
        let waiters = {
            let mut inner = self.inner.lock().unwrap();
            let Some(entry) = inner.entries.remove(request_id) else {
                return;
            };
            match entry.state {
                State::Pending(waiters) => waiters,
                State::Done(_) => return,
            }
        };
        for waiter in waiters {
            let _ = waiter.send(Response::error(
                request_id,
                "INTERRUPTED",
                "the original request was interrupted; retry",
            ));
        }
    }
}

impl Inner {
    fn evict(&mut self) {
        let mut excess = self.entries.len().saturating_sub(MAX_ENTRIES);
        let mut index = 0;
        while excess > 0 && index < self.order.len() {
            let id = self.order[index].clone();
            let removable = matches!(
                self.entries.get(&id).map(|entry| &entry.state),
                Some(State::Done(_))
            );
            if removable {
                self.entries.remove(&id);
                self.order.remove(index);
                excess -= 1;
            } else {
                index += 1;
            }
        }
    }
}

/// Owns one in-flight idempotent request. Completing it publishes the response
/// to every waiter; dropping it un-completed removes the request so a retry can
/// run again.
pub(crate) struct Permit {
    cache: Arc<Cache>,
    request_id: String,
    completed: bool,
}

impl Permit {
    pub fn request_id(&self) -> &str {
        &self.request_id
    }

    pub fn complete(mut self, response: Response) {
        self.completed = true;
        self.cache.finish(&self.request_id, response);
    }
}

impl Drop for Permit {
    fn drop(&mut self) {
        if !self.completed {
            self.cache.abort(&self.request_id);
        }
    }
}

/// Stable serialization of a JSON value: object keys are sorted recursively,
/// arrays keep their order.
pub(crate) fn canonical_json(value: &serde_json::Value) -> String {
    use serde_json::Value;

    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let fields: Vec<String> = keys
                .into_iter()
                .map(|key| {
                    format!(
                        "{}:{}",
                        serde_json::to_string(key).unwrap_or_default(),
                        canonical_json(&map[key])
                    )
                })
                .collect();
            format!("{{{}}}", fields.join(","))
        }
        Value::Array(items) => format!(
            "[{}]",
            items
                .iter()
                .map(canonical_json)
                .collect::<Vec<_>>()
                .join(",")
        ),
        other => serde_json::to_string(other).unwrap_or_default(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn response(id: &str) -> Response {
        Response::success(id, json!({ "ok": true }))
    }

    #[tokio::test]
    async fn execute_then_cached() {
        let cache = Arc::new(Cache::new());
        let Begin::Execute { permit, result } = cache.begin("r1", "m", "p") else {
            panic!("expected execute");
        };
        permit.complete(response("r1"));
        assert_eq!(result.await.unwrap(), response("r1"));

        match cache.begin("r1", "m", "p") {
            Begin::Cached(cached) => assert_eq!(cached, response("r1")),
            _ => panic!("expected cached"),
        }
    }

    #[tokio::test]
    async fn waiters_share_the_result() {
        let cache = Arc::new(Cache::new());
        let Begin::Execute { permit, result } = cache.begin("r1", "m", "p") else {
            panic!("expected execute");
        };
        let Begin::Wait(waiter) = cache.begin("r1", "m", "p") else {
            panic!("expected wait");
        };
        permit.complete(response("r1"));
        assert_eq!(result.await.unwrap(), response("r1"));
        assert_eq!(waiter.await.unwrap(), response("r1"));
    }

    #[test]
    fn conflict_on_different_payload_or_method() {
        let cache = Arc::new(Cache::new());
        let Begin::Execute { permit, .. } = cache.begin("r1", "m", "p") else {
            panic!("expected execute");
        };
        assert!(matches!(cache.begin("r1", "m", "other"), Begin::Conflict));
        assert!(matches!(cache.begin("r1", "other", "p"), Begin::Conflict));
        assert!(matches!(cache.begin("r1", "m", "p"), Begin::Wait(_)));
        drop(permit);
    }

    #[tokio::test]
    async fn abort_notifies_waiters() {
        let cache = Arc::new(Cache::new());
        let Begin::Execute { permit, .. } = cache.begin("r1", "m", "p") else {
            panic!("expected execute");
        };
        let Begin::Wait(waiter) = cache.begin("r1", "m", "p") else {
            panic!("expected wait");
        };
        drop(permit);
        let response = waiter.await.unwrap();
        assert!(!response.ok);
        assert_eq!(response.error.unwrap().code, "INTERRUPTED");
        // The id is free again, so a retry runs instead of waiting forever.
        assert!(matches!(cache.begin("r1", "m", "p"), Begin::Execute { .. }));
    }

    #[test]
    fn cache_is_bounded() {
        let cache = Arc::new(Cache::new());
        for index in 0..MAX_ENTRIES + 20 {
            let id = format!("r{index}");
            let Begin::Execute { permit, .. } = cache.begin(&id, "m", "p") else {
                panic!("expected execute");
            };
            permit.complete(response(&id));
        }
        let inner = cache.inner.lock().unwrap();
        assert_eq!(inner.entries.len(), MAX_ENTRIES);
    }

    #[test]
    fn canonical_json_sorts_keys() {
        let left = json!({ "b": 2, "a": [1, { "d": 4, "c": 3 }] });
        let right = json!({ "a": [1, { "c": 3, "d": 4 }], "b": 2 });
        assert_eq!(canonical_json(&left), canonical_json(&right));
        assert_ne!(
            canonical_json(&json!([1, 2])),
            canonical_json(&json!([2, 1]))
        );
    }
}
