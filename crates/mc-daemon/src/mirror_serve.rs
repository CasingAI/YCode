//! Resident phone-mirror service for `YCode` (`mcl mirror-serve`).
//!
//! The GUI keeps its decoded mirror pipeline private, so a headless consumer
//! (the `YCode` host) has no way to see the phone. This module runs the same
//! [`MirrorController`] session without a window and exposes two loopback
//! endpoints under the mcl config directory:
//!
//! - a **stream endpoint** that pushes the phone's already-encoded H.264/HEVC
//!   Annex-B access units to any local watcher. The daemon never decodes or
//!   re-encodes: the phone encodes once, and every viewer (desktop renderer
//!   via `WebCodecs`, remote browser via the `YCode` remote-control tunnel)
//!   decodes on its own.
//! - a **control endpoint** that accepts one-line JSON commands (inject taps
//!   and swipes, dump the current GOP for screenshots, start an app, ask for
//!   an IDR), using the same token-file transport idea as [`crate::control`].
//!
//! The video ring only ever holds the current GOP, so a consumer that joins
//! late (or falls far behind) simply resumes at the newest IDR.

use std::collections::VecDeque;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

use serde_json::{Value, json};
use mc_discovery::browser::Browser;
use mc_mirror::ts_demux::VideoAccessUnit;

use crate::native_mirror::{
    MirrorController, MirrorInputCommand, MirrorOptions, MirrorStateEvent, PhoneApp, query_recent,
};

/// How long a control client waits for an answer.
pub const CONTROL_TIMEOUT: Duration = Duration::from_secs(15);

/// One decoded control request plus the channel its answer travels back on.
type ControlRequest = (Result<MirrorCommand, String>, mpsc::Sender<Value>);

/// Upper bound for the current-GOP ring. A full 1080x2400 GOP at high
/// bitrate is a few megabytes; the headroom rides out bursty IDRs.
const RING_MAX_BYTES: usize = 12 * 1024 * 1024;

/// Touch interpolation step budget for synthesized swipes: at most this many
/// `Move` events between down and up, so a 5-second swipe does not enqueue
/// thousands of frames.
const SWIPE_MAX_STEPS: usize = 64;

/// One access unit stored by the daemon, with the metadata a stream consumer
/// needs to hand it to a decoder.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AuFrame {
    /// Monotonic daemon-side sequence number; gaps mean the consumer missed
    /// a discarded range and should resync at the next IDR.
    pub seq: u64,
    /// `true` for H.264, `false` for HEVC.
    pub is_h264: bool,
    /// Independently decodable picture.
    pub keyframe: bool,
    /// Annex-B NAL byte stream.
    pub data: Vec<u8>,
}

/// Ring of the current GOP. An arriving IDR discards everything before it, so
/// the buffer always starts at an independently decodable picture.
#[derive(Debug)]
pub struct AuRingBuffer {
    entries: VecDeque<AuFrame>,
    bytes: usize,
    max_bytes: usize,
    next_seq: u64,
}

impl AuRingBuffer {
    /// Creates a ring capped at `max_bytes` of Annex-B payload.
    #[must_use]
    pub fn new(max_bytes: usize) -> Self {
        Self {
            entries: VecDeque::new(),
            bytes: 0,
            max_bytes,
            next_seq: 0,
        }
    }

    /// Appends one access unit; an IDR clears everything before it.
    pub fn push(&mut self, au: &VideoAccessUnit) {
        if au.is_keyframe {
            self.entries.clear();
            self.bytes = 0;
        }
        // Without an IDR (startup races) the ring still cannot grow forever:
        // drop the oldest frames once over budget.
        while self.bytes + au.annex_b.len() > self.max_bytes {
            let Some(oldest) = self.entries.pop_front() else {
                break;
            };
            self.bytes -= oldest.data.len();
        }
        self.next_seq += 1;
        self.bytes += au.annex_b.len();
        self.entries.push_back(AuFrame {
            seq: self.next_seq,
            is_h264: matches!(au.codec, mc_mirror::ts_demux::VideoCodec::H264),
            keyframe: au.is_keyframe,
            data: au.annex_b.clone(),
        });
    }

    /// Sequence number of the oldest buffered frame (`0` when empty).
    #[must_use]
    pub fn oldest_seq(&self) -> u64 {
        self.entries.front().map_or(0, |f| f.seq)
    }

    /// Whether the oldest buffered frame is an IDR (the ring always should
    /// start at one, but eviction without an IDR can violate it).
    #[must_use]
    pub fn oldest_frame_is_keyframe(&self) -> bool {
        self.entries.front().is_some_and(|f| f.keyframe)
    }

    /// Newest sequence number handed out (`0` when empty).
    #[must_use]
    pub fn newest_seq(&self) -> u64 {
        self.next_seq
    }

    /// Clones every frame with `seq > after`, and reports whether the
    /// consumer fell so far behind that the requested range was discarded
    /// (in which case the caller must resync at the returned IDR).
    #[must_use]
    pub fn collect_after(&self, after: u64) -> (bool, Vec<AuFrame>) {
        let behind = !self.entries.is_empty() && self.oldest_seq() > after + 1;
        let frames: Vec<AuFrame> = self
            .entries
            .iter()
            .filter(|f| f.seq > after)
            .cloned()
            .collect();
        (behind, frames)
    }

    /// Total buffered Annex-B bytes.
    #[must_use]
    pub fn bytes(&self) -> usize {
        self.bytes
    }

    /// Buffered frame count.
    #[must_use]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Whether nothing is buffered.
    #[must_use]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }

    /// Concatenates the current GOP into `out` (raw Annex-B, playable with
    /// `ffplay`); returns the frame and byte counts written.
    pub fn dump(&self, out: &Path) -> Result<(usize, usize), String> {
        let file = std::fs::File::create(out)
            .map_err(|error| format!("cannot create {}: {error}", out.display()))?;
        let mut writer = std::io::BufWriter::new(file);
        let mut frames = 0;
        for frame in &self.entries {
            writer
                .write_all(&frame.data)
                .map_err(|error| format!("cannot write {}: {error}", out.display()))?;
            frames += 1;
        }
        writer
            .flush()
            .map_err(|error| format!("cannot flush {}: {error}", out.display()))?;
        Ok((frames, self.bytes))
    }
}

/// Stream header advertised to new connections.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct StreamMeta {
    /// `"h264"` or `"hevc"`.
    pub codec: String,
    /// Last reported video width in pixels.
    pub width: u32,
    /// Last reported video height in pixels.
    pub height: u32,
}

/// State shared between the mirror callbacks, the stream server and the
/// control handler.
pub struct StreamShared {
    ring: Mutex<AuRingBuffer>,
    cond: Condvar,
    meta: Mutex<(StreamMeta, u64)>,
}

impl Default for StreamShared {
    fn default() -> Self {
        Self::new()
    }
}

impl StreamShared {
    /// Creates the shared state with an empty meta header.
    #[must_use]
    pub fn new() -> Self {
        Self {
            ring: Mutex::new(AuRingBuffer::new(RING_MAX_BYTES)),
            cond: Condvar::new(),
            meta: Mutex::new((
                StreamMeta {
                    codec: "h264".to_owned(),
                    width: 0,
                    height: 0,
                },
                0,
            )),
        }
    }

    /// Records one access unit and wakes every stream consumer.
    fn push_video(&self, au: &VideoAccessUnit) {
        {
            let mut ring = self.ring.lock().expect("ring mutex");
            ring.push(au);
        }
        self.cond.notify_all();
    }

    /// Updates the advertised header and wakes consumers so they re-send it.
    fn set_streaming(&self, width: u32, height: u32, codec: &str) {
        let mut guard = self.meta.lock().expect("meta mutex");
        let generation = guard.1 + 1;
        *guard = (
            StreamMeta {
                codec: codec.to_owned(),
                width,
                height,
            },
            generation,
        );
        drop(guard);
        self.cond.notify_all();
    }

    /// Clears the advertised header when the mirror session ends on the phone
    /// side. Watchers immediately receive the empty meta frame, which tells
    /// the host to re-project `streaming: false` — without this the panel stays
    /// "mirroring" with a frozen picture forever after the phone disconnects.
    fn clear_streaming(&self) {
        let mut guard = self.meta.lock().expect("meta mutex");
        let generation = guard.1 + 1;
        *guard = (
            StreamMeta {
                codec: String::new(),
                width: 0,
                height: 0,
            },
            generation,
        );
        drop(guard);
        self.cond.notify_all();
    }

    /// Current header plus ring statistics, for `status` replies.
    #[must_use]
    pub fn stats(&self) -> (StreamMeta, usize, usize) {
        let meta = self.meta.lock().expect("meta mutex").0.clone();
        let ring = self.ring.lock().expect("ring mutex");
        (meta, ring.len(), ring.bytes())
    }

    /// Dumps the current GOP to `out` for screenshot probing.
    pub fn dump_gop(&self, out: &Path) -> Result<(usize, usize), String> {
        let ring = self.ring.lock().expect("ring mutex");
        if ring.is_empty() {
            return Err("no video buffered yet (is the mirror session streaming?)".to_owned());
        }
        ring.dump(out)
    }

    /// Clones the current GOP plus the advertised stream header, for callers
    /// that decode a screenshot on their own.
    pub fn latest_gop(&self) -> (Vec<AuFrame>, StreamMeta) {
        let meta = self.meta.lock().expect("meta mutex").0.clone();
        let ring = self.ring.lock().expect("ring mutex");
        (ring.entries.iter().cloned().collect(), meta)
    }
}

/// The listening half of the loopback stream endpoint.
pub struct StreamServer {
    /// Loopback port the server accepts watchers on.
    pub port: u16,
    shared: Arc<StreamShared>,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl StreamServer {
    /// Binds a loopback port and starts accepting watchers.
    pub fn start() -> Result<Self, String> {
        let listener = TcpListener::bind((IpAddr::from([127, 0, 0, 1]), 0))
            .map_err(|error| format!("cannot bind the mirror stream port: {error}"))?;
        let port = listener
            .local_addr()
            .map_err(|error| error.to_string())?
            .port();
        let shared = Arc::new(StreamShared::new());
        let stop = Arc::new(AtomicBool::new(false));
        let thread_stop = Arc::clone(&stop);
        let thread_shared = Arc::clone(&shared);
        let handle = std::thread::Builder::new()
            .name("mcl-mirror-stream".to_owned())
            .spawn(move || {
                listener.set_nonblocking(true).ok();
                while !thread_stop.load(Ordering::SeqCst) {
                    match listener.accept() {
                        Ok((stream, _addr)) => {
                            let shared = Arc::clone(&thread_shared);
                            std::thread::Builder::new()
                                .name("mcl-mirror-watch".to_owned())
                                .spawn(move || serve_watcher(stream, &shared))
                                .ok();
                        }
                        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                            std::thread::sleep(Duration::from_millis(50));
                        }
                        Err(_) => break,
                    }
                }
            })
            .map_err(|error| format!("cannot start the stream thread: {error}"))?;
        Ok(Self {
            port,
            shared,
            stop,
            thread: Some(handle),
        })
    }

    /// The shared video state the mirror callbacks feed into.
    #[must_use]
    pub fn shared(&self) -> Arc<StreamShared> {
        Arc::clone(&self.shared)
    }
}

impl Drop for StreamServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        self.shared.cond.notify_all();
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }
}

/// Writes one framed message to a watcher:
/// `[kind][flags][seq u64 LE][len u32 BE][payload]`. Kinds: `1` = AU,
/// `2` = meta (one JSON object). AU flags bit 0 = keyframe.
fn write_message(
    stream: &mut TcpStream,
    kind: u8,
    flags: u8,
    seq: u64,
    payload: &[u8],
) -> std::io::Result<()> {
    let mut header = [0_u8; 14];
    header[0] = kind;
    header[1] = flags;
    header[2..10].copy_from_slice(&seq.to_le_bytes());
    header[10..14].copy_from_slice(&u32::try_from(payload.len()).unwrap_or(0).to_be_bytes());
    stream.write_all(&header)?;
    stream.write_all(payload)?;
    Ok(())
}

/// Serves one watcher until it disconnects.
fn serve_watcher(mut stream: TcpStream, shared: &StreamShared) {
    stream.set_nodelay(true).ok();
    let mut last_meta_gen = 0_u64;
    let mut last_seq = 0_u64;
    loop {
        let (meta, frames) = {
            let ring = shared.ring.lock().expect("ring mutex");
            let (meta, meta_gen) = shared.meta.lock().expect("meta mutex").clone();
            if meta_gen == last_meta_gen {
                // A consumer that missed a discarded range resyncs by
                // restarting at the current GOP head, exactly like a fresh
                // connection.
                let (behind, mut frames) = ring.collect_after(last_seq);
                if behind {
                    frames = ring.collect_after(0).1;
                }
                (None, frames)
            } else {
                (Some(meta), Vec::new())
            }
        };
        if let Some(meta) = meta {
            last_meta_gen = shared.meta.lock().expect("meta mutex").1;
            let payload = serde_json::to_vec(&meta).unwrap_or_default();
            if write_message(&mut stream, 2, 0, 0, &payload).is_err() {
                return;
            }
        }
        for frame in frames {
            let mut flags = 0_u8;
            if frame.keyframe {
                flags |= 1;
            }
            if write_message(&mut stream, 1, flags, frame.seq, &frame.data).is_err() {
                return;
            }
            last_seq = frame.seq;
        }
        // Sleep until the next AU or meta change; a slow watcher blocks on its
        // own TCP backpressure inside write_message, never on the ring.
        let guard = shared.ring.lock().expect("ring mutex");
        if guard.newest_seq() > last_seq {
            continue;
        }
        let _ = shared
            .cond
            .wait_timeout_while(guard, Duration::from_millis(500), |ring| {
                ring.newest_seq() <= last_seq
                    && shared.meta.lock().is_ok_and(|m| m.1 == last_meta_gen)
            })
            .expect("ring condvar");
    }
}

/// One control-plane request from a local client (the `YCode` host).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MirrorCommand {
    /// Report session, stream and ring state.
    Status,
    /// List devices currently visible via mDNS discovery.
    Devices,
    /// Open the mirror session to the phone at this address.
    MirrorStart(MirrorPeer),
    /// Close the mirror session.
    MirrorStop,
    /// Inject one touch/key/navigation action.
    Input(InputAction),
    /// Dump the current GOP as Annex-B for screenshot probing.
    Screenshot(PathBuf),
    /// Start an app by package name on a phone virtual display.
    StartApp(String),
    /// List the phone's recent apps (name/package/icon).
    RecentApps,
    /// Ask the phone for a fresh IDR on the primary screen.
    RequestIdr,
    /// Stop the daemon.
    Shutdown,
}

/// Target of `mirror-start`: an explicit socket address, or a discovery
/// query (`did:xxx` / `name:xxx` / a bare did-or-name substring) resolved
/// against the daemon's background discovery snapshot.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum MirrorPeer {
    /// Literal `ip:port`, kept for backward compatibility with earlier
    /// clients that discovered the phone themselves.
    Address(SocketAddr),
    /// Discovery query resolved inside the daemon (up to
    /// [`DISCOVERY_RESOLVE_TIMEOUT`]).
    Query(String),
}

/// One device visible on the LAN, as served by the `devices` command.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DiscoveredDevice {
    /// Short device id from the mDNS instance name.
    pub did: String,
    /// Advertised model name; falls back to the did.
    pub name: String,
    /// IPv4 address advertised for the peer.
    pub ip: String,
    /// Link port the phone listens on next to the mDNS service.
    pub port: u16,
    /// Advertised account hash (four uppercase hex chars, e.g. "A1B2");
    /// `None` while the peer has no advert yet. Clients compare it with
    /// their own uid hash to mark same-account devices.
    pub account_hash: Option<String>,
}

/// How long `mirror-start` waits for a discovery query to resolve before
/// answering `device not found`. Covers the first seconds after a phone
/// joins the network, where the advert has not arrived yet.
pub const DISCOVERY_RESOLVE_TIMEOUT: Duration = Duration::from_secs(4);

/// Maps one discovery record to its reachable endpoint, skipping ourselves
/// and peers without a usable address/port.
fn discovery_snapshot(browser: &Browser, identity: mc_proto::did::DidShort) -> Vec<DiscoveredDevice> {
    browser
        .peers()
        .iter()
        .filter_map(|peer| {
            let endpoint = crate::native_send::peer_endpoint(peer, identity)?;
            Some(DiscoveredDevice {
                did: peer.did.to_text(),
                name: peer.model_name().map_or_else(|| peer.did.to_text(), str::to_owned),
                ip: endpoint.ip().to_string(),
                port: endpoint.port(),
                account_hash: peer.advert().map(|advert| {
                    let [hi, lo] = advert.account_hash();
                    format!("{hi:02X}{lo:02X}")
                }),
            })
        })
        .collect()
}

/// JSON shape of one `devices` reply entry (kept testable in isolation).
fn device_json(device: &DiscoveredDevice) -> Value {
    json!({
        "did": device.did,
        "name": device.name,
        "ip": device.ip,
        "port": device.port,
        "account_hash": device.account_hash,
    })
}

/// Runs mDNS discovery in the background so `devices` and query targets of
/// `mirror-start` always see a fresh snapshot without paying the discovery
/// startup latency per command.
fn spawn_discovery(
    identity: mc_proto::did::DidShort,
    stop: Arc<AtomicBool>,
) -> Arc<Mutex<Vec<DiscoveredDevice>>> {
    let devices = Arc::new(Mutex::new(Vec::new()));
    let snapshot = Arc::clone(&devices);
    // Thread creation failure leaves an empty snapshot; the daemon keeps
    // serving commands and `mirror-start` still accepts literal addresses.
    let _ = std::thread::Builder::new()
        .name("mirror-discovery".to_owned())
        .spawn(move || {
            let mut browser = Browser::new().ok();
            while !stop.load(Ordering::SeqCst) {
                match browser.as_mut() {
                    // Discovery sockets can fail transiently (firewall prompts,
                    // adapter churn); retry at a slow cadence instead of dying.
                    None => {
                        std::thread::sleep(Duration::from_secs(2));
                        browser = Browser::new().ok();
                    }
                    Some(active) => {
                        let _ = active.query_if_due();
                        let _ = active.poll();
                        *snapshot.lock().expect("discovery mutex") =
                            discovery_snapshot(active, identity);
                        std::thread::sleep(Duration::from_millis(250));
                    }
                }
            }
        });
    devices
}

/// Resolves `did:xxx` / `name:xxx` / a bare did-or-name substring against a
/// discovery snapshot. Matching is case-insensitive `contains`, mirroring
/// `native_send::discover_peer`.
fn resolve_peer(target: &str, snapshot: &[DiscoveredDevice]) -> Option<SocketAddr> {
    let needle = target.trim();
    if needle.is_empty() {
        return None;
    }
    let matched = |device: &DiscoveredDevice, needle: &str, did_only: bool, name_only: bool| -> bool {
        let did = device.did.to_lowercase().contains(&needle.to_lowercase());
        let name = device.name.to_lowercase().contains(&needle.to_lowercase());
        if did_only {
            did
        } else if name_only {
            name
        } else {
            did || name
        }
    };
    let (did_only, name_only, needle) = if let Some(rest) = needle.strip_prefix("did:") {
        (true, false, rest.trim())
    } else if let Some(rest) = needle.strip_prefix("name:") {
        (false, true, rest.trim())
    } else {
        (false, false, needle)
    };
    if needle.is_empty() {
        return None;
    }
    snapshot
        .iter()
        .find(|device| matched(device, needle, did_only, name_only))
        .and_then(|device| {
            device
                .ip
                .parse::<IpAddr>()
                .ok()
                .map(|ip| SocketAddr::from((ip, device.port)))
        })
}

/// Resolves a query target against the live discovery snapshot, polling up
/// to [`DISCOVERY_RESOLVE_TIMEOUT`] while adverts arrive.
fn wait_discovered_peer(
    target: &str,
    devices: &Mutex<Vec<DiscoveredDevice>>,
) -> Result<SocketAddr, String> {
    let deadline = std::time::Instant::now() + DISCOVERY_RESOLVE_TIMEOUT;
    loop {
        {
            let snapshot = devices.lock().expect("discovery mutex");
            if let Some(address) = resolve_peer(target, &snapshot) {
                return Ok(address);
            }
        }
        if std::time::Instant::now() >= deadline {
            return Err(format!("device not found: {target}"));
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// One injectable input action. Coordinates are phone pixel coordinates.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum InputAction {
    /// Tap at a point.
    Tap {
        /// X pixel.
        x: i32,
        /// Y pixel.
        y: i32,
    },
    /// Swipe between two points over `ms` milliseconds.
    Swipe {
        /// Start X.
        x1: i32,
        /// Start Y.
        y1: i32,
        /// End X.
        x2: i32,
        /// End Y.
        y2: i32,
        /// Duration in milliseconds.
        ms: u64,
    },
    /// Long press at a point for `ms` milliseconds.
    LongPress {
        /// X pixel.
        x: i32,
        /// Y pixel.
        y: i32,
        /// Duration in milliseconds.
        ms: u64,
    },
    /// Inject UTF-8 text into the focused field.
    Text {
        /// The text to type.
        text: String,
    },
    /// Press an Android keycode (down + up).
    Key {
        /// Android keycode.
        code: i32,
    },
    /// Press a navigation key (down + up).
    Nav {
        /// Which navigation key.
        which: NavKey,
    },
}

/// Navigation keys supported by the protocol.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum NavKey {
    /// Android Home.
    Home,
    /// Android Back.
    Back,
    /// Android Overview / Recents.
    Menu,
}

impl MirrorCommand {
    /// Decodes one JSON line into a command.
    #[allow(clippy::too_many_lines)]
    pub fn decode(line: &str) -> Result<Self, String> {
        let value: Value =
            serde_json::from_str(line).map_err(|error| format!("invalid JSON: {error}"))?;
        let name = value
            .get("command")
            .and_then(Value::as_str)
            .ok_or_else(|| "missing command".to_owned())?;
        let point = |key: &str| -> Result<i32, String> {
            value
                .get(key)
                .and_then(Value::as_i64)
                .and_then(|v| i32::try_from(v).ok())
                .ok_or_else(|| format!("missing or invalid {key}"))
        };
        let number = |key: &str, default: u64| -> u64 {
            value
                .get(key)
                .and_then(Value::as_u64)
                .filter(|v| *v > 0)
                .unwrap_or(default)
        };
        match name {
            "status" => Ok(Self::Status),
            "devices" => Ok(Self::Devices),
            "mirror-start" => {
                let peer = value
                    .get("peer")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing peer".to_owned())?;
                let peer = if let Ok(address) = peer.parse::<SocketAddr>() {
                    MirrorPeer::Address(address)
                } else {
                    if peer.trim().is_empty() {
                        return Err("empty peer".to_owned());
                    }
                    MirrorPeer::Query(peer.to_owned())
                };
                Ok(Self::MirrorStart(peer))
            }
            "mirror-stop" => Ok(Self::MirrorStop),
            "input" => {
                let kind = value
                    .get("kind")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing input kind".to_owned())?;
                let action = match kind {
                    "tap" => InputAction::Tap {
                        x: point("x")?,
                        y: point("y")?,
                    },
                    "swipe" => InputAction::Swipe {
                        x1: point("x1")?,
                        y1: point("y1")?,
                        x2: point("x2")?,
                        y2: point("y2")?,
                        ms: number("ms", 300),
                    },
                    "long_press" | "long-press" => InputAction::LongPress {
                        x: point("x")?,
                        y: point("y")?,
                        ms: number("ms", 600),
                    },
                    "text" => InputAction::Text {
                        text: value
                            .get("text")
                            .and_then(Value::as_str)
                            .ok_or_else(|| "missing text".to_owned())?
                            .to_owned(),
                    },
                    "key" => InputAction::Key {
                        code: point("code")?,
                    },
                    "nav" => {
                        let which = value
                            .get("which")
                            .and_then(Value::as_str)
                            .ok_or_else(|| "missing nav which".to_owned())?;
                        let which = match which {
                            "home" => NavKey::Home,
                            "back" => NavKey::Back,
                            "menu" | "recents" => NavKey::Menu,
                            other => return Err(format!("unknown nav key `{other}`")),
                        };
                        InputAction::Nav { which }
                    }
                    other => return Err(format!("unknown input kind `{other}`")),
                };
                Ok(Self::Input(action))
            }
            "screenshot" => {
                let out = value
                    .get("out")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing out".to_owned())?;
                Ok(Self::Screenshot(PathBuf::from(out)))
            }
            "start-app" => {
                let package = value
                    .get("package")
                    .and_then(Value::as_str)
                    .filter(|p| !p.is_empty())
                    .ok_or_else(|| "missing package".to_owned())?;
                Ok(Self::StartApp(package.to_owned()))
            }
            "recent-apps" => Ok(Self::RecentApps),
            "request-idr" => Ok(Self::RequestIdr),
            "shutdown" => Ok(Self::Shutdown),
            other => Err(format!("unknown command `{other}`")),
        }
    }

    /// Encodes the command as the one line a client writes.
    #[must_use]
    pub fn encode(&self) -> String {
        match self {
            Self::Status => json!({"command": "status"}).to_string(),
            Self::Devices => json!({"command": "devices"}).to_string(),
            Self::MirrorStart(peer) => {
                let peer = match peer {
                    MirrorPeer::Address(address) => address.to_string(),
                    MirrorPeer::Query(target) => target.clone(),
                };
                json!({"command": "mirror-start", "peer": peer}).to_string()
            }
            Self::MirrorStop => json!({"command": "mirror-stop"}).to_string(),
            Self::Input(action) => {
                let mut body = json!({"command": "input"});
                match action {
                    InputAction::Tap { x, y } => {
                        body["kind"] = json!("tap");
                        body["x"] = json!(x);
                        body["y"] = json!(y);
                    }
                    InputAction::Swipe {
                        x1,
                        y1,
                        x2,
                        y2,
                        ms,
                    } => {
                        body["kind"] = json!("swipe");
                        body["x1"] = json!(x1);
                        body["y1"] = json!(y1);
                        body["x2"] = json!(x2);
                        body["y2"] = json!(y2);
                        body["ms"] = json!(ms);
                    }
                    InputAction::LongPress { x, y, ms } => {
                        body["kind"] = json!("long_press");
                        body["x"] = json!(x);
                        body["y"] = json!(y);
                        body["ms"] = json!(ms);
                    }
                    InputAction::Text { text } => {
                        body["kind"] = json!("text");
                        body["text"] = json!(text);
                    }
                    InputAction::Key { code } => {
                        body["kind"] = json!("key");
                        body["code"] = json!(code);
                    }
                    InputAction::Nav { which } => {
                        body["kind"] = json!("nav");
                        body["which"] = json!(match which {
                            NavKey::Home => "home",
                            NavKey::Back => "back",
                            NavKey::Menu => "menu",
                        });
                    }
                }
                body.to_string()
            }
            Self::Screenshot(out) => {
                json!({"command": "screenshot", "out": out.to_string_lossy()}).to_string()
            }
            Self::StartApp(package) => {
                json!({"command": "start-app", "package": package}).to_string()
            }
            Self::RecentApps => json!({"command": "recent-apps"}).to_string(),
            Self::RequestIdr => json!({"command": "request-idr"}).to_string(),
            Self::Shutdown => json!({"command": "shutdown"}).to_string(),
        }
    }
}

/// Sends one command to a running `mcl mirror-serve` and returns its JSON answer.
pub fn control_request(path: &Path, command: &MirrorCommand) -> Result<Value, String> {
    let mut stream = {
        #[cfg(windows)]
        {
            let text = std::fs::read_to_string(path).map_err(|_| {
                format!(
                    "no mirror-serve is running ({}); start `mcl mirror-serve`",
                    path.display()
                )
            })?;
            let file: Value = serde_json::from_str(&text).map_err(|error| {
                format!(
                    "the mirror-serve endpoint {} is corrupt: {error}",
                    path.display()
                )
            })?;
            let port = file
                .get("port")
                .and_then(Value::as_u64)
                .and_then(|p| u16::try_from(p).ok())
                .ok_or_else(|| {
                    format!("the mirror-serve endpoint {} has no port", path.display())
                })?;
            let token = file
                .get("token")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    format!("the mirror-serve endpoint {} has no token", path.display())
                })?;
            let address = SocketAddr::from(([127, 0, 0, 1], port));
            let mut stream =
                TcpStream::connect_timeout(&address, Duration::from_secs(2)).map_err(
                    |error| match error.kind() {
                        std::io::ErrorKind::ConnectionRefused | std::io::ErrorKind::TimedOut => {
                            format!(
                                "no mirror-serve is running ({}); start `mcl mirror-serve`",
                                path.display()
                            )
                        }
                        _ => format!("cannot connect to {}: {error}", path.display()),
                    },
                )?;
            writeln!(stream, "{token}")
                .map_err(|error| format!("cannot send the token: {error}"))?;
            stream
        }
        #[cfg(unix)]
        {
            std::os::unix::net::UnixStream::connect(path).map_err(|error| match error.kind() {
                std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused => format!(
                    "no mirror-serve is running ({}); start `mcl mirror-serve`",
                    path.display()
                ),
                _ => format!("cannot connect to {}: {error}", path.display()),
            })?
        }
    };
    stream
        .set_read_timeout(Some(CONTROL_TIMEOUT))
        .map_err(|error| error.to_string())?;
    stream
        .set_write_timeout(Some(CONTROL_TIMEOUT))
        .map_err(|error| error.to_string())?;
    stream
        .write_all(command.encode().as_bytes())
        .and_then(|()| stream.write_all(b"\n"))
        .and_then(|()| stream.flush())
        .map_err(|error| format!("cannot send the command: {error}"))?;
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    reader
        .read_line(&mut line)
        .map_err(|error| format!("cannot read the answer: {error}"))?;
    serde_json::from_str(line.trim())
        .map_err(|error| format!("mirror-serve answered with invalid JSON: {error}"))
}

/// Endpoint files (control + stream) live here so clients can find the daemon.
#[must_use]
pub fn endpoint_dir() -> PathBuf {
    mc_core::paths::config_dir().join("mirror-serve")
}

/// Generates the shared secret for the loopback control transport, mixing
/// cheap entropy sources through splitmix64 (same approach as `control.rs`).
#[cfg(windows)]
fn generate_token() -> String {
    fn splitmix(state: &mut u64) -> u64 {
        *state = state.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = *state;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }
    let anchor = 0_u64;
    let mut state = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| u64::try_from(elapsed.as_nanos()).unwrap_or(u64::MAX))
        ^ (u64::from(std::process::id()) << 32)
        ^ (std::ptr::from_ref(&anchor) as u64);
    let mut token = String::with_capacity(32);
    for _ in 0..4 {
        let chunk = format!("{:016x}", splitmix(&mut state));
        token.push_str(&chunk[..8]);
    }
    token
}

/// Long-running mirror service arguments.
pub struct MirrorServeOptions {
    /// Local short device id.
    pub identity: mc_proto::did::DidShort,
    /// Display name used during handshakes.
    pub name: String,
    /// Phone address to connect when `auto_start` is set.
    pub peer: Option<SocketAddr>,
    /// Xiaomi-signed certificate bundle (required for recent-apps / app windows).
    pub identity_bundle: Option<mc_identity::cloud_cert::IdentityCertBundle>,
    /// Requested logical viewport width hint.
    pub width: u32,
    /// Requested logical viewport height hint.
    pub height: u32,
    /// Open the mirror session immediately on startup.
    pub auto_start: bool,
}

/// Account material `recent-apps` needs, kept separate from the session so a
/// probe can use whatever peer the live session negotiated.
struct AccountProbe {
    identity: mc_proto::did::DidShort,
    name: String,
    bundle: mc_identity::cloud_cert::IdentityCertBundle,
    width: u32,
    height: u32,
}

/// Runs the resident mirror service until `stop` flips or a `shutdown`
/// command arrives.
#[allow(clippy::too_many_lines)]
pub fn run(options: &MirrorServeOptions, stop: &AtomicBool) -> Result<(), String> {
    let dir = endpoint_dir();
    let control_path = dir.join(if cfg!(windows) {
        "control.json"
    } else {
        "control.sock"
    });
    let stream_path = dir.join("stream.json");
    let stream = StreamServer::start()?;
    // 首次运行时端点目录可能不存在（control bind 前就会写 stream.json），
    // 与 bind_control 一致先建目录；否则 daemon 以 code=1 退出（YCode 面板
    // 报"mirror-serve daemon 意外退出"，修复依据见仓库提交记录）。
    if let Some(parent) = stream_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("cannot create {}: {error}", parent.display()))?;
    }
    std::fs::write(&stream_path, json!({"port": stream.port}).to_string())
        .map_err(|error| format!("cannot write {}: {error}", stream_path.display()))?;

    let session: Arc<Mutex<Option<MirrorController>>> = Arc::new(Mutex::new(None));
    let status: Arc<Mutex<Option<Value>>> = Arc::new(Mutex::new(None));
    // 最近一次会话事件的递增序号：Host 用它区分「新发生的会话失败」与
    // 早先已被处理过的同一条 Stopped 事件，避免每次刷新重复报错。
    let state_seq: Arc<AtomicU64> = Arc::new(AtomicU64::new(0));
    let probe = options.identity_bundle.clone().map(|bundle| AccountProbe {
        identity: options.identity,
        name: options.name.clone(),
        bundle,
        width: options.width,
        height: options.height,
    });

    let build_options = |peer: SocketAddr| MirrorOptions {
        identity: options.identity,
        name: options.name.clone(),
        peer,
        identity_bundle: options.identity_bundle.clone(),
        width: options.width,
        height: options.height,
        duration: None,
        trust_rsa_pub_pkcs1: None,
        touch_id_available: false,
        inbox_dir: None,
        on_file_received: None,
        sync_clipboard: false,
    };
    let stream_shared = stream.shared();
    let control_shared = Arc::clone(&stream_shared);
    let start_session = Arc::clone(&session);
    let start_status = Arc::clone(&status);
    let start_seq = Arc::clone(&state_seq);
    let mirror_start = move |peer: SocketAddr| -> Value {
        let mut guard = start_session.lock().expect("session mutex");
        // A live session owns the phone's single mirror slot; restart from
        // scratch rather than racing two controllers against one peer.
        if let Some(mut current) = guard.take() {
            current.stop();
        }
        // 新会话开始：清掉上一次会话留下的事件（含 stop 触发的 Stopped），
        // 否则 Host 会把旧的失败原因当成这次会话的结果。
        *start_status.lock().expect("status mutex") = None;
        let video_shared = Arc::clone(&control_shared);
        let state_shared = Arc::clone(&control_shared);
        let status_slot = Arc::clone(&start_status);
        let seq_slot = Arc::clone(&start_seq);
        let controller = MirrorController::start_with_audio(
            build_options(peer),
            move |au| video_shared.push_video(&au),
            |_| {},
            move |event| {
                match &event {
                    MirrorStateEvent::Streaming {
                        width,
                        height,
                        codec,
                    } => state_shared.set_streaming(*width, *height, codec),
                    // 手机端断开/锁屏/网络断：会话结束。清空流 meta，watcher
                    // 立即收到空 meta 帧 → Host 投影 streaming=false → 面板
                    // 退出画面回到设备列表。不动 session：回调运行在
                    // controller 线程内，take 会在此线程里 drop controller。
                    MirrorStateEvent::Stopped { .. } => state_shared.clear_streaming(),
                    _ => {}
                }
                *status_slot.lock().expect("status mutex") = serde_json::to_value(&event).ok();
                seq_slot.fetch_add(1, Ordering::SeqCst);
            },
        );
        *guard = Some(controller);
        json!({"ok": true, "started": peer.to_string()})
    };

    if options.auto_start {
        let Some(peer) = options.peer else {
            return Err("auto_start requires a peer address".to_owned());
        };
        println!("mirror-serve: starting mirror session to {peer}");
        mirror_start(peer);
    }

    // Background mDNS discovery backs the `devices` command and query targets
    // of `mirror-start`; the thread exits with the daemon via its stop flag.
    let discovery_stop = Arc::new(AtomicBool::new(false));
    let devices = spawn_discovery(options.identity, Arc::clone(&discovery_stop));

    let (command_rx, accept_stop) = bind_control(&control_path)?;
    println!(
        "mirror-serve: control endpoint {} stream port {}",
        control_path.display(),
        stream.port
    );

    while !stop.load(Ordering::SeqCst) {
        let (command, answer) = match command_rx.recv_timeout(Duration::from_millis(300)) {
            Ok(request) => request,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => break,
        };
        let reply = match command {
            Ok(command) => handle_command(
                command,
                &session,
                &status,
                &state_seq,
                probe.as_ref(),
                &stream_shared,
                stop,
                &mirror_start,
                &devices,
            ),
            Err(error) => json!({"ok": false, "error": error}),
        };
        let _ = answer.send(reply);
    }

    if let Some(mut controller) = session.lock().expect("session mutex").take() {
        controller.stop();
    }
    discovery_stop.store(true, Ordering::SeqCst);
    accept_stop.store(true, Ordering::Relaxed);
    let _ = std::fs::remove_file(&control_path);
    let _ = std::fs::remove_file(&stream_path);
    Ok(())
}

#[allow(clippy::too_many_lines, clippy::too_many_arguments)]
fn handle_command(
    command: MirrorCommand,
    session: &Arc<Mutex<Option<MirrorController>>>,
    status: &Arc<Mutex<Option<Value>>>,
    state_seq: &Arc<AtomicU64>,
    probe: Option<&AccountProbe>,
    shared: &Arc<StreamShared>,
    stop: &AtomicBool,
    mirror_start: &dyn Fn(SocketAddr) -> Value,
    devices: &Mutex<Vec<DiscoveredDevice>>,
) -> Value {
    match command {
        MirrorCommand::Status => {
            let (meta, frames, bytes) = shared.stats();
            let running = session.lock().expect("session mutex").is_some();
            json!({
                "ok": true,
                "running": running,
                "stream": {
                    "codec": meta.codec,
                    "width": meta.width,
                    "height": meta.height,
                    "frames": frames,
                    "bytes": bytes,
                },
                "state": status.lock().expect("status mutex").as_ref(),
                "state_seq": state_seq.load(Ordering::SeqCst),
            })
        }
        MirrorCommand::Devices => {
            let snapshot = devices.lock().expect("discovery mutex");
            let devices: Vec<Value> = snapshot.iter().map(device_json).collect();
            json!({"ok": true, "devices": devices})
        }
        MirrorCommand::MirrorStart(peer) => match peer {
            MirrorPeer::Address(address) => mirror_start(address),
            MirrorPeer::Query(target) => match wait_discovered_peer(&target, devices) {
                Ok(address) => mirror_start(address),
                Err(error) => json!({"ok": false, "error": error}),
            },
        },
        MirrorCommand::MirrorStop => {
            let mut guard = session.lock().expect("session mutex");
            if let Some(mut controller) = guard.take() {
                controller.stop();
                json!({"ok": true, "stopped": true})
            } else {
                json!({"ok": true, "stopped": false})
            }
        }
        MirrorCommand::Input(action) => {
            let guard = session.lock().expect("session mutex");
            let Some(controller) = guard.as_ref() else {
                return json!({"ok": false, "error": "mirror session is not running"});
            };
            match dispatch_action(controller, &action) {
                Ok(()) => json!({"ok": true}),
                Err(error) => json!({"ok": false, "error": error}),
            }
        }
        MirrorCommand::Screenshot(out) => {
            // Raw Annex-B dumps keep the ffplay verification path; every other
            // extension asks for a decoded PNG of the newest picture.
            let wants_raw = matches!(
                out.extension().and_then(|ext| ext.to_str()),
                Some("h264" | "hevc" | "264")
            );
            if wants_raw {
                match shared.dump_gop(&out) {
                    Ok((frames, bytes)) => json!({
                        "ok": true,
                        "format": "annexb",
                        "out": out.to_string_lossy(),
                        "frames": frames,
                        "bytes": bytes,
                    }),
                    Err(error) => json!({"ok": false, "error": error}),
                }
            } else {
                let (frames, meta) = shared.latest_gop();
                match crate::mirror_screenshot::platform::decode_gop_to_png(
                    &frames,
                    meta.codec == "h264",
                    meta.width,
                    meta.height,
                    &out,
                ) {
                    Ok(()) => json!({
                        "ok": true,
                        "format": "png",
                        "out": out.to_string_lossy(),
                        "width": meta.width,
                        "height": meta.height,
                    }),
                    Err(error) => json!({"ok": false, "error": error}),
                }
            }
        }
        MirrorCommand::StartApp(package) => {
            let guard = session.lock().expect("session mutex");
            let Some(controller) = guard.as_ref() else {
                return json!({"ok": false, "error": "mirror session is not running"});
            };
            let status_slot = Arc::clone(status);
            let seq_slot = Arc::clone(state_seq);
            let package_name = package.clone();
            match controller.open_window(
                package,
                move |_au| {
                    // Application-window video is not forwarded yet; the main
                    // screen stream stays authoritative (PRD open question 2).
                },
                |_| {},
                move |event| {
                    *status_slot.lock().expect("status mutex") = serde_json::to_value(&event).ok();
                    seq_slot.fetch_add(1, Ordering::SeqCst);
                },
            ) {
                Ok(_) => json!({"ok": true, "package": package_name}),
                Err(error) => json!({"ok": false, "error": error}),
            }
        }
        MirrorCommand::RecentApps => {
            let Some(probe) = probe else {
                return json!({
                    "ok": false,
                    "error": "recent-apps requires the Xiaomi account certificate bundle"
                });
            };
            let peer = {
                let guard = session.lock().expect("session mutex");
                let Some(controller) = guard.as_ref() else {
                    return json!({"ok": false, "error": "mirror session is not running"});
                };
                controller.peer()
            };
            let options = MirrorOptions {
                identity: probe.identity,
                name: probe.name.clone(),
                peer,
                identity_bundle: Some(probe.bundle.clone()),
                width: probe.width,
                height: probe.height,
                duration: None,
                trust_rsa_pub_pkcs1: None,
                touch_id_available: false,
                inbox_dir: None,
                on_file_received: None,
                sync_clipboard: false,
            };
            match query_recent(&options) {
                Ok(apps) => {
                    let apps: Vec<Value> = apps
                        .into_iter()
                        .map(|app: PhoneApp| {
                            json!({"name": app.name, "package": app.package, "icon": app.icon})
                        })
                        .collect();
                    json!({"ok": true, "apps": apps})
                }
                Err(error) => json!({"ok": false, "error": error.to_string()}),
            }
        }
        MirrorCommand::RequestIdr => {
            let guard = session.lock().expect("session mutex");
            let Some(controller) = guard.as_ref() else {
                return json!({"ok": false, "error": "mirror session is not running"});
            };
            controller.request_keyframe();
            json!({"ok": true})
        }
        MirrorCommand::Shutdown => {
            stop.store(true, Ordering::SeqCst);
            json!({"ok": true, "shutdown": true})
        }
    }
}

/// Translates one high-level action into the raw mirror input commands.
#[allow(
    clippy::too_many_lines,
    clippy::cast_precision_loss,
    clippy::cast_possible_truncation
)]
fn dispatch_action(controller: &MirrorController, action: &InputAction) -> Result<(), String> {
    fn touch(
        controller: &MirrorController,
        action: mc_mirror::wire::TouchAction,
        x: i32,
        y: i32,
    ) -> bool {
        controller.send_input(MirrorInputCommand::Touch {
            action,
            x,
            y,
        })
    }
    match action {
        InputAction::Tap { x, y } => {
            if !touch(controller, mc_mirror::wire::TouchAction::Down, *x, *y) {
                return Err("the mirror session rejected the touch".to_owned());
            }
            std::thread::sleep(Duration::from_millis(40));
            if !touch(controller, mc_mirror::wire::TouchAction::Up, *x, *y) {
                return Err("the mirror session rejected the release".to_owned());
            }
            Ok(())
        }
        InputAction::Swipe {
            x1,
            y1,
            x2,
            y2,
            ms,
        } => {
            let steps = usize::min(SWIPE_MAX_STEPS, usize::from(u16::try_from((*ms / 16).max(2)).unwrap_or(u16::MAX)));
            let step_ms = (*ms / u64::try_from(steps).unwrap_or(1)).max(1);
            if !touch(controller, mc_mirror::wire::TouchAction::Down, *x1, *y1) {
                return Err("the mirror session rejected the swipe".to_owned());
            }
            for step in 1..steps {
                let ratio = step as f64 / steps as f64;
                let x = f64::from(*x1) + (f64::from(*x2) - f64::from(*x1)) * ratio;
                let y = f64::from(*y1) + (f64::from(*y2) - f64::from(*y1)) * ratio;
                touch(
                    controller,
                    mc_mirror::wire::TouchAction::Move,
                    x.round() as i32,
                    y.round() as i32,
                );
                std::thread::sleep(Duration::from_millis(step_ms));
            }
            touch(controller, mc_mirror::wire::TouchAction::Up, *x2, *y2);
            Ok(())
        }
        InputAction::LongPress { x, y, ms } => {
            if !touch(controller, mc_mirror::wire::TouchAction::Down, *x, *y) {
                return Err("the mirror session rejected the press".to_owned());
            }
            std::thread::sleep(Duration::from_millis(*ms));
            touch(controller, mc_mirror::wire::TouchAction::Up, *x, *y);
            Ok(())
        }
        InputAction::Text { text } => {
            if controller.send_input(MirrorInputCommand::Key {
                code: 0,
                meta: 0,
                down: true,
                text: text.clone(),
            }) {
                Ok(())
            } else {
                Err("the mirror session rejected the text".to_owned())
            }
        }
        InputAction::Key { code } => {
            for down in [true, false] {
                if !controller.send_input(MirrorInputCommand::Key {
                    code: *code,
                    meta: 0,
                    down,
                    text: String::new(),
                }) {
                    return Err("the mirror session rejected the key".to_owned());
                }
                std::thread::sleep(Duration::from_millis(30));
            }
            Ok(())
        }
        InputAction::Nav { which } => {
            let command_type = match which {
                NavKey::Home => mc_mirror::wire::CommandType::Home,
                NavKey::Back => mc_mirror::wire::CommandType::Back,
                NavKey::Menu => mc_mirror::wire::CommandType::Menu,
            };
            for down in [true, false] {
                if !controller.send_input(MirrorInputCommand::Command {
                    command_type,
                    down,
                }) {
                    return Err("the mirror session rejected the nav key".to_owned());
                }
                std::thread::sleep(Duration::from_millis(30));
            }
            Ok(())
        }
    }
}

/// Binds the control endpoint and spawns the accept loop. On Windows the
/// transport is loopback TCP with a token line first; on Unix it is a plain
/// line protocol over a filesystem socket.
#[cfg(windows)]
fn bind_control(path: &Path) -> Result<(Receiver<ControlRequest>, Arc<AtomicBool>), String> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("cannot create {}: {error}", parent.display()))?;
    }
    if path.exists() {
        let alive = std::fs::read_to_string(path)
            .ok()
            .and_then(|text| serde_json::from_str::<Value>(&text).ok())
            .and_then(|file| {
                let port = file.get("port").and_then(Value::as_u64)?;
                let address = SocketAddr::from(([127, 0, 0, 1], u16::try_from(port).ok()?));
                TcpStream::connect_timeout(&address, Duration::from_millis(300)).ok()
            })
            .is_some();
        if alive {
            return Err(format!(
                "a mirror-serve is already running on {}",
                path.display()
            ));
        }
        std::fs::remove_file(path)
            .map_err(|error| format!("cannot replace {}: {error}", path.display()))?;
    }
    let listener = TcpListener::bind((IpAddr::from([127, 0, 0, 1]), 0))
        .map_err(|error| format!("cannot bind the mirror control port: {error}"))?;
    let port = listener
        .local_addr()
        .map_err(|error| error.to_string())?
        .port();
    let token = generate_token();
    std::fs::write(path, json!({"port": port, "token": token}).to_string())
        .map_err(|error| format!("cannot write {}: {error}", path.display()))?;
    let (tx, rx) = mpsc::channel();
    let accept_stop = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&accept_stop);
    listener.set_nonblocking(true).ok();
    std::thread::Builder::new()
        .name("mcl-mirror-control".to_owned())
        .spawn(move || {
            // `tx.is_disconnected()` is unstable; the shared flag is the
            // portable shutdown signal for the detached accept loop.
            while !thread_stop.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        stream.set_nonblocking(false).ok();
                        let _ = stream.set_read_timeout(Some(CONTROL_TIMEOUT));
                        let _ = stream.set_write_timeout(Some(CONTROL_TIMEOUT));
                        let Ok(writer) = stream.try_clone() else {
                            continue;
                        };
                        serve_control(stream, writer, &tx, Some(&token));
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    Err(_) => break,
                }
            }
        })
        .map_err(|error| format!("cannot start the control thread: {error}"))?;
    Ok((rx, accept_stop))
}

#[cfg(unix)]
fn bind_control(path: &Path) -> Result<(Receiver<ControlRequest>, Arc<AtomicBool>), String> {
    use std::os::unix::net::UnixListener;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|error| format!("cannot create {}: {error}", parent.display()))?;
    }
    if path.exists() && std::os::unix::net::UnixStream::connect(path).is_ok() {
        return Err(format!(
            "a mirror-serve is already running on {}",
            path.display()
        ));
    }
    let _ = std::fs::remove_file(path);
    let listener = UnixListener::bind(path)
        .map_err(|error| format!("cannot bind {}: {error}", path.display()))?;
    let (tx, rx) = mpsc::channel();
    let accept_stop = Arc::new(AtomicBool::new(false));
    let thread_stop = Arc::clone(&accept_stop);
    listener.set_nonblocking(true).ok();
    std::thread::Builder::new()
        .name("mcl-mirror-control".to_owned())
        .spawn(move || {
            while !thread_stop.load(Ordering::Relaxed) {
                match listener.accept() {
                    Ok((stream, _)) => {
                        stream.set_nonblocking(false).ok();
                        let _ = stream.set_read_timeout(Some(CONTROL_TIMEOUT));
                        let _ = stream.set_write_timeout(Some(CONTROL_TIMEOUT));
                        let Ok(writer) = stream.try_clone() else {
                            continue;
                        };
                        serve_control(stream, writer, &tx, None);
                    }
                    Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(50));
                    }
                    Err(_) => break,
                }
            }
        })
        .map_err(|error| format!("cannot start the control thread: {error}"))?;
    Ok((rx, accept_stop))
}

/// Reads one token line (when configured) plus one command line, dispatches
/// it to the main loop, and writes the JSON answer back. Reader and writer
/// are separate because `TcpStream::try_clone` is not available on a generic
/// parameter.
fn serve_control<R: Read, W: Write>(
    reader: R,
    mut writer: W,
    sender: &mpsc::Sender<ControlRequest>,
    token: Option<&str>,
) {
    let mut reader = BufReader::new(reader);
    let mut line = String::new();
    if token.is_some() {
        if reader.read_line(&mut line).is_err() || line.trim() != token.unwrap_or_default() {
            let _ = writeln!(writer, "{{\"ok\":false,\"error\":\"invalid control token\"}}");
            return;
        }
        line.clear();
    }
    if reader.read_line(&mut line).is_err() {
        return;
    }
    let command = MirrorCommand::decode(line.trim());
    let (answer_tx, answer_rx) = mpsc::channel();
    if sender.send((command, answer_tx)).is_err() {
        let _ = writeln!(
            writer,
            "{{\"ok\":false,\"error\":\"mirror-serve is shutting down\"}}"
        );
        return;
    }
    match answer_rx.recv_timeout(CONTROL_TIMEOUT) {
        Ok(reply) => {
            let _ = writeln!(writer, "{reply}");
        }
        Err(_) => {
            let _ = writeln!(
                writer,
                "{{\"ok\":false,\"error\":\"mirror-serve did not answer in time\"}}"
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn au(keyframe: bool, len: usize) -> VideoAccessUnit {
        VideoAccessUnit {
            codec: mc_mirror::ts_demux::VideoCodec::H264,
            pts_90khz: None,
            is_keyframe: keyframe,
            annex_b: vec![0_u8; len],
        }
    }

    #[test]
    fn stopped_session_clears_the_advertised_stream_meta() {
        let shared = StreamShared::new();
        shared.set_streaming(1080, 2400, "h264");
        let (meta, _, _) = shared.stats();
        assert_eq!(meta.codec, "h264");
        assert_eq!(meta.width, 1080);
        assert_eq!(meta.height, 2400);
        // 手机端断开（Stopped 事件）→ clear_streaming → watcher 重发空 meta，
        // Host 投影 streaming=false，面板不再永远停在「投屏中 + 冻结画面」。
        shared.clear_streaming();
        let (meta, _, _) = shared.stats();
        assert_eq!(meta.codec, "");
        assert_eq!(meta.width, 0);
        assert_eq!(meta.height, 0);
    }

    #[test]
    fn ring_starts_a_new_gop_at_every_idr() {
        let mut ring = AuRingBuffer::new(RING_MAX_BYTES);
        ring.push(&au(true, 10));
        ring.push(&au(false, 5));
        ring.push(&au(false, 5));
        assert_eq!(ring.len(), 3);
        assert_eq!(ring.bytes(), 20);
        ring.push(&au(true, 7));
        assert_eq!(ring.len(), 1);
        assert!(ring.oldest_frame_is_keyframe());
        assert_eq!(ring.bytes(), 7);
    }

    #[test]
    fn ring_evicts_oldest_when_over_budget_without_an_idr() {
        let mut ring = AuRingBuffer::new(64);
        for _ in 0..10 {
            ring.push(&au(false, 20));
        }
        assert!(ring.bytes() <= 64 + 20);
        assert!(!ring.is_empty());
    }

    #[test]
    fn collect_after_reports_missed_ranges_for_resync() {
        // An IDR purge that removes frames the watcher already saw is not a
        // resync: the newest AU starts its own GOP and decodes standalone.
        let mut ring = AuRingBuffer::new(RING_MAX_BYTES);
        ring.push(&au(true, 4));
        ring.push(&au(false, 4));
        let last = ring.newest_seq();
        ring.push(&au(true, 4));
        let (behind, frames) = ring.collect_after(last);
        assert!(!behind);
        assert_eq!(frames.len(), 1);
        assert!(frames[0].keyframe);

        // Eviction that silently drops frames the watcher never received is a
        // resync: the watcher must restart from the oldest buffered frame.
        // Seven 10-byte frames in a 40-byte ring evict seq 1..=3, so a watcher
        // parked at seq 1 has missed a real range.
        let mut ring = AuRingBuffer::new(40);
        for _ in 0..7 {
            ring.push(&au(false, 10));
        }
        let (behind, frames) = ring.collect_after(1);
        assert!(behind);
        assert_eq!(frames.len(), ring.len());
        assert_eq!(frames[0].seq, ring.oldest_seq());
    }

    #[test]
    fn commands_round_trip_through_json() {
        for command in [
            MirrorCommand::Status,
            MirrorCommand::MirrorStop,
            MirrorCommand::Input(InputAction::Tap { x: 10, y: 20 }),
            MirrorCommand::Input(InputAction::Swipe { x1: 1, y1: 2, x2: 3, y2: 4, ms: 250 }),
            MirrorCommand::Input(InputAction::LongPress { x: 5, y: 6, ms: 800 }),
            MirrorCommand::Input(InputAction::Text { text: "你好".to_owned() }),
            MirrorCommand::Input(InputAction::Key { code: 4 }),
            MirrorCommand::Input(InputAction::Nav { which: NavKey::Back }),
            MirrorCommand::Screenshot(PathBuf::from("C:/tmp/gop.h264")),
            MirrorCommand::StartApp("com.tencent.mm".to_owned()),
            MirrorCommand::RecentApps,
            MirrorCommand::RequestIdr,
            MirrorCommand::Shutdown,
        ] {
            assert_eq!(MirrorCommand::decode(&command.encode()).unwrap(), command);
        }
        let peer = SocketAddr::from(([192, 168, 1, 8], 7777));
        assert_eq!(
            MirrorCommand::decode(
                &MirrorCommand::MirrorStart(MirrorPeer::Address(peer)).encode()
            )
            .unwrap(),
            MirrorCommand::MirrorStart(MirrorPeer::Address(peer))
        );
        let query = MirrorCommand::MirrorStart(MirrorPeer::Query("did:ab12cd34".to_owned()));
        assert_eq!(
            MirrorCommand::decode(r#"{"command":"mirror-start","peer":"did:ab12cd34"}"#).unwrap(),
            query
        );
        assert_eq!(MirrorCommand::decode(&query.encode()).unwrap(), query);
        assert_eq!(
            MirrorCommand::decode(r#"{"command":"mirror-start","peer":"Xiaomi 15"}"#).unwrap(),
            MirrorCommand::MirrorStart(MirrorPeer::Query("Xiaomi 15".to_owned()))
        );
        assert_eq!(
            MirrorCommand::decode(r#"{"command":"devices"}"#).unwrap(),
            MirrorCommand::Devices
        );
    }

    #[test]
    fn discovery_query_targets_resolve_against_the_snapshot() {
        let devices = vec![
            DiscoveredDevice {
                did: "ab12cd34".to_owned(),
                name: "Xiaomi 15 Pro".to_owned(),
                ip: "192.168.1.8".to_owned(),
                port: 7788,
                account_hash: Some("A1B2".to_owned()),
            },
            DiscoveredDevice {
                did: "ef56gh78".to_owned(),
                name: "Redmi K70".to_owned(),
                ip: "192.168.1.9".to_owned(),
                port: 7788,
                account_hash: None,
            },
        ];
        let address = |device: &DiscoveredDevice| {
            resolve_peer(&device.did, &devices).expect("did resolves")
        };
        assert_eq!(address(&devices[0]).to_string(), "192.168.1.8:7788");
        // Case-insensitive and substring matching for both did and name.
        assert_eq!(
            resolve_peer("did:AB12", &devices).map(|addr| addr.to_string()),
            Some("192.168.1.8:7788".to_owned())
        );
        assert_eq!(
            resolve_peer("name:k70", &devices).map(|addr| addr.to_string()),
            Some("192.168.1.9:7788".to_owned())
        );
        assert_eq!(
            resolve_peer("xiaomi", &devices).map(|addr| addr.to_string()),
            Some("192.168.1.8:7788".to_owned())
        );
        // Unknown and malformed queries resolve to nothing.
        assert_eq!(resolve_peer("did:zzzz", &devices), None);
        assert_eq!(resolve_peer("name:", &devices), None);
        assert_eq!(resolve_peer("  ", &devices), None);
        assert_eq!(resolve_peer("nothing matches", &devices), None);
    }

    #[test]
    fn devices_reply_exposes_the_advertised_account_hash() {
        let with_hash = device_json(&DiscoveredDevice {
            did: "ab12cd34".to_owned(),
            name: "Xiaomi 15 Pro".to_owned(),
            ip: "192.168.1.8".to_owned(),
            port: 7788,
            account_hash: Some("A1B2".to_owned()),
        });
        assert_eq!(with_hash["account_hash"], json!("A1B2"));

        // No advert yet: the field is present but null, so clients can tell
        // "unknown" apart from a hash that simply differs.
        let without_hash = device_json(&DiscoveredDevice {
            did: "ef56gh78".to_owned(),
            name: "Redmi K70".to_owned(),
            ip: "192.168.1.9".to_owned(),
            port: 7788,
            account_hash: None,
        });
        assert_eq!(without_hash["account_hash"], Value::Null);
    }

    #[test]
    fn malformed_commands_are_rejected_with_a_reason() {
        assert!(MirrorCommand::decode("not json").unwrap_err().contains("JSON"));
        assert!(MirrorCommand::decode("{}").unwrap_err().contains("command"));
        assert!(
            MirrorCommand::decode(r#"{"command":"input","kind":"tap"}"#)
                .unwrap_err()
                .contains('x')
        );
        assert!(
            MirrorCommand::decode(r#"{"command":"input","kind":"nav","which":"power"}"#)
                .unwrap_err()
                .contains("unknown nav key")
        );
    }
}
