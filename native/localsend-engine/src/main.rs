use anyhow::Result;
use hyprlink_ls_engine::config::EngineConfig;
use hyprlink_ls_engine::engine::Engine;
use hyprlink_ls_engine::logging;
use hyprlink_ls_engine::mode::ApprovalMode;

#[tokio::main]
async fn main() -> Result<()> {
    let config = EngineConfig::from_env()?;
    logging::init(&config.log_level);
    tracing::info!(
        socket = %config.socket_path.display(),
        version = env!("CARGO_PKG_VERSION"),
        "starting HyprLink LocalSend engine"
    );
    Engine::new(config, ApprovalMode::Service)
        .run(shutdown_signal())
        .await
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    let terminate = async {
        match tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            Ok(mut signal) => {
                signal.recv().await;
            }
            Err(_) => std::future::pending::<()>().await,
        }
    };
    tokio::select! {
        () = ctrl_c => {}
        () = terminate => {}
    }
}
