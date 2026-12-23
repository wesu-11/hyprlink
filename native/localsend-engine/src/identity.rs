//! Persistent LocalSend identity: the device certificate and private key.
//!
//! The identity is a self-signed certificate whose SHA-256 fingerprint is the
//! device's LocalSend identity. It is stored in `identity.pem` (certificate and
//! private key, mode `0600`) inside a `0700` state directory and must survive
//! restarts: regenerating it changes the fingerprint and invalidates peer
//! trust. It is completely separate from HyprLink's phone-pairing tokens.

use std::io::Write;
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};

use anyhow::{bail, Context, Result};
use localsend::crypto::cert::fingerprint_from_cert_der;
use localsend::discovery::DeviceIdentity;
use localsend::http::dto_v2::RegisterDtoV2;
use localsend::http::server::TlsConfig;
use localsend::http::state::ClientInfo;
use localsend::model::discovery::{DeviceType, ProtocolType, PROTOCOL_VERSION_V2};
use localsend::multicast::MulticastDevice;

pub const IDENTITY_FILE: &str = "identity.pem";
pub const STATE_DIR_MODE: u32 = 0o700;
pub const IDENTITY_FILE_MODE: u32 = 0o600;

/// The device's LocalSend certificate identity.
#[derive(Clone)]
pub struct LocalSendIdentity {
    cert_pem: String,
    key_pem: String,
    fingerprint: String,
}

impl std::fmt::Debug for LocalSendIdentity {
    fn fmt(&self, formatter: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        // Never expose the private key through Debug output.
        formatter
            .debug_struct("LocalSendIdentity")
            .field("fingerprint", &self.fingerprint)
            .finish_non_exhaustive()
    }
}

impl LocalSendIdentity {
    /// Loads `identity.pem` from `dir`, generating and persisting a fresh
    /// identity when it does not exist yet.
    pub fn load_or_generate(dir: &Path) -> Result<Self> {
        ensure_private_dir(dir)?;
        let path = dir.join(IDENTITY_FILE);
        match std::fs::read_to_string(&path) {
            Ok(text) => {
                tighten_file_mode(&path)?;
                Self::from_pem(&text).with_context(|| {
                    format!(
                        "invalid identity file: {} (delete it to generate a new identity; \
                         other devices will then see this device as unpaired)",
                        path.display()
                    )
                })
            }
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
                let generated = localsend::crypto::cert::generate_self_signed()
                    .context("could not generate the LocalSend identity")?;
                let identity = Self {
                    cert_pem: generated.certificate_pem,
                    key_pem: generated.private_key_pem,
                    fingerprint: generated.fingerprint,
                };
                match identity.save_exclusive(&path) {
                    Ok(()) => Ok(identity),
                    // Lost a race with another process: use what it wrote.
                    Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                        let text = std::fs::read_to_string(&path)
                            .with_context(|| format!("could not read {}", path.display()))?;
                        Self::from_pem(&text)
                    }
                    Err(error) => {
                        Err(error).with_context(|| format!("could not save {}", path.display()))
                    }
                }
            }
            Err(error) => Err(error).with_context(|| format!("could not read {}", path.display())),
        }
    }

    /// Parses a `identity.pem`-style document with one certificate and one
    /// private key block.
    pub fn from_pem(text: &str) -> Result<Self> {
        let blocks = pem::parse_many(text).context("not a PEM document")?;
        let cert = blocks
            .iter()
            .find(|block| block.tag() == "CERTIFICATE")
            .context("missing CERTIFICATE block")?;
        let key = blocks
            .iter()
            .find(|block| block.tag().ends_with("PRIVATE KEY"))
            .context("missing PRIVATE KEY block")?;
        Ok(Self {
            cert_pem: pem::encode(cert),
            key_pem: pem::encode(key),
            fingerprint: fingerprint_from_cert_der(cert.contents()),
        })
    }

    /// The SHA-256 fingerprint of the certificate, uppercase hex.
    pub fn fingerprint(&self) -> &str {
        &self.fingerprint
    }

    pub fn cert_pem(&self) -> &str {
        &self.cert_pem
    }

    pub fn key_pem(&self) -> &str {
        &self.key_pem
    }

    pub fn tls_config(&self) -> TlsConfig {
        TlsConfig {
            cert: self.cert_pem.clone(),
            private_key: self.key_pem.clone(),
        }
    }

    pub fn client_info(&self, alias: &str) -> ClientInfo {
        ClientInfo {
            alias: alias.to_string(),
            version: PROTOCOL_VERSION_V2.to_string(),
            device_model: Some("HyprLink".to_string()),
            device_type: Some(DeviceType::Desktop),
            token: self.fingerprint.clone(),
        }
    }

    pub fn register_dto(&self, alias: &str, port: u16) -> RegisterDtoV2 {
        RegisterDtoV2 {
            alias: alias.to_string(),
            version: PROTOCOL_VERSION_V2.to_string(),
            device_model: Some("HyprLink".to_string()),
            device_type: Some(DeviceType::Desktop),
            fingerprint: self.fingerprint.clone(),
            port,
            protocol: ProtocolType::Https,
            download: false,
        }
    }

    pub fn multicast_device(&self, alias: &str, port: u16) -> MulticastDevice {
        MulticastDevice {
            alias: alias.to_string(),
            version: PROTOCOL_VERSION_V2.to_string(),
            device_model: Some("HyprLink".to_string()),
            device_type: Some(DeviceType::Desktop),
            fingerprint: self.fingerprint.clone(),
            port,
            protocol: ProtocolType::Https,
            download: false,
        }
    }

    pub fn device_identity(&self) -> DeviceIdentity {
        DeviceIdentity {
            cert_pem: self.cert_pem.clone(),
            private_key_pem: self.key_pem.clone(),
        }
    }

    /// Writes certificate and key to `path` without ever overwriting an
    /// existing identity. A temporary owner-only file is renamed into place
    /// after it was flushed, so a crash cannot leave a truncated identity.
    fn save_exclusive(&self, path: &Path) -> std::io::Result<()> {
        let parent = path.parent().unwrap_or_else(|| Path::new("."));
        let temp: PathBuf = parent.join(format!(
            ".identity.pem.{}.{}.tmp",
            std::process::id(),
            uuid::Uuid::new_v4()
        ));
        let contents = format!("{}{}", self.cert_pem, self.key_pem);
        let result = (|| {
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(IDENTITY_FILE_MODE)
                .open(&temp)?;
            file.write_all(contents.as_bytes())?;
            file.sync_all()?;
            // `rename` would overwrite; a hard link refuses an existing target.
            std::fs::hard_link(&temp, path)?;
            Ok(())
        })();
        let _ = std::fs::remove_file(&temp);
        result
    }
}

pub(crate) fn ensure_private_dir(dir: &Path) -> Result<()> {
    if dir.exists() {
        let metadata = std::fs::symlink_metadata(dir)
            .with_context(|| format!("could not inspect {}", dir.display()))?;
        if metadata.file_type().is_symlink() || !metadata.is_dir() {
            bail!("{} is not a plain directory", dir.display());
        }
        // This directory holds private keys and trust records: keep it
        // owner-only even when it was created with a looser umask.
        use std::os::unix::fs::PermissionsExt;
        let mode = metadata.permissions().mode() & 0o777;
        if mode & 0o077 != 0 {
            tracing::warn!(
                path = %dir.display(),
                mode = format!("{mode:o}"),
                "tightening LocalSend state directory permissions to 0700"
            );
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(STATE_DIR_MODE))
                .with_context(|| format!("could not restrict {}", dir.display()))?;
        }
        return Ok(());
    }
    std::fs::create_dir_all(dir).with_context(|| format!("could not create {}", dir.display()))?;
    std::fs::set_permissions(dir, std::fs::Permissions::from_mode(STATE_DIR_MODE))
        .with_context(|| format!("could not restrict {}", dir.display()))?;
    Ok(())
}

/// The identity file holds a private key: refuse to keep it group/world
/// readable, tightening a file that was copied with a loose umask.
fn tighten_file_mode(path: &Path) -> Result<()> {
    let metadata =
        std::fs::metadata(path).with_context(|| format!("could not inspect {}", path.display()))?;
    if !metadata.is_file() {
        bail!("{} is not a regular file", path.display());
    }
    let mode = metadata.permissions().mode() & 0o777;
    if mode & 0o077 != 0 {
        tracing::warn!(
            path = %path.display(),
            mode = format!("{mode:o}"),
            "tightening LocalSend identity permissions to 0600"
        );
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(IDENTITY_FILE_MODE))
            .with_context(|| format!("could not restrict {}", path.display()))?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> tempfile::TempDir {
        tempfile::tempdir().expect("temp dir")
    }

    #[test]
    fn generated_identity_persists_across_loads() {
        let dir = temp_dir();
        let first = LocalSendIdentity::load_or_generate(dir.path()).unwrap();
        let second = LocalSendIdentity::load_or_generate(dir.path()).unwrap();

        assert_eq!(first.fingerprint(), second.fingerprint());
        // PEM line endings are canonicalized on load; the DER content is the
        // identity that must not change.
        let der = |text: &str, suffix: &str| -> Vec<u8> {
            pem::parse_many(text)
                .unwrap()
                .into_iter()
                .find(|block| block.tag().ends_with(suffix))
                .unwrap()
                .contents()
                .to_vec()
        };
        assert_eq!(
            der(first.cert_pem(), "CERTIFICATE"),
            der(second.cert_pem(), "CERTIFICATE")
        );
        assert_eq!(
            der(first.key_pem(), "PRIVATE KEY"),
            der(second.key_pem(), "PRIVATE KEY")
        );

        let mode = std::fs::metadata(dir.path().join(IDENTITY_FILE))
            .unwrap()
            .permissions()
            .mode()
            & 0o777;
        assert_eq!(mode, IDENTITY_FILE_MODE);
        let dir_mode = std::fs::metadata(dir.path()).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, STATE_DIR_MODE);
    }

    #[test]
    fn fingerprint_is_the_certificate_hash() {
        let dir = temp_dir();
        let identity = LocalSendIdentity::load_or_generate(dir.path()).unwrap();
        let blocks =
            pem::parse_many(std::fs::read_to_string(dir.path().join(IDENTITY_FILE)).unwrap())
                .unwrap();
        let cert = blocks
            .iter()
            .find(|block| block.tag() == "CERTIFICATE")
            .unwrap();
        assert_eq!(
            identity.fingerprint(),
            fingerprint_from_cert_der(cert.contents())
        );
        assert_eq!(identity.fingerprint().len(), 64);
        assert!(identity
            .fingerprint()
            .chars()
            .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_lowercase()));
    }

    #[test]
    fn loose_permissions_are_tightened() {
        let dir = temp_dir();
        let _ = LocalSendIdentity::load_or_generate(dir.path()).unwrap();
        let path = dir.path().join(IDENTITY_FILE);
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        let _ = LocalSendIdentity::load_or_generate(dir.path()).unwrap();
        let mode = std::fs::metadata(&path).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600);
    }

    #[test]
    fn invalid_identity_is_reported() {
        let dir = temp_dir();
        std::fs::create_dir_all(dir.path()).unwrap();
        std::fs::write(dir.path().join(IDENTITY_FILE), "not pem").unwrap();
        let error = LocalSendIdentity::load_or_generate(dir.path()).unwrap_err();
        assert!(error.to_string().contains("invalid identity file"));
    }

    #[test]
    fn identity_is_not_replaced_by_a_second_generation() {
        let dir = temp_dir();
        let first = LocalSendIdentity::load_or_generate(dir.path()).unwrap();
        let generated = localsend::crypto::cert::generate_self_signed().unwrap();
        let other = LocalSendIdentity {
            cert_pem: generated.certificate_pem,
            key_pem: generated.private_key_pem,
            fingerprint: generated.fingerprint,
        };
        let error = other
            .save_exclusive(&dir.path().join(IDENTITY_FILE))
            .unwrap_err();
        assert_eq!(error.kind(), std::io::ErrorKind::AlreadyExists);
        let reloaded = LocalSendIdentity::load_or_generate(dir.path()).unwrap();
        assert_eq!(first.fingerprint(), reloaded.fingerprint());
    }
}
