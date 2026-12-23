//! How the engine gets approval for incoming transfers.

/// The approval controller is chosen explicitly when the engine is built.
/// There is deliberately no default.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ApprovalMode {
    /// Installed service: an authorized daemon client decides over the
    /// private IPC socket. Offers are declined while no such client is
    /// connected (unless a paired peer is auto-accepted by policy).
    Service,
    /// Development harness: the embedding application decides through the
    /// engine handle. Only `engine-harness` uses this mode; no configuration,
    /// environment variable or RPC can select it.
    Harness,
}
