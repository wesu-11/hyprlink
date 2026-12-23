//! Typed engine configuration.
//!
//! The engine is deliberately independent of the graphical session: it reads
//! only its socket path, log level and LocalSend settings, never
//! `WAYLAND_DISPLAY` or `HYPRLAND_INSTANCE_SIGNATURE`.

use std::path::{Path, PathBuf};
use std::time::Duration;

use anyhow::{bail, Context, Result};

pub const DEFAULT_LOG_LEVEL: &str = "info";
pub const DEFAULT_LOCALSEND_PORT: u16 = 53317;
pub const DEFAULT_OFFER_TIMEOUT: Duration = Duration::from_secs(60);
pub const DEFAULT_DEVICE_EXPIRY: Duration = Duration::from_secs(300);
pub const DEFAULT_MAX_FILE_BYTES: u64 = 8 * 1024 * 1024 * 1024;
pub const DEFAULT_MAX_REQUEST_BYTES: u64 = 16 * 1024 * 1024 * 1024;
pub const DEFAULT_MAX_FILES_PER_REQUEST: usize = 1000;
pub const DEFAULT_MIN_FREE_BYTES: u64 = 256 * 1024 * 1024;

const LOG_LEVELS: [&str; 5] = ["trace", "debug", "info", "warn", "error"];

/// Settings of the embedded LocalSend engine.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LocalSendSettings {
    /// Name announced to other LocalSend devices.
    pub alias: String,
    /// TCP port of the LocalSend HTTP/TLS listener (`0` lets the OS choose).
    pub port: u16,
    /// UDP multicast port used by discovery.
    pub multicast_port: u16,
    /// Directory holding `identity.pem` and `paired-v2.json`.
    pub state_dir: PathBuf,
    /// Default receive directory for incoming files.
    pub receive_dir: PathBuf,
    /// How long an incoming offer waits for a decision before it is declined.
    pub offer_timeout: Duration,
    /// How long a discovery observation is trusted without a refresh.
    pub device_expiry: Duration,
    /// Largest accepted single file.
    pub max_file_bytes: u64,
    /// Largest accepted total size of one transfer request.
    pub max_request_bytes: u64,
    /// Largest number of files in one transfer request.
    pub max_files_per_request: usize,
    /// Free space that must remain on the receive filesystem after a request.
    pub min_free_bytes: u64,
    /// Accept offers of explicitly paired, TLS-verified peers without asking.
    pub auto_accept_paired: bool,
}

impl LocalSendSettings {
    /// Reads `HOME`/`XDG_STATE_HOME` and applies defaults. Fails only when no
    /// home directory can be determined.
    pub fn defaults() -> Result<Self> {
        let home = home_dir().context("HOME is not set; cannot derive LocalSend paths")?;
        let state_home = std::env::var_os("XDG_STATE_HOME")
            .map(PathBuf::from)
            .filter(|path| path.is_absolute())
            .unwrap_or_else(|| home.join(".local").join("state"));
        Ok(Self {
            alias: format!("HyprLink · {}", hostname()),
            port: DEFAULT_LOCALSEND_PORT,
            multicast_port: DEFAULT_LOCALSEND_PORT,
            state_dir: state_home.join("hyprlink").join("localsend"),
            receive_dir: home.join("Downloads").join("HyprLink"),
            offer_timeout: DEFAULT_OFFER_TIMEOUT,
            device_expiry: DEFAULT_DEVICE_EXPIRY,
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            max_request_bytes: DEFAULT_MAX_REQUEST_BYTES,
            max_files_per_request: DEFAULT_MAX_FILES_PER_REQUEST,
            min_free_bytes: DEFAULT_MIN_FREE_BYTES,
            auto_accept_paired: false,
        })
    }

    /// Applies environment overrides on top of the defaults.
    pub fn from_env() -> Result<Self> {
        let mut settings = Self::defaults()?;
        settings.apply_env(Env::current())?;
        Ok(settings)
    }

    fn apply_env(&mut self, env: Env) -> Result<()> {
        if let Some(value) = env.text("HYPRLINK_LOCALSEND_ALIAS") {
            if value.trim().is_empty() {
                bail!("HYPRLINK_LOCALSEND_ALIAS must not be empty");
            }
            self.alias = value;
        }
        if let Some(value) = env.text("HYPRLINK_LOCALSEND_PORT") {
            self.port = parse_port("HYPRLINK_LOCALSEND_PORT", &value, false)?;
        }
        if let Some(value) = env.text("HYPRLINK_LOCALSEND_MULTICAST_PORT") {
            self.multicast_port = parse_port("HYPRLINK_LOCALSEND_MULTICAST_PORT", &value, true)?;
        }
        if let Some(value) = env.text("HYPRLINK_LOCALSEND_STATE_DIR") {
            self.state_dir = absolute_path("HYPRLINK_LOCALSEND_STATE_DIR", &value)?;
        }
        if let Some(value) = env.text("HYPRLINK_RECEIVE_DIR") {
            self.receive_dir = absolute_path("HYPRLINK_RECEIVE_DIR", &value)?;
        }
        if let Some(value) = env.text("HYPRLINK_OFFER_TIMEOUT_SECS") {
            self.offer_timeout =
                Duration::from_secs(parse_u64("HYPRLINK_OFFER_TIMEOUT_SECS", &value)?);
        }
        if let Some(value) = env.text("HYPRLINK_DEVICE_EXPIRY_SECS") {
            self.device_expiry =
                Duration::from_secs(parse_u64("HYPRLINK_DEVICE_EXPIRY_SECS", &value)?);
        }
        if let Some(value) = env.text("HYPRLINK_MAX_FILE_BYTES") {
            self.max_file_bytes = parse_u64("HYPRLINK_MAX_FILE_BYTES", &value)?;
        }
        if let Some(value) = env.text("HYPRLINK_MAX_REQUEST_BYTES") {
            self.max_request_bytes = parse_u64("HYPRLINK_MAX_REQUEST_BYTES", &value)?;
        }
        if let Some(value) = env.text("HYPRLINK_MAX_FILES_PER_REQUEST") {
            self.max_files_per_request =
                usize::try_from(parse_u64("HYPRLINK_MAX_FILES_PER_REQUEST", &value)?)
                    .context("HYPRLINK_MAX_FILES_PER_REQUEST is too large")?;
            if self.max_files_per_request == 0 {
                bail!("HYPRLINK_MAX_FILES_PER_REQUEST must be greater than zero");
            }
        }
        if let Some(value) = env.text("HYPRLINK_MIN_FREE_BYTES") {
            self.min_free_bytes = parse_u64("HYPRLINK_MIN_FREE_BYTES", &value)?;
        }
        if let Some(value) = env.text("HYPRLINK_AUTO_ACCEPT_PAIRED") {
            self.auto_accept_paired = match value.as_str() {
                "1" | "true" => true,
                "0" | "false" => false,
                other => bail!("HYPRLINK_AUTO_ACCEPT_PAIRED must be true or false, got {other:?}"),
            };
        }
        if self.offer_timeout.is_zero() {
            bail!("the offer timeout must be greater than zero");
        }
        Ok(())
    }
}

/// The values the configuration is built from. Kept explicit so tests never
/// depend on the process environment.
#[derive(Debug, Default)]
struct Env {
    values: Vec<(String, String)>,
}

impl Env {
    fn current() -> Self {
        let names = [
            "HYPRLINK_LOCALSEND_ALIAS",
            "HYPRLINK_LOCALSEND_PORT",
            "HYPRLINK_LOCALSEND_MULTICAST_PORT",
            "HYPRLINK_LOCALSEND_STATE_DIR",
            "HYPRLINK_RECEIVE_DIR",
            "HYPRLINK_OFFER_TIMEOUT_SECS",
            "HYPRLINK_DEVICE_EXPIRY_SECS",
            "HYPRLINK_MAX_FILE_BYTES",
            "HYPRLINK_MAX_REQUEST_BYTES",
            "HYPRLINK_MAX_FILES_PER_REQUEST",
            "HYPRLINK_MIN_FREE_BYTES",
            "HYPRLINK_AUTO_ACCEPT_PAIRED",
        ];
        Self {
            values: names
                .into_iter()
                .filter_map(|name| {
                    std::env::var(name)
                        .ok()
                        .map(|value| (name.to_string(), value))
                })
                .collect(),
        }
    }

    fn text(&self, name: &str) -> Option<String> {
        self.values
            .iter()
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.clone())
    }
}

fn parse_port(name: &str, value: &str, allow_zero: bool) -> Result<u16> {
    let port: u16 = value
        .parse()
        .with_context(|| format!("{name} must be a TCP/UDP port, got {value:?}"))?;
    if port == 0 && !allow_zero {
        bail!("{name} must be greater than zero");
    }
    Ok(port)
}

fn parse_u64(name: &str, value: &str) -> Result<u64> {
    value
        .parse()
        .with_context(|| format!("{name} must be a non-negative integer, got {value:?}"))
}

fn absolute_path(name: &str, value: &str) -> Result<PathBuf> {
    let path = PathBuf::from(value);
    if !path.is_absolute() {
        bail!("{name} must be an absolute path");
    }
    Ok(path)
}

/// `$HOME`, or the password database entry when it is unset.
pub fn home_dir() -> Option<PathBuf> {
    if let Some(home) = std::env::var_os("HOME").filter(|home| !home.is_empty()) {
        return Some(PathBuf::from(home));
    }
    // SAFETY: getpwuid_r fills a caller-provided buffer; we pass a properly
    // sized one and only read the result when it succeeded.
    unsafe {
        let mut entry: libc::passwd = std::mem::zeroed();
        let mut buffer = vec![0u8; 4096];
        let mut result: *mut libc::passwd = std::ptr::null_mut();
        let rc = libc::getpwuid_r(
            libc::geteuid(),
            &mut entry,
            buffer.as_mut_ptr().cast(),
            buffer.len(),
            &mut result,
        );
        if rc == 0 && !result.is_null() && !entry.pw_dir.is_null() {
            let dir = std::ffi::CStr::from_ptr(entry.pw_dir).to_string_lossy();
            if !dir.is_empty() {
                return Some(PathBuf::from(dir.into_owned()));
            }
        }
    }
    None
}

fn hostname() -> String {
    std::fs::read_to_string("/etc/hostname")
        .ok()
        .map(|name| name.trim().to_string())
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| "localhost".to_string())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EngineConfig {
    pub socket_path: PathBuf,
    pub log_level: String,
    pub localsend: LocalSendSettings,
}

impl EngineConfig {
    pub fn from_env() -> Result<Self> {
        let runtime_dir = std::env::var_os("XDG_RUNTIME_DIR")
            .map(PathBuf::from)
            .filter(|path| !path.as_os_str().is_empty())
            .context("XDG_RUNTIME_DIR is not set")?;
        Self::from_values_with(
            &runtime_dir,
            std::env::var("HYPRLINK_ENGINE_SOCKET").ok(),
            std::env::var("HYPRLINK_LOG_LEVEL").ok(),
            LocalSendSettings::from_env()?,
        )
    }

    /// Builds a validated configuration from already-read values, with
    /// default LocalSend settings.
    pub fn from_values(
        runtime_dir: &Path,
        socket_override: Option<String>,
        log_level: Option<String>,
    ) -> Result<Self> {
        Self::from_values_with(
            runtime_dir,
            socket_override,
            log_level,
            LocalSendSettings::defaults()?,
        )
    }

    /// Builds a validated configuration from already-read values.
    pub fn from_values_with(
        runtime_dir: &Path,
        socket_override: Option<String>,
        log_level: Option<String>,
        localsend: LocalSendSettings,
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
            localsend,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn settings() -> LocalSendSettings {
        LocalSendSettings {
            alias: "HyprLink · test".to_string(),
            port: 53317,
            multicast_port: 53317,
            state_dir: PathBuf::from("/tmp/state"),
            receive_dir: PathBuf::from("/tmp/receive"),
            offer_timeout: DEFAULT_OFFER_TIMEOUT,
            device_expiry: DEFAULT_DEVICE_EXPIRY,
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            max_request_bytes: DEFAULT_MAX_REQUEST_BYTES,
            max_files_per_request: DEFAULT_MAX_FILES_PER_REQUEST,
            min_free_bytes: DEFAULT_MIN_FREE_BYTES,
            auto_accept_paired: false,
        }
    }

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

    #[test]
    fn applies_localsend_environment_overrides() {
        let env = Env {
            values: vec![
                ("HYPRLINK_LOCALSEND_PORT".to_string(), "54000".to_string()),
                ("HYPRLINK_RECEIVE_DIR".to_string(), "/tmp/inbox".to_string()),
                (
                    "HYPRLINK_MAX_FILES_PER_REQUEST".to_string(),
                    "3".to_string(),
                ),
                (
                    "HYPRLINK_AUTO_ACCEPT_PAIRED".to_string(),
                    "true".to_string(),
                ),
            ],
        };
        let mut settings = settings();
        settings.apply_env(env).unwrap();
        assert_eq!(settings.port, 54000);
        assert_eq!(settings.receive_dir, PathBuf::from("/tmp/inbox"));
        assert_eq!(settings.max_files_per_request, 3);
        assert!(settings.auto_accept_paired);
    }

    #[test]
    fn rejects_invalid_localsend_overrides() {
        for (name, value) in [
            ("HYPRLINK_LOCALSEND_PORT", "not-a-port"),
            ("HYPRLINK_LOCALSEND_PORT", "0"),
            ("HYPRLINK_RECEIVE_DIR", "relative/dir"),
            ("HYPRLINK_OFFER_TIMEOUT_SECS", "0"),
            ("HYPRLINK_MAX_FILES_PER_REQUEST", "0"),
            ("HYPRLINK_AUTO_ACCEPT_PAIRED", "maybe"),
        ] {
            let env = Env {
                values: vec![(name.to_string(), value.to_string())],
            };
            let mut settings = settings();
            assert!(
                settings.apply_env(env).is_err(),
                "{name}={value} must be rejected"
            );
        }
    }

    #[test]
    fn full_config_keeps_phase0_socket_rules() {
        let config =
            EngineConfig::from_values_with(Path::new("/run/user/1000"), None, None, settings())
                .unwrap();
        assert_eq!(
            config.socket_path,
            PathBuf::from("/run/user/1000/hyprlink/localsend.sock")
        );
        assert_eq!(config.localsend.alias, "HyprLink · test");
    }
}
