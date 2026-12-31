//! Persistent memory of phones this desktop has seen or connected to.
//!
//! The daemon is the single owner of this state. It stores only non-sensitive
//! metadata (did, name, IP, port, account hash, last seen time, last connected
//! time) so a phone that stopped advertising over mDNS while its screen is off
//! can still be listed and explicitly connected later. Keys, tokens and
//! pairing material never appear here.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Serialize};

/// Maximum number of remembered devices; oldest entries are dropped first.
pub const MAX_KNOWN_DEVICES: usize = 32;

const FILE_VERSION: u32 = 1;

/// One remembered phone record as stored on disk.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct KnownDevice {
    /// Short device id from the mDNS instance name.
    pub did: String,
    /// Advertised model name; falls back to the did.
    pub name: String,
    /// Last observed IPv4 address.
    pub ip: String,
    /// Last observed link port.
    pub port: u16,
    /// Four uppercase hex chars when the phone advertised an account hash.
    #[serde(default)]
    pub account_hash: Option<String>,
    /// Wall-clock milliseconds of the last discovery or explicit connection.
    pub last_seen_ms: u64,
    /// Wall-clock milliseconds of the last successful explicit connection;
    /// `None` for phones only discovered but never connected. Absent in
    /// files written before this field existed, hence the serde default.
    #[serde(default)]
    pub last_connected_ms: Option<u64>,
}

#[derive(Debug, Serialize, Deserialize)]
struct KnownFile {
    version: u32,
    devices: Vec<KnownDevice>,
}

/// Thread-safe owner of the remembered device list and its JSON file.
pub struct KnownDevices {
    path: PathBuf,
    devices: Mutex<Vec<KnownDevice>>,
}

impl KnownDevices {
    /// Loads the remembered devices from `path`; missing or corrupt files
    /// start empty so the daemon keeps serving devices normally.
    #[must_use]
    pub fn load(path: PathBuf) -> Self {
        let devices = fs::read_to_string(&path)
            .ok()
            .and_then(|text| parse_known_file(&text))
            .unwrap_or_default();
        Self {
            path,
            devices: Mutex::new(devices),
        }
    }

    /// Returns a copy of the remembered devices, most recently used first.
    #[must_use]
    pub fn snapshot(&self) -> Vec<KnownDevice> {
        self.devices.lock().expect("known devices mutex").clone()
    }

    /// Inserts or updates `device`. Metadata changes and `touch` always
    /// persist; an unchanged periodic discovery only updates memory order
    /// without rewriting the file.
    ///
    /// Returns whether the file was persisted.
    pub fn upsert(&self, device: KnownDevice, touch: bool) -> bool {
        let Some(device) = sanitize(device) else {
            return false;
        };
        let mut guard = self.devices.lock().expect("known devices mutex");
        let mut persist = false;
        if let Some(existing) = guard.iter_mut().find(|entry| entry.did == device.did) {
            let metadata_changed = existing.name != device.name
                || existing.ip != device.ip
                || existing.port != device.port
                || existing.account_hash != device.account_hash;
            if metadata_changed {
                // 元数据整体替换时保留旧记录的最近连接时间：mDNS 地址/名称
                // 变化不能把「上次连接过」抹掉；显式连接记录自带新时间则用新值。
                let last_connected_ms = device.last_connected_ms.or(existing.last_connected_ms);
                *existing = device;
                existing.last_connected_ms = last_connected_ms;
                persist = true;
            } else if touch {
                existing.last_seen_ms = device.last_seen_ms;
                if device.last_connected_ms.is_some() {
                    existing.last_connected_ms = device.last_connected_ms;
                }
                persist = true;
            }
        } else {
            guard.push(device);
            persist = true;
        }
        if !persist {
            return false;
        }
        sort_and_truncate(&mut guard);
        let snapshot = guard.clone();
        drop(guard);
        save(&self.path, &snapshot).is_ok()
    }
}

fn parse_known_file(text: &str) -> Option<Vec<KnownDevice>> {
    let file: KnownFile = serde_json::from_str(text).ok()?;
    if file.version != FILE_VERSION {
        return None;
    }
    let mut devices: Vec<KnownDevice> = Vec::new();
    for device in file.devices.into_iter().filter_map(sanitize) {
        if let Some(existing) = devices.iter_mut().find(|entry| entry.did == device.did) {
            if device.last_seen_ms > existing.last_seen_ms {
                let last_connected_ms = device.last_connected_ms.or(existing.last_connected_ms);
                *existing = device;
                existing.last_connected_ms = last_connected_ms;
            } else if existing.last_connected_ms.is_none() {
                existing.last_connected_ms = device.last_connected_ms;
            }
        } else {
            devices.push(device);
        }
    }
    sort_and_truncate(&mut devices);
    Some(devices)
}

fn sanitize(mut device: KnownDevice) -> Option<KnownDevice> {
    if device.did.trim().is_empty()
        || device.port == 0
        || device.ip.parse::<std::net::IpAddr>().is_err()
    {
        return None;
    }
    if device.name.trim().is_empty() {
        device.name = device.did.clone();
    }
    device.account_hash = device.account_hash.and_then(|hash| {
        let hash = hash.trim();
        if hash.len() == 4 && hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            Some(hash.to_ascii_uppercase())
        } else {
            None
        }
    });
    Some(device)
}

fn sort_and_truncate(devices: &mut Vec<KnownDevice>) {
    devices.sort_by(|left, right| right.last_seen_ms.cmp(&left.last_seen_ms));
    devices.truncate(MAX_KNOWN_DEVICES);
}

fn save(path: &Path, devices: &[KnownDevice]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let payload = KnownFile {
        version: FILE_VERSION,
        devices: devices.to_vec(),
    };
    let bytes = serde_json::to_vec(&payload).map_err(|error| error.to_string())?;
    let temp = path.with_extension(format!("json.tmp-{}", std::process::id()));
    fs::write(&temp, bytes).map_err(|error| error.to_string())?;
    if let Err(error) = fs::rename(&temp, path) {
        let _ = fs::remove_file(&temp);
        return Err(error.to_string());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU64, Ordering};

    fn temp_path(label: &str) -> PathBuf {
        static COUNTER: AtomicU64 = AtomicU64::new(0);
        let dir = std::env::temp_dir().join(format!(
            "ycode-known-devices-{label}-{}-{}",
            std::process::id(),
            COUNTER.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        dir.join("known-devices.json")
    }

    fn device(did: &str, name: &str, ip: &str, port: u16, seen: u64) -> KnownDevice {
        KnownDevice {
            did: did.to_owned(),
            name: name.to_owned(),
            ip: ip.to_owned(),
            port,
            account_hash: Some("a1b2".to_owned()),
            last_seen_ms: seen,
            last_connected_ms: None,
        }
    }

    #[test]
    fn remembers_devices_and_dedupes_by_did() {
        let path = temp_path("roundtrip");
        let store = KnownDevices::load(path.clone());
        assert!(store.upsert(device("did-a", "Xiaomi 15", "192.168.1.2", 7788, 10), false));
        assert!(store.upsert(device("did-a", "Xiaomi 15", "192.168.1.9", 7788, 20), false));
        let snapshot = store.snapshot();
        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0].ip, "192.168.1.9");
        assert_eq!(snapshot[0].last_seen_ms, 20);
        assert_eq!(snapshot[0].account_hash.as_deref(), Some("A1B2"));

        let reloaded = KnownDevices::load(path.clone());
        assert_eq!(reloaded.snapshot(), snapshot);
        let _ = fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn cap_is_enforced_and_oldest_entries_are_dropped() {
        let path = temp_path("cap");
        let store = KnownDevices::load(path.clone());
        for index in 0..(MAX_KNOWN_DEVICES + 5) {
            let seen = u64::try_from(index).unwrap_or(0) + 1;
            assert!(store.upsert(
                device(
                    &format!("did-{index}"),
                    "Phone",
                    "192.168.1.2",
                    7788,
                    seen
                ),
                false
            ));
        }
        let snapshot = store.snapshot();
        assert_eq!(snapshot.len(), MAX_KNOWN_DEVICES);
        assert_eq!(snapshot[0].last_seen_ms, u64::try_from(MAX_KNOWN_DEVICES + 5).unwrap_or(0));
        let _ = fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn corrupt_files_and_invalid_entries_are_ignored() {
        let path = temp_path("corrupt");
        fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        fs::write(&path, b"not json").expect("write");
        assert!(KnownDevices::load(path.clone()).snapshot().is_empty());

        let payload = serde_json::json!({
            "version": 1,
            "devices": [
                {"did": "good", "name": "Good", "ip": "192.168.1.3", "port": 7788, "account_hash": "zzzz", "last_seen_ms": 5},
                {"did": "", "name": "Bad", "ip": "192.168.1.3", "port": 7788, "last_seen_ms": 6},
                {"did": "bad-ip", "name": "Bad", "ip": "not-an-ip", "port": 7788, "last_seen_ms": 7},
                {"did": "bad-port", "name": "Bad", "ip": "192.168.1.4", "port": 0, "last_seen_ms": 8}
            ]
        });
        fs::write(&path, serde_json::to_vec(&payload).expect("json")).expect("write");
        let snapshot = KnownDevices::load(path.clone()).snapshot();
        assert_eq!(snapshot.len(), 1);
        assert_eq!(snapshot[0].did, "good");
        assert_eq!(snapshot[0].account_hash, None);
        // 旧版文件没有 last_connected_ms 字段：按从未连接兼容。
        assert_eq!(snapshot[0].last_connected_ms, None);
        let _ = fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn unchanged_periodic_discovery_does_not_rewrite_the_file() {
        let path = temp_path("touch");
        let store = KnownDevices::load(path.clone());
        assert!(store.upsert(device("did-a", "Phone", "192.168.1.2", 7788, 10), false));
        let first = fs::read(&path).expect("file");
        assert!(!store.upsert(device("did-a", "Phone", "192.168.1.2", 7788, 11), false));
        assert_eq!(fs::read(&path).expect("file"), first);
        assert!(store.upsert(device("did-a", "Phone", "192.168.1.2", 7788, 12), true));
        assert_eq!(store.snapshot()[0].last_seen_ms, 12);
        let _ = fs::remove_dir_all(path.parent().expect("parent"));
    }

    #[test]
    fn explicit_connects_stamp_last_connected_and_survive_rewrites() {
        let path = temp_path("last-connected");
        let store = KnownDevices::load(path.clone());
        assert!(store.upsert(device("did-a", "Phone", "192.168.1.2", 7788, 10), false));
        // 只发现、从未显式连接：没有最近连接时间。
        assert_eq!(store.snapshot()[0].last_connected_ms, None);

        // 显式连接成功：记录最近连接时间并落盘。
        let mut connected = device("did-a", "Phone", "192.168.1.2", 7788, 30);
        connected.last_connected_ms = Some(30);
        assert!(store.upsert(connected, true));
        assert_eq!(store.snapshot()[0].last_connected_ms, Some(30));

        // 之后 mDNS 发现换 IP（元数据变化）不抹掉最近连接时间。
        assert!(store.upsert(device("did-a", "Phone", "192.168.1.9", 7788, 40), false));
        let snapshot = store.snapshot();
        assert_eq!(snapshot[0].ip, "192.168.1.9");
        assert_eq!(snapshot[0].last_connected_ms, Some(30));

        // 重启后从文件恢复。
        let reloaded = KnownDevices::load(path.clone());
        assert_eq!(reloaded.snapshot()[0].last_connected_ms, Some(30));
        let _ = fs::remove_dir_all(path.parent().expect("parent"));
    }
}
