//! HyprLink LocalSend engine.
//!
//! This crate is the integration boundary between HyprLink and the pinned
//! official LocalSend Rust core. Phase 0 provides the process skeleton,
//! typed configuration and the versioned IPC foundation; discovery, the
//! LocalSend server and transfer orchestration belong to Phase 1.

pub mod config;
pub mod engine;
pub mod ipc;
pub mod logging;
