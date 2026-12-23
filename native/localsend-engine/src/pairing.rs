//! Persistent LocalSend peer trust records (`paired-v2.json`).
//!
//! Only TLS-verified fingerprints ever enter this store; it is separate from
//! HyprLink's phone pairing database and tokens. The file is written
//! atomically with owner-only permissions.

use std::collections::BTreeMap;
use std::io::ErrorKind;
use std::os::unix::fs::OpenOptionsExt;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result};
use localsend::discovery::{HttpChannel, StatefulDevice};
use localsend::model::discovery::ProtocolType;
use serde::{Deserialize, Serialize};

use crate::identity::ensure_private_dir;

pub const PAIRED_FILE: &str = "paired-v2.json";
const PAIRED_DEVICES_VERSION: u32 = 1;

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct PairedChannel {
    pub host: String,
    pub port: u16,
    pub protocol: ProtocolType,
}

impl PairedChannel {
    /// The device's HTTP channels in on-disk form, best first.
    pub fn channels_of(stored: &StatefulDevice) -> Vec<Self> {
        stored
            .get_ranked_channels()
            .into_iter()
            .filter_map(|channel| channel.http())
            .map(Self::from)
            .collect()
    }

    pub fn http_channel(&self) -> HttpChannel {
        HttpChannel {
            host: self.host.clone(),
            port: self.port,
            protocol: self.protocol,
        }
    }
}

impl From<&HttpChannel> for PairedChannel {
    fn from(channel: &HttpChannel) -> Self {
        Self {
            host: channel.host.clone(),
            port: channel.port,
            protocol: channel.protocol,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Eq, PartialEq, Serialize)]
pub struct PairedDevice {
    pub alias: String,
    pub channels: Vec<PairedChannel>,
}

#[derive(Serialize, Deserialize)]
struct PairedDevicesFile {
    version: u32,
    devices: BTreeMap<String, PairedDevice>,
}

pub struct PairedDevices {
    path: PathBuf,
    devices: BTreeMap<String, PairedDevice>,
}

impl PairedDevices {
    pub fn load(dir: &Path) -> Result<Self> {
        ensure_private_dir(dir)?;
        let path = dir.join(PAIRED_FILE);
        let devices = match std::fs::read_to_string(&path) {
            Ok(text) => {
                #[derive(Deserialize)]
                struct Version {
                    version: u32,
                }
                let context = || format!("invalid paired devices file: {}", path.display());
                let Version { version } = serde_json::from_str(&text).with_context(context)?;
                if version != PAIRED_DEVICES_VERSION {
                    anyhow::bail!(
                        "{} has version {version}, but this build supports only {PAIRED_DEVICES_VERSION}",
                        path.display()
                    );
                }
                serde_json::from_str::<PairedDevicesFile>(&text)
                    .with_context(context)?
                    .devices
            }
            Err(error) if error.kind() == ErrorKind::NotFound => BTreeMap::new(),
            Err(error) => return Err(error).context(format!("could not read {}", path.display())),
        };
        Ok(Self { path, devices })
    }

    pub fn contains(&self, fingerprint: &str) -> bool {
        self.devices.contains_key(fingerprint)
    }

    pub fn get(&self, fingerprint: &str) -> Option<&PairedDevice> {
        self.devices.get(fingerprint)
    }

    pub fn len(&self) -> usize {
        self.devices.len()
    }

    pub fn is_empty(&self) -> bool {
        self.devices.is_empty()
    }

    pub fn insert(
        &mut self,
        fingerprint: String,
        alias: String,
        channels: Vec<PairedChannel>,
    ) -> Result<()> {
        self.devices
            .insert(fingerprint, PairedDevice { alias, channels });
        self.save()
    }

    pub fn update(
        &mut self,
        fingerprint: &str,
        alias: &str,
        channels: Vec<PairedChannel>,
    ) -> Result<()> {
        let Some(device) = self.devices.get_mut(fingerprint) else {
            return Ok(());
        };
        if device.alias == alias && device.channels == channels {
            return Ok(());
        }
        device.alias = alias.to_string();
        device.channels = channels;
        self.save()
    }

    pub fn remove(&mut self, fingerprint: &str) -> Result<bool> {
        match self.devices.remove(fingerprint) {
            Some(_) => {
                self.save()?;
                Ok(true)
            }
            None => Ok(false),
        }
    }

    pub fn iter(&self) -> impl Iterator<Item = (&String, &PairedDevice)> {
        self.devices.iter()
    }

    pub fn known_http_channels(&self) -> Vec<HttpChannel> {
        self.devices
            .values()
            .flat_map(|device| device.channels.iter().map(PairedChannel::http_channel))
            .collect()
    }

    fn save(&self) -> Result<()> {
        let parent = self.path.parent().unwrap_or_else(|| Path::new("."));
        ensure_private_dir(parent)?;
        let temp = parent.join(format!(".paired-v2.json.{}.tmp", std::process::id()));
        let contents = serde_json::to_string_pretty(&PairedDevicesFile {
            version: PAIRED_DEVICES_VERSION,
            devices: self.devices.clone(),
        })?;
        let result = (|| -> std::io::Result<()> {
            use std::io::Write;
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp)?;
            file.write_all(contents.as_bytes())?;
            file.sync_all()?;
            std::fs::rename(&temp, &self.path)
        })();
        let _ = std::fs::remove_file(&temp);
        result.with_context(|| format!("could not write {}", self.path.display()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp_dir() -> tempfile::TempDir {
        tempfile::tempdir().unwrap()
    }

    fn channel(host: &str) -> PairedChannel {
        PairedChannel {
            host: host.to_string(),
            port: 53317,
            protocol: ProtocolType::Https,
        }
    }

    #[test]
    fn records_round_trip() {
        let dir = temp_dir();
        let mut paired = PairedDevices::load(dir.path()).unwrap();
        assert!(paired.is_empty());
        paired
            .insert(
                "FP".to_string(),
                "Phone".to_string(),
                vec![channel("192.168.1.2")],
            )
            .unwrap();

        let reloaded = PairedDevices::load(dir.path()).unwrap();
        assert!(reloaded.contains("FP"));
        assert_eq!(reloaded.get("FP").unwrap().alias, "Phone");
        assert_eq!(reloaded.known_http_channels().len(), 1);
        use std::os::unix::fs::PermissionsExt;
        assert_eq!(
            std::fs::metadata(dir.path().join(PAIRED_FILE))
                .unwrap()
                .permissions()
                .mode()
                & 0o777,
            0o600
        );
    }

    #[test]
    fn remove_and_update_persist() {
        let dir = temp_dir();
        let mut paired = PairedDevices::load(dir.path()).unwrap();
        paired
            .insert(
                "FP".to_string(),
                "Phone".to_string(),
                vec![channel("10.0.0.2")],
            )
            .unwrap();
        paired
            .update("FP", "Renamed", vec![channel("10.0.0.3")])
            .unwrap();
        assert_eq!(
            PairedDevices::load(dir.path())
                .unwrap()
                .get("FP")
                .unwrap()
                .alias,
            "Renamed"
        );
        assert!(paired.remove("FP").unwrap());
        assert!(PairedDevices::load(dir.path()).unwrap().is_empty());
        assert!(!paired.remove("FP").unwrap());
    }

    #[test]
    fn future_versions_are_rejected() {
        let dir = temp_dir();
        std::fs::write(
            dir.path().join(PAIRED_FILE),
            r#"{"version":99,"devices":{}}"#,
        )
        .unwrap();
        assert!(PairedDevices::load(dir.path()).is_err());
    }
}
