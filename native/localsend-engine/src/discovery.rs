//! Adapter around the pinned core's multicast discovery.
//!
//! The core owns the discovery store and the multicast sockets; this module
//! projects its observations into sanitized, versioned engine events, adds
//! expiry on top (the core store never forgets a device), and provides the
//! explicit manual IP/port fallback for networks where multicast does not
//! work.

use std::collections::HashMap;
use std::net::IpAddr;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use localsend::discovery::{
    self, DeviceChannel, DeviceIdentity, DiscoveredDevice, DiscoveryConfig, DiscoveryEvent,
    DiscoveryHandle, HttpChannel, StatefulDevice, DEFAULT_DISCOVERY_TIMEOUT,
};
use localsend::http::dto_v2::RegisterDtoV2;
use localsend::http::server::PeerIp;
use localsend::model::discovery::{DeviceType, ProtocolType};
use localsend::multicast::{DEFAULT_MULTICAST_GROUP, DEFAULT_MULTICAST_GROUP_V6};
use localsend::util::error::ErrorChain;
use localsend::util::interface::InterfaceFilter;
use serde::Serialize;
use tokio::sync::{mpsc, oneshot};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

use crate::config::LocalSendSettings;
use crate::events::{emit, EngineEvent, EventSink};
use crate::identity::LocalSendIdentity;

const DISCOVERY_EVENT_CHANNEL: usize = 64;

/// One reachable address of a device.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelView {
    pub host: String,
    pub port: u16,
    /// `https` or `http` as claimed by the peer.
    pub protocol: String,
    /// `reachable`, `untested` or `failed`.
    pub outbound: String,
    /// Whether the peer reached this device from this address.
    pub inbound: bool,
}

/// Sanitized device information sent over the engine IPC.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceView {
    pub fingerprint: String,
    pub alias: String,
    pub version: String,
    pub device_model: Option<String>,
    pub device_type: Option<String>,
    pub download: bool,
    /// Only true when the core proved the fingerprint over HTTPS.
    pub verified: bool,
    /// Whether at least one HTTPS channel is known.
    pub transferable: bool,
    pub channels: Vec<ChannelView>,
    pub last_seen_epoch_ms: u64,
    pub source: String,
}

/// A device heard announcing itself but never confirmed. Diagnostics only:
/// announcements are unauthenticated, so these are not transfer targets.
#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UnconfirmedView {
    pub fingerprint: String,
    pub alias: String,
    pub channels: Vec<ChannelView>,
}

struct Observation {
    last_seen: Instant,
    last_seen_epoch_ms: u64,
    source: &'static str,
}

pub struct DiscoveryService {
    handle: Arc<DiscoveryHandle>,
    stop_tx: Mutex<Option<oneshot::Sender<()>>>,
    stop: CancellationToken,
    observations: Arc<Mutex<HashMap<String, Observation>>>,
    multicast_error: Arc<Mutex<Option<String>>>,
    tasks: Mutex<Vec<JoinHandle<()>>>,
    expiry: Duration,
}

impl DiscoveryService {
    pub async fn start(
        identity: &LocalSendIdentity,
        settings: &LocalSendSettings,
        http_port: u16,
        events: EventSink,
    ) -> Result<Self> {
        let (event_tx, mut event_rx) = mpsc::channel::<DiscoveryEvent>(DISCOVERY_EVENT_CHANNEL);
        let (stop_tx, stop_rx) = oneshot::channel::<()>();
        let handle = Arc::new(
            discovery::start(
                DiscoveryConfig {
                    group: DEFAULT_MULTICAST_GROUP,
                    group_v6: Some(DEFAULT_MULTICAST_GROUP_V6),
                    port: settings.multicast_port,
                    interface_filter: InterfaceFilter::default(),
                    device: identity.multicast_device(&settings.alias, http_port),
                    identity: DeviceIdentity {
                        cert_pem: identity.cert_pem().to_string(),
                        private_key_pem: identity.key_pem().to_string(),
                    },
                    timeout: DEFAULT_DISCOVERY_TIMEOUT,
                    event_tx: Some(event_tx),
                },
                stop_rx,
            )
            .await,
        );

        let multicast_error = handle.multicast_error().map(|error| format!("{error:#}"));
        if let Some(error) = &multicast_error {
            tracing::warn!(%error, "multicast discovery unavailable; manual discovery still works");
        }

        let observations: Arc<Mutex<HashMap<String, Observation>>> =
            Arc::new(Mutex::new(HashMap::new()));
        let multicast_error = Arc::new(Mutex::new(multicast_error));
        let stop = CancellationToken::new();
        let mut tasks = Vec::new();

        // Consume core discovery events: record freshness and project them.
        tasks.push(tokio::spawn({
            let handle = handle.clone();
            let observations = observations.clone();
            let multicast_error = multicast_error.clone();
            let events = events.clone();
            async move {
                while let Some(event) = event_rx.recv().await {
                    match event {
                        DiscoveryEvent::Discovered { device } => {
                            record(&observations, &device.fingerprint, "multicast");
                            let view = view_of(&handle, &observations, &device.fingerprint);
                            if let Some(view) = view {
                                emit(
                                    &events,
                                    EngineEvent::new("localsend.device.discovered", view),
                                );
                            }
                        }
                        DiscoveryEvent::Updated { device } => {
                            record(&observations, &device.fingerprint, "multicast");
                            let view = view_of(&handle, &observations, &device.fingerprint);
                            if let Some(view) = view {
                                emit(&events, EngineEvent::new("localsend.device.updated", view));
                            }
                        }
                        DiscoveryEvent::Unreachable { device, error } => {
                            tracing::debug!(
                                alias = %device.alias,
                                %error,
                                "device announced itself but could not be reached"
                            );
                        }
                        DiscoveryEvent::MulticastFailed => {
                            *multicast_error.lock().unwrap() =
                                Some("multicast sockets failed".to_string());
                            emit(
                                &events,
                                EngineEvent::new(
                                    "localsend.status",
                                    serde_json::json!({ "multicastError": "multicast sockets failed" }),
                                ),
                            );
                        }
                    }
                }
            }
        }));

        // Expire stale observations: the core store keeps devices forever.
        tasks.push(tokio::spawn({
            let observations = observations.clone();
            let events = events.clone();
            let stop = stop.clone();
            let expiry = settings.device_expiry;
            let tick = Duration::from_secs(15).min(expiry.max(Duration::from_millis(100)));
            async move {
                let mut interval = tokio::time::interval(tick);
                interval.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
                loop {
                    tokio::select! {
                        _ = stop.cancelled() => break,
                        _ = interval.tick() => {
                            let expired: Vec<String> = {
                                let mut observations = observations.lock().unwrap();
                                let now = Instant::now();
                                let expired: Vec<String> = observations
                                    .iter()
                                    .filter(|(_, observation)| now.duration_since(observation.last_seen) > expiry)
                                    .map(|(fingerprint, _)| fingerprint.clone())
                                    .collect();
                                for fingerprint in &expired {
                                    observations.remove(fingerprint);
                                }
                                expired
                            };
                            for fingerprint in expired {
                                emit(
                                    &events,
                                    EngineEvent::new(
                                        "localsend.device.expired",
                                        serde_json::json!({ "fingerprint": fingerprint }),
                                    ),
                                );
                            }
                        }
                    }
                }
            }
        }));

        // Announce once at startup; peers answer with register requests.
        tasks.push(tokio::spawn({
            let handle = handle.clone();
            async move { handle.announce().await }
        }));

        Ok(Self {
            handle,
            stop_tx: Mutex::new(Some(stop_tx)),
            stop,
            observations,
            multicast_error,
            tasks: Mutex::new(tasks),
            expiry: settings.device_expiry,
        })
    }

    pub fn handle(&self) -> &Arc<DiscoveryHandle> {
        &self.handle
    }

    pub fn multicast_error(&self) -> Option<String> {
        self.multicast_error.lock().unwrap().clone()
    }

    /// Confirmed devices that are still fresh, in the core's observation order.
    pub fn devices(&self) -> Vec<DeviceView> {
        self.fresh(|observations, stored| {
            observations
                .get(&stored.device.fingerprint)
                .map(|observation| view(stored, observation))
        })
    }

    /// Devices that announced themselves but were never confirmed.
    pub fn unconfirmed(&self) -> Vec<UnconfirmedView> {
        let observations = self.observations.lock().unwrap();
        let now = Instant::now();
        self.handle
            .unconfirmed_devices()
            .into_iter()
            .filter(|stored| {
                observations
                    .get(&stored.device.fingerprint)
                    .is_none_or(|observation| {
                        now.duration_since(observation.last_seen) <= self.expiry
                    })
            })
            .map(|stored| UnconfirmedView {
                fingerprint: stored.device.fingerprint.clone(),
                alias: sanitize_display(&stored.device.alias),
                channels: channels(&stored),
            })
            .collect()
    }

    fn fresh<T>(
        &self,
        build: impl Fn(&HashMap<String, Observation>, &StatefulDevice) -> Option<T>,
    ) -> Vec<T> {
        let mut observations = self.observations.lock().unwrap();
        let now = Instant::now();
        let now_epoch = epoch_ms();
        let mut result = Vec::new();
        for stored in self.handle.devices() {
            let fingerprint = stored.device.fingerprint.clone();
            let observation = observations.entry(fingerprint).or_insert(Observation {
                last_seen: now,
                last_seen_epoch_ms: now_epoch,
                source: "unknown",
            });
            if now.duration_since(observation.last_seen) > self.expiry {
                continue;
            }
            if let Some(view) = build(&observations, &stored) {
                result.push(view);
            }
        }
        result
    }

    /// The confirmed device with this fingerprint, if still fresh.
    pub fn device_by_fingerprint(&self, fingerprint: &str) -> Option<StatefulDevice> {
        let observations = self.observations.lock().unwrap();
        let observation = observations.get(fingerprint)?;
        if observation.last_seen.elapsed() > self.expiry {
            return None;
        }
        self.handle.device_by_fingerprint(fingerprint)
    }

    /// The device view with this fingerprint, if still fresh.
    pub fn view_by_fingerprint(&self, fingerprint: &str) -> Option<DeviceView> {
        let observations = self.observations.lock().unwrap();
        let stored = self.handle.device_by_fingerprint(fingerprint)?;
        let observation = observations.get(fingerprint)?;
        if observation.last_seen.elapsed() > self.expiry {
            return None;
        }
        Some(view(&stored, observation))
    }

    /// The best HTTPS channel of a stored device, if any.
    pub fn https_channel(stored: &StatefulDevice) -> Option<HttpChannel> {
        stored
            .get_ranked_channels()
            .into_iter()
            .filter_map(|channel| channel.http())
            .find(|channel| channel.protocol == ProtocolType::Https)
            .cloned()
    }

    /// Validates a manual LAN target. Only private, link-local, unique-local
    /// or loopback addresses are accepted; public destinations are refused.
    pub fn validate_manual_address(host: &str, port: u16) -> Result<(), String> {
        if port == 0 {
            return Err("port must be greater than zero".to_string());
        }
        let address: IpAddr = host
            .parse()
            .map_err(|_| format!("{host:?} is not an IP address"))?;
        if !is_local_lan_address(address) {
            return Err(format!(
                "{address} is not a private, link-local or unique-local address"
            ));
        }
        Ok(())
    }

    /// Explicit outgoing fallback: probes one LAN address and returns the
    /// device it found. This is an outgoing connection only; it does not make
    /// inbound discovery work.
    pub async fn discover_manual(&self, host: &str, port: u16) -> Result<DeviceView, String> {
        Self::validate_manual_address(host, port)?;
        let stored = self
            .handle
            .discover(host, port, ProtocolType::Https)
            .await
            .map_err(|error| ErrorChain(&error).to_string())?
            .ok_or_else(|| "the target answered with this device's own fingerprint".to_string())?;
        {
            let mut observations = self.observations.lock().unwrap();
            let entry = observations
                .entry(stored.device.fingerprint.clone())
                .or_insert(Observation {
                    last_seen: Instant::now(),
                    last_seen_epoch_ms: epoch_ms(),
                    source: "manual",
                });
            entry.last_seen = Instant::now();
            entry.last_seen_epoch_ms = epoch_ms();
            entry.source = "manual";
            Ok(view(&stored, entry))
        }
    }

    /// Announces this device and probes known paired channels in the
    /// background.
    pub fn refresh(&self, known_channels: Vec<HttpChannel>) {
        let handle = self.handle.clone();
        tokio::spawn(async move {
            handle.announce().await;
            match handle.discover_known_http_channels(known_channels).await {
                Ok(found) => tracing::debug!(count = found.len(), "known channels refreshed"),
                Err(error) => tracing::debug!(%error, "known channel refresh failed"),
            }
        });
    }

    /// Feeds a peer that reached this device's server into the core store.
    /// Only call this for TLS-verified peers: the fingerprint must come from
    /// the verified certificate, never from request JSON.
    pub async fn observe_inbound(
        &self,
        ip: PeerIp,
        verified_fingerprint: &str,
        info: &RegisterDtoV2,
    ) -> bool {
        let device = DiscoveredDevice {
            alias: info.alias.clone(),
            version: info.version.clone(),
            device_model: info.device_model.clone(),
            device_type: info.device_type.clone(),
            fingerprint: verified_fingerprint.to_string(),
            channel: DeviceChannel::Http(HttpChannel {
                host: ip.to_string(),
                port: info.port,
                protocol: info.protocol,
            }),
            download: info.download,
        };
        let is_new = self.handle.observe_inbound(device).await;
        {
            let mut observations = self.observations.lock().unwrap();
            observations.insert(
                verified_fingerprint.to_string(),
                Observation {
                    last_seen: Instant::now(),
                    last_seen_epoch_ms: epoch_ms(),
                    source: "inbound",
                },
            );
        }
        is_new
    }

    pub fn report_outbound(
        &self,
        fingerprint: &str,
        channel: DeviceChannel,
        result: Result<(), String>,
    ) -> bool {
        let reported = self.handle.report_outbound(fingerprint, channel, result);
        if reported {
            if let Some(observation) = self.observations.lock().unwrap().get_mut(fingerprint) {
                observation.last_seen = Instant::now();
                observation.last_seen_epoch_ms = epoch_ms();
            }
        }
        reported
    }

    /// A server that is down must not be advertised as reachable.
    pub fn set_answering(&self, answer: bool) {
        self.handle.set_answer_announcements(answer);
    }

    pub async fn shutdown(&self) {
        self.stop.cancel();
        if let Some(stop_tx) = self.stop_tx.lock().unwrap().take() {
            let _ = stop_tx.send(());
        }
        let _ = tokio::time::timeout(Duration::from_secs(2), self.handle.wait_stopped()).await;
        let tasks: Vec<JoinHandle<()>> = std::mem::take(&mut *self.tasks.lock().unwrap());
        for task in tasks {
            task.abort();
        }
    }
}

fn record(
    observations: &Mutex<HashMap<String, Observation>>,
    fingerprint: &str,
    source: &'static str,
) {
    let mut observations = observations.lock().unwrap();
    let entry = observations
        .entry(fingerprint.to_string())
        .or_insert(Observation {
            last_seen: Instant::now(),
            last_seen_epoch_ms: epoch_ms(),
            source,
        });
    entry.last_seen = Instant::now();
    entry.last_seen_epoch_ms = epoch_ms();
    if source != "multicast" {
        entry.source = source;
    }
}

fn view_of(
    handle: &DiscoveryHandle,
    observations: &Mutex<HashMap<String, Observation>>,
    fingerprint: &str,
) -> Option<DeviceView> {
    let stored = handle.device_by_fingerprint(fingerprint)?;
    let observations = observations.lock().unwrap();
    let observation = observations.get(fingerprint)?;
    Some(view(&stored, observation))
}

fn view(stored: &StatefulDevice, observation: &Observation) -> DeviceView {
    let channels = channels(stored);
    DeviceView {
        fingerprint: stored.device.fingerprint.clone(),
        alias: sanitize_display(&stored.device.alias),
        version: stored.device.version.clone(),
        device_model: stored.device.device_model.as_deref().map(sanitize_display),
        device_type: stored.device.device_type.as_ref().map(device_type_name),
        download: stored.device.download,
        verified: stored.verified,
        transferable: channels
            .iter()
            .any(|channel| channel.protocol == ProtocolType::Https.as_str()),
        channels,
        last_seen_epoch_ms: observation.last_seen_epoch_ms,
        source: observation.source.to_string(),
    }
}

fn channels(stored: &StatefulDevice) -> Vec<ChannelView> {
    stored
        .get_ranked_channels()
        .into_iter()
        .filter_map(|channel| {
            let http = channel.http()?;
            let state = stored.channels.get(channel)?;
            Some(ChannelView {
                host: http.host.clone(),
                port: http.port,
                protocol: http.protocol.as_str().to_string(),
                outbound: match state.outbound {
                    localsend::discovery::Outbound::Reachable(_) => "reachable",
                    localsend::discovery::Outbound::Untested => "untested",
                    localsend::discovery::Outbound::Failed(_) => "failed",
                }
                .to_string(),
                inbound: state.inbound.is_some(),
            })
        })
        .collect()
}

fn device_type_name(device_type: &DeviceType) -> String {
    match device_type {
        DeviceType::Mobile => "mobile",
        DeviceType::Desktop => "desktop",
        DeviceType::Web => "web",
        DeviceType::Headless => "headless",
        DeviceType::Server => "server",
    }
    .to_string()
}

/// Strips control characters and caps the length of a peer-supplied display
/// string.
pub fn sanitize_display(value: &str) -> String {
    let cleaned: String = value
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let trimmed = cleaned.trim();
    let mut result: String = trimmed.chars().take(128).collect();
    if trimmed.chars().count() > 128 {
        result.push('…');
    }
    if result.is_empty() {
        "Unknown device".to_string()
    } else {
        result
    }
}

pub fn is_local_lan_address(address: IpAddr) -> bool {
    match address {
        IpAddr::V4(address) => {
            address.is_private() || address.is_loopback() || address.is_link_local()
        }
        IpAddr::V6(address) => {
            address.is_loopback()
                || address.is_unique_local()
                || address.is_unicast_link_local()
                || address.to_ipv4_mapped().is_some_and(|address| {
                    address.is_private() || address.is_loopback() || address.is_link_local()
                })
        }
    }
}

fn epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn manual_targets_must_be_lan_addresses() {
        for host in [
            "192.168.1.10",
            "10.0.0.5",
            "172.16.0.2",
            "127.0.0.1",
            "fe80::1",
            "fd00::1",
        ] {
            assert!(
                DiscoveryService::validate_manual_address(host, 53317).is_ok(),
                "{host}"
            );
        }
        for host in ["8.8.8.8", "1.1.1.1", "2001:db8::1", "example.com", ""] {
            assert!(
                DiscoveryService::validate_manual_address(host, 53317).is_err(),
                "{host}"
            );
        }
        assert!(DiscoveryService::validate_manual_address("192.168.1.10", 0).is_err());
    }

    #[test]
    fn display_names_are_sanitized() {
        assert_eq!(sanitize_display("Phone\nName"), "Phone Name");
        assert_eq!(sanitize_display("\u{7}"), "Unknown device");
        assert_eq!(sanitize_display("  "), "Unknown device");
        let long = "a".repeat(200);
        let sanitized = sanitize_display(&long);
        assert_eq!(sanitized.chars().count(), 129);
        assert!(sanitized.ends_with('…'));
    }
}
