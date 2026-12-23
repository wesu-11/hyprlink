//! HyprLink LocalSend engine.
//!
//! This crate is the integration boundary between HyprLink and the pinned
//! official LocalSend Rust core. It owns the LocalSend identity, discovery,
//! the protocol listener and the transfer lifecycle; the versioned IPC in
//! `ipc` is the only surface the Bun daemon sees.

pub mod config;
pub mod discovery;
pub mod engine;
pub mod events;
pub mod idempotency;
pub mod identity;
pub mod ipc;
pub mod logging;
pub mod mode;
pub mod pairing;
pub mod receive;
pub mod safe_fs;
pub mod send;
pub mod transfer;
