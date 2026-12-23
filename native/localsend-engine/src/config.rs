//! Typed engine configuration.
//!
//! The engine is deliberately independent of the graphical session: it reads
//! only its socket path and log level, never `WAYLAND_DISPLAY` or
//! `HYPRLAND_INSTANCE_SIGNATURE`.

use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};

pub const DEFAULT_LOG_LEVEL: &str = "info";
const LOG_LEVELS: [&str; 5] = ["trace", "debug", "info", "warn", "error"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineConfig {
    pub socket_path: PathBuf,
    pub log_level: String,
}

impl EngineConfig {
    pub fn from_env() -> Result<Self> {
        let runtime_dir = std::env::var_os("XDG_RUNTIME_DIR")
            .map(PathBuf::from)
            .filter(|path| !path.as_os_str().is_empty())
            .context("XDG_RUNTIME_DIR is not set")?;
        Self::from_values(
            &runtime_dir,
            std::env::var("HYPRLINK_ENGINE_SOCKET").ok(),
            std::env::var("HYPRLINK_LOG_LEVEL").ok(),
        )
    }

    /// Builds a validated configuration from already-read values.
    pub fn from_values(
        runtime_dir: &Path,
        socket_override: Option<String>,
        log_level: Option<String>,
    ) -> Result<Self> {
        if !runtime_dir.is_absolute() {
            bail!("XDG_RUNTIME_DIR must be an absolute path");
        }
        let socket_path = match socket_override {
            Some(value) if !value.is_empty() => {
                let path = PathBuf::from(value);
                if !path.is_absolute() {
                    bail!("HYPRLINK_ENGINE_SOCKET must be an absolute path");
                }
                path
            }
            _ => runtime_dir.join("hyprlink").join("localsend.sock"),
        };
        let log_level = log_level.unwrap_or_else(|| DEFAULT_LOG_LEVEL.to_string());
        if !LOG_LEVELS.contains(&log_level.as_str()) {
            bail!(
                "invalid log level {log_level:?}; expected one of {}",
                LOG_LEVELS.join(", ")
            );
        }
        Ok(Self {
            socket_path,
            log_level,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_to_runtime_socket() {
        let config = EngineConfig::from_values(Path::new("/run/user/1000"), None, None).unwrap();
        assert_eq!(
            config.socket_path,
            PathBuf::from("/run/user/1000/hyprlink/localsend.sock")
        );
        assert_eq!(config.log_level, "info");
    }

    #[test]
    fn accepts_absolute_override() {
        let config = EngineConfig::from_values(
            Path::new("/run/user/1000"),
            Some("/tmp/engine.sock".into()),
            Some("debug".into()),
        )
        .unwrap();
        assert_eq!(config.socket_path, PathBuf::from("/tmp/engine.sock"));
        assert_eq!(config.log_level, "debug");
    }

    #[test]
    fn rejects_relative_override() {
        let error = EngineConfig::from_values(
            Path::new("/run/user/1000"),
            Some("engine.sock".into()),
            None,
        )
        .unwrap_err();
        assert!(error.to_string().contains("absolute"));
    }

    #[test]
    fn rejects_unknown_log_level() {
        let error =
            EngineConfig::from_values(Path::new("/run/user/1000"), None, Some("verbose".into()))
                .unwrap_err();
        assert!(error.to_string().contains("invalid log level"));
    }

    #[test]
    fn rejects_relative_runtime_dir() {
        let error = EngineConfig::from_values(Path::new("run/user/1000"), None, None).unwrap_err();
        assert!(error.to_string().contains("absolute"));
    }
}
