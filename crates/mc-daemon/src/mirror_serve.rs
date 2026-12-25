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
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use mc_discovery::browser::Browser;
use mc_mirror::ts_demux::VideoAccessUnit;

use crate::native_mirror::{
    MirrorController, MirrorInputCommand, MirrorOptions, MirrorStateEvent, PhoneApp, query_recent,
};

/// How long a control client waits for an answer.
pub const CONTROL_TIMEOUT: Duration = Duration::from_secs(15);

/// One decoded control request plus the channel its answer travels back on.
type ControlRequest = (Result<MirrorRequest, String>, mpsc::Sender<Value>);

/// Upper bound for the current-GOP ring. A full 1080x2400 GOP at high
/// bitrate is a few megabytes; the headroom rides out bursty IDRs.
const RING_MAX_BYTES: usize = 12 * 1024 * 1024;

/// Touch interpolation step budget for synthesized swipes: at most this many
/// `Move` events between down and up, so a 5-second swipe does not enqueue
/// thousands of frames.
const SWIPE_MAX_STEPS: usize = 64;

/// 控制权租约 TTL：超过 30 秒无 owner 命令视为过期（其他客户端可接管）。
const LEASE_TTL_MS: u64 = 30_000;
/// 「真新帧」屏障的安全余量（毫秒）：输入发送时刻之后再多等一拍，覆盖手机
/// 输入注入到画面更新的固有延迟；待真机标定。
const SETTLE_MARGIN_MS: i64 = 250;
/// PTS 偏移窗口时间跨度（毫秒）。
const OFFSET_WINDOW_MS: u64 = 10_000;
/// PTS 偏移窗口最大样本数（帧）。
const OFFSET_WINDOW_MAX_FRAMES: usize = 240;
/// `capture` 默认等待新帧的超时（毫秒）。
const CAPTURE_DEFAULT_TIMEOUT_MS: u64 = 2_000;
/// `capture` 允许的最大等待（毫秒）：不超过 control 单命令超时预算。
const CAPTURE_MAX_TIMEOUT_MS: u64 = 15_000;
/// `input` 手势时长（ms）上限：手势在 control 主循环里同步 sleep，必须封顶，
/// 否则一个超长 `ms` 会阻塞所有后续命令并拖过租约 TTL。上层（guest/host）同值校验。
pub const INPUT_MAX_DURATION_MS: u64 = 2_000;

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
    /// Phone 90 kHz presentation timestamp, when the demuxer parsed one.
    pub pts_90khz: Option<u64>,
    /// Daemon monotonic receive time (milliseconds) used for offset estimation.
    pub recv_mono_ms: u64,
}

/// Process-local monotonic clock in milliseconds.
fn monotonic_ms() -> u64 {
    static START: std::sync::OnceLock<Instant> = std::sync::OnceLock::new();
    let elapsed = START.get_or_init(Instant::now).elapsed();
    u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
}

/// Offset of one received video frame in the phone-to-daemon clock domain:
/// `recv_mono_ms - pts_ms`. Negative when the phone clock runs ahead.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct OffsetSample {
    recv_mono_ms: u64,
    offset_ms: i64,
}

/// Computes the fresh-frame barrier in 90 kHz PTS units from an input send
/// time, the settle margin and the minimum observed offset.
fn compute_fresh_barrier_90k(
    sent_mono_ms: u64,
    settle_margin_ms: i64,
    min_offset_ms: i64,
) -> u64 {
    let sent = i64::try_from(sent_mono_ms).unwrap_or(i64::MAX);
    let barrier_ms = sent
        .saturating_add(settle_margin_ms)
        .saturating_sub(min_offset_ms)
        .max(0);
    u64::try_from(barrier_ms)
        .unwrap_or(0)
        .saturating_mul(90)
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
    pub fn push(&mut self, au: &VideoAccessUnit, recv_mono_ms: u64) {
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
            pts_90khz: au.pts_90khz,
            recv_mono_ms,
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

    /// Clones the decodable part of the current GOP, starting at the first
    /// keyframe. Eviction without an IDR can leave delta frames at the head;
    /// those are undecodable for a fresh consumer, so they are skipped and an
    /// empty list tells the caller to wait for the next IDR.
    #[must_use]
    pub fn gop_frames(&self) -> Vec<AuFrame> {
        let Some(start) = self.entries.iter().position(|frame| frame.keyframe) else {
            return Vec::new();
        };
        self.entries.iter().skip(start).cloned().collect()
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
    /// 最近 10 秒 / 240 帧的「接收时刻 - PTS」偏移样本，用于真新帧屏障。
    offsets: Mutex<VecDeque<OffsetSample>>,
    settle_margin_ms: i64,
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
            offsets: Mutex::new(VecDeque::new()),
            settle_margin_ms: SETTLE_MARGIN_MS,
        }
    }

    /// Records one offset sample and evicts samples older than the sliding
    /// window (10 s or 240 frames).
    fn push_offset(&self, recv_mono_ms: u64, offset_ms: i64) {
        let mut window = self.offsets.lock().expect("offsets mutex");
        window.push_back(OffsetSample {
            recv_mono_ms,
            offset_ms,
        });
        while window.len() > OFFSET_WINDOW_MAX_FRAMES {
            window.pop_front();
        }
        while window
            .front()
            .is_some_and(|sample| sample.recv_mono_ms + OFFSET_WINDOW_MS < recv_mono_ms)
        {
            window.pop_front();
        }
    }

    /// Minimum `recv_mono_ms - pts_ms` over the sliding window (= the
    /// least-queued sample); `None` until a frame with PTS has arrived.
    #[must_use]
    pub fn min_offset_ms(&self) -> Option<i64> {
        self.offsets
            .lock()
            .expect("offsets mutex")
            .iter()
            .map(|sample| sample.offset_ms)
            .min()
    }

    /// Fresh-frame barrier for an input sent at `sent_mono_ms`, when PTS
    /// samples are available.
    #[must_use]
    pub fn fresh_barrier_90k(&self, sent_mono_ms: u64) -> Option<u64> {
        let min_offset = self.min_offset_ms()?;
        Some(compute_fresh_barrier_90k(
            sent_mono_ms,
            self.settle_margin_ms,
            min_offset,
        ))
    }

    /// Records one access unit and wakes every stream consumer.
    fn push_video(&self, au: &VideoAccessUnit) {
        let recv = monotonic_ms();
        if let Some(pts) = au.pts_90khz {
            let pts_ms = i64::try_from(pts / 90).unwrap_or(i64::MAX);
            let recv_ms = i64::try_from(recv).unwrap_or(i64::MAX);
            self.push_offset(recv, recv_ms.saturating_sub(pts_ms));
        }
        {
            let mut ring = self.ring.lock().expect("ring mutex");
            ring.push(au, recv);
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

    /// Clears the advertised header plus all per-session video state when the
    /// mirror session ends on the phone side or is replaced by a new session.
    /// Watchers immediately receive the empty meta frame, which tells the host
    /// to re-project `streaming: false`; clearing the ring and offset window
    /// keeps the old GOP from leaking into a new session or a late watcher.
    fn clear_streaming(&self) {
        self.offsets.lock().expect("offsets mutex").clear();
        {
            let mut ring = self.ring.lock().expect("ring mutex");
            ring.entries.clear();
            ring.bytes = 0;
        }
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

    /// Clones the decodable current GOP plus the advertised stream header, for
    /// callers that decode a screenshot on their own.
    pub fn latest_gop(&self) -> (Vec<AuFrame>, StreamMeta) {
        let meta = self.meta.lock().expect("meta mutex").0.clone();
        let ring = self.ring.lock().expect("ring mutex");
        (ring.gop_frames(), meta)
    }

    /// Newest handed-out frame sequence number.
    #[must_use]
    pub fn newest_seq(&self) -> u64 {
        self.ring.lock().expect("ring mutex").newest_seq()
    }

    /// Waits until a frame with `pts_90khz >= barrier_90k` arrives; returns
    /// the GOP prefix through the newest such frame (the newest qualifying
    /// frame is the return target, earlier qualifying frames only references).
    /// On timeout the whole current GOP is returned with `fresh = false`.
    fn wait_fresh_capture(
        &self,
        barrier_90k: u64,
        timeout_ms: u64,
    ) -> Result<CaptureFrames, String> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let mut ring = self.ring.lock().expect("ring mutex");
        loop {
            let meta = self.meta.lock().expect("meta mutex").0.clone();
            // 只从可解码的 GOP（头部为关键帧）里取目标帧：IDR 被逐出后剩余
            // delta 帧无法独立解码，继续等下一个 IDR（清空 ring 并重建 GOP）。
            if ring.oldest_frame_is_keyframe()
                && let Some(index) = ring
                    .entries
                    .iter()
                    .rposition(|frame| frame.pts_90khz.is_some_and(|pts| pts >= barrier_90k))
            {
                let target_pts = ring.entries[index].pts_90khz;
                let frames: Vec<AuFrame> = ring.entries.iter().take(index + 1).cloned().collect();
                return Ok(CaptureFrames {
                    frames,
                    meta,
                    target_pts,
                    fresh: CaptureFreshness::Fresh,
                });
            }
            let now = Instant::now();
            if now >= deadline {
                let Some(last) = ring.entries.back() else {
                    return Err("no video buffered yet (is the mirror session streaming?)".to_owned());
                };
                if !ring.oldest_frame_is_keyframe() {
                    return Err(
                        "no decodable GOP buffered yet (waiting for the next IDR)".to_owned(),
                    );
                }
                return Ok(CaptureFrames {
                    frames: ring.entries.iter().cloned().collect(),
                    meta,
                    target_pts: last.pts_90khz,
                    fresh: CaptureFreshness::Stale,
                });
            }
            let (guard, _) = self
                .cond
                .wait_timeout(ring, deadline.saturating_duration_since(now))
                .expect("ring condvar");
            ring = guard;
        }
    }

    /// Degraded capture when PTS is unavailable: waits for a keyframe whose
    /// sequence is newer than `baseline_seq` (an IDR requested after the
    /// input). On timeout returns the newest buffered frame with
    /// `fresh = false`.
    fn wait_degraded_capture(
        &self,
        baseline_seq: u64,
        timeout_ms: u64,
    ) -> Result<CaptureFrames, String> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let mut ring = self.ring.lock().expect("ring mutex");
        loop {
            let meta = self.meta.lock().expect("meta mutex").0.clone();
            if !ring.is_empty()
                && ring.oldest_frame_is_keyframe()
                && ring.oldest_seq() > baseline_seq
            {
                let target_pts = ring.entries.back().and_then(|frame| frame.pts_90khz);
                return Ok(CaptureFrames {
                    frames: ring.entries.iter().cloned().collect(),
                    meta,
                    target_pts,
                    fresh: CaptureFreshness::Degraded,
                });
            }
            let now = Instant::now();
            if now >= deadline {
                let Some(last) = ring.entries.back() else {
                    return Err("no video buffered yet (is the mirror session streaming?)".to_owned());
                };
                if !ring.oldest_frame_is_keyframe() {
                    return Err(
                        "no decodable GOP buffered yet (waiting for the next IDR)".to_owned(),
                    );
                }
                return Ok(CaptureFrames {
                    frames: ring.entries.iter().cloned().collect(),
                    meta,
                    target_pts: last.pts_90khz,
                    fresh: CaptureFreshness::Stale,
                });
            }
            let (guard, _) = self
                .cond
                .wait_timeout(ring, deadline.saturating_duration_since(now))
                .expect("ring condvar");
            ring = guard;
        }
    }
}

/// Freshness of a `capture` result.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CaptureFreshness {
    /// 等待到了 `pts >= barrier` 的新帧。
    Fresh,
    /// 超时，返回当前最新帧。
    Stale,
    /// PTS 不可用，经 `request-idr` 兜底等到新 IDR。
    Degraded,
}

impl CaptureFreshness {
    fn as_json(self) -> Value {
        match self {
            Self::Fresh => json!(true),
            Self::Stale => json!(false),
            Self::Degraded => json!("degraded"),
        }
    }
}

/// Buffered GOP slice chosen by `capture`.
struct CaptureFrames {
    frames: Vec<AuFrame>,
    meta: StreamMeta,
    target_pts: Option<u64>,
    fresh: CaptureFreshness,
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
    let mut last_meta_gen: Option<u64> = None;
    let mut last_seq = 0_u64;
    loop {
        let (meta, frames, video_active) = {
            let ring = shared.ring.lock().expect("ring mutex");
            let (meta, meta_gen) = shared.meta.lock().expect("meta mutex").clone();
            let has_video = !meta.codec.is_empty() && meta.width > 0 && meta.height > 0;
            if last_meta_gen != Some(meta_gen) {
                // 新连接或 meta 变化：必须先发 meta，再从当前 GOP 的关键帧起发 AU。
                last_meta_gen = Some(meta_gen);
                last_seq = 0;
                let frames = if has_video {
                    ring.gop_frames()
                } else {
                    Vec::new()
                };
                (Some(meta), frames, has_video)
            } else if !has_video {
                (None, Vec::new(), false)
            } else {
                let (behind, mut frames) = ring.collect_after(last_seq);
                if behind {
                    // 消费端错过了被丢弃的范围：从当前 GOP 的关键帧重同步。
                    frames = ring.gop_frames();
                    if frames.is_empty() {
                        // 被逐出后头部已无关键帧，跳过不可解码片段等下一个 IDR。
                        last_seq = ring.newest_seq();
                    }
                }
                (None, frames, true)
            }
        };
        if let Some(meta) = meta {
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
        if video_active && guard.newest_seq() > last_seq {
            continue;
        }
        let sent_meta_gen = last_meta_gen;
        let _ = shared
            .cond
            .wait_timeout_while(guard, Duration::from_millis(500), |ring| {
                if !shared
                    .meta
                    .lock()
                    .is_ok_and(|meta| Some(meta.1) == sent_meta_gen)
                {
                    return false;
                }
                !video_active || ring.newest_seq() <= last_seq
            })
            .expect("ring condvar");
    }
}

/// One control-plane request from a local client (the `YCode` host).
///
/// `client` identifies the caller for lease ownership; all control-plane
/// commands may carry it and default to `"default"` when omitted.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MirrorRequest {
    /// Calling client id (optional on the wire).
    pub client: Option<String>,
    /// Decoded command payload.
    pub command: MirrorCommand,
}

impl MirrorRequest {
    /// Decodes one JSON line into a request (extracts `client` first).
    pub fn decode(line: &str) -> Result<Self, String> {
        let value: Value =
            serde_json::from_str(line).map_err(|error| format!("invalid JSON: {error}"))?;
        let client = match value.get("client") {
            None | Some(Value::Null) => None,
            Some(Value::String(client)) => Some(client.clone()),
            Some(_) => return Err("client must be a string".to_owned()),
        };
        let command = MirrorCommand::decode_value(&value)?;
        Ok(Self { client, command })
    }

    /// Encodes the request as the one line a client writes.
    #[must_use]
    pub fn encode(&self) -> String {
        let mut value: Value =
            serde_json::from_str(&self.command.encode()).unwrap_or_else(|_| json!({}));
        if let Some(client) = &self.client
            && let Some(object) = value.as_object_mut()
        {
            object.insert("client".to_owned(), json!(client));
        }
        value.to_string()
    }
}

/// Control-plane lease owner: the only client allowed to mutate the phone
/// while the lease is active.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Lease {
    client: String,
    last_seen_mono: u64,
    pointer: Option<(u32, u32)>,
    pointer_resolution: Option<(u32, u32)>,
}

/// Mutable control-plane state owned by the mirror-serve main loop.
#[derive(Debug, Default)]
struct ControlState {
    lease: Option<Lease>,
}

/// Normalizes an optional wire client id to the lease key.
fn normalize_client(client: Option<&str>) -> String {
    client
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map_or_else(|| "default".to_owned(), str::to_owned)
}

fn busy_reply(owner: Option<(&str, u64)>) -> Value {
    let owner = owner.map_or(Value::Null, |(client, last_seen_mono)| {
        json!({"client": client, "last_seen_ms": last_seen_mono})
    });
    json!({"ok": false, "error": "busy", "owner": owner})
}

impl ControlState {
    /// Returns the active lease, dropping it when its TTL elapsed.
    fn active_lease(&mut self, now: u64) -> Option<&mut Lease> {
        let expired = self
            .lease
            .as_ref()
            .is_some_and(|lease| now.saturating_sub(lease.last_seen_mono) > LEASE_TTL_MS);
        if expired {
            self.lease = None;
        }
        self.lease.as_mut()
    }

    /// Current active owner for `status` replies (drops an expired lease).
    fn owner_info(&mut self, now: u64) -> Option<(String, u64)> {
        self.active_lease(now)
            .map(|lease| (lease.client.clone(), lease.last_seen_mono))
    }

    /// Checks whether `client` could acquire the lease without mutating it.
    /// `mirror-start` uses this before stopping the current controller so a
    /// rejected takeover never interrupts the existing session.
    fn ensure_acquirable(&mut self, client: Option<&str>, now: u64) -> Result<(), Value> {
        let id = normalize_client(client);
        if let Some(lease) = self.active_lease(now)
            && lease.client != id
        {
            let owner = (lease.client.clone(), lease.last_seen_mono);
            return Err(busy_reply(Some((owner.0.as_str(), owner.1))));
        }
        Ok(())
    }

    /// Acquires the lease for `mirror-start`; refuses when another client
    /// still holds an unexpired lease. Resets the pointer for a new session.
    fn acquire(&mut self, client: Option<&str>, now: u64) -> Result<(), Value> {
        let id = normalize_client(client);
        if let Some(lease) = self.active_lease(now) {
            if lease.client != id {
                let owner = (lease.client.clone(), lease.last_seen_mono);
                return Err(busy_reply(Some((owner.0.as_str(), owner.1))));
            }
            lease.last_seen_mono = now;
            lease.pointer = None;
            lease.pointer_resolution = None;
            return Ok(());
        }
        self.lease = Some(Lease {
            client: id,
            last_seen_mono: now,
            pointer: None,
            pointer_resolution: None,
        });
        Ok(())
    }

    /// Refreshes `last_seen` when the caller is the active owner.
    fn touch_owner(&mut self, client: Option<&str>, now: u64) {
        let id = normalize_client(client);
        if let Some(lease) = self.active_lease(now)
            && lease.client == id
        {
            lease.last_seen_mono = now;
        }
    }

    /// Requires an active lease owned by `client`, refreshing `last_seen`.
    fn check_owner(&mut self, client: Option<&str>, now: u64) -> Result<(), Value> {
        let id = normalize_client(client);
        let Some(lease) = self.active_lease(now) else {
            return Err(busy_reply(None));
        };
        if lease.client != id {
            let owner = (lease.client.clone(), lease.last_seen_mono);
            return Err(busy_reply(Some((owner.0.as_str(), owner.1))));
        }
        lease.last_seen_mono = now;
        Ok(())
    }

    /// Stores the pointer in the active lease (caller already checked owner).
    fn set_pointer(
        &mut self,
        client: Option<&str>,
        now: u64,
        x: u32,
        y: u32,
        resolution: (u32, u32),
    ) -> Result<(), Value> {
        let id = normalize_client(client);
        let Some(lease) = self.active_lease(now) else {
            return Err(busy_reply(None));
        };
        if lease.client != id {
            let owner = (lease.client.clone(), lease.last_seen_mono);
            return Err(busy_reply(Some((owner.0.as_str(), owner.1))));
        }
        lease.last_seen_mono = now;
        lease.pointer = Some((x, y));
        lease.pointer_resolution = Some(resolution);
        Ok(())
    }

    /// Pointer for `capture {pointer:true}`; cleared when resolution changed.
    fn capture_pointer(&mut self, now: u64, resolution: (u32, u32)) -> Option<(u32, u32)> {
        let lease = self.active_lease(now)?;
        if lease.pointer_resolution != Some(resolution) {
            lease.pointer = None;
            lease.pointer_resolution = None;
            return None;
        }
        lease
            .pointer
            .filter(|&(x, y)| x < resolution.0 && y < resolution.1)
    }

    /// Releases the lease for `lease-release` (owner only; no lease is a no-op).
    fn release(&mut self, client: Option<&str>, now: u64) -> Result<(), Value> {
        let id = normalize_client(client);
        let Some(lease) = self.active_lease(now) else {
            return Ok(());
        };
        if lease.client != id {
            let owner = (lease.client.clone(), lease.last_seen_mono);
            return Err(busy_reply(Some((owner.0.as_str(), owner.1))));
        }
        self.lease = None;
        Ok(())
    }

    /// Unconditionally clears the lease (session stop / session end).
    fn clear(&mut self) {
        self.lease = None;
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
    /// Wait for a fresh frame after `barrier_90k` (or request an IDR when
    /// PTS is unavailable) and return it as an inline base64 PNG.
    Capture {
        /// PTS barrier in 90 kHz units from a previous `input` reply.
        barrier_90k: Option<u64>,
        /// Maximum wait before falling back to the newest frame.
        timeout_ms: u64,
        /// Whether to overlay the lease's pointer on the returned PNG.
        pointer: bool,
    },
    /// Store the pointer position in the active lease (owner only).
    PointerMove {
        /// X pixel coordinate.
        x: u32,
        /// Y pixel coordinate.
        y: u32,
    },
    /// Release the control lease held by this client.
    LeaseRelease,
    /// Start an app by package name on a phone virtual display.
    StartApp(String),
    /// List the phone's recent apps (name/package only; icons are not sent).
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

/// Stable 16-hex device fingerprint: first 8 bytes of SHA-256(did UTF-8).
fn device_hash(did: &str) -> String {
    use std::fmt::Write as _;
    let digest = Sha256::digest(did.as_bytes());
    let mut out = String::with_capacity(16);
    for byte in &digest[..8] {
        let _ = write!(out, "{byte:02x}");
    }
    out
}

/// JSON shape of one `devices` reply entry (kept testable in isolation).
fn device_json(device: &DiscoveredDevice) -> Value {
    json!({
        "did": device.did,
        "hash": device_hash(&device.did),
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
    pub fn decode(line: &str) -> Result<Self, String> {
        let value: Value =
            serde_json::from_str(line).map_err(|error| format!("invalid JSON: {error}"))?;
        Self::decode_value(&value)
    }

    /// Decodes an already-parsed JSON value (shared with [`MirrorRequest`],
    /// which strips the optional `client` field first).
    #[allow(clippy::too_many_lines)]
    fn decode_value(value: &Value) -> Result<Self, String> {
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
        let default_duration = |key: &str, fallback: u64| -> Result<u64, String> {
            match value.get(key) {
                None | Some(Value::Null) => Ok(fallback),
                Some(raw) => {
                    let ms = raw
                        .as_u64()
                        .ok_or_else(|| format!("invalid {key}"))?;
                    if ms > INPUT_MAX_DURATION_MS {
                        return Err(format!(
                            "{key} must be at most {INPUT_MAX_DURATION_MS} ms"
                        ));
                    }
                    Ok(if ms == 0 { fallback } else { ms })
                }
            }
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
                        ms: default_duration("ms", 300)?,
                    },
                    "long_press" | "long-press" => InputAction::LongPress {
                        x: point("x")?,
                        y: point("y")?,
                        ms: default_duration("ms", 600)?,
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
            "capture" => {
                let barrier_90k = match value.get("barrier_90k") {
                    None | Some(Value::Null) => None,
                    Some(raw) => Some(
                        raw.as_u64()
                            .ok_or_else(|| "invalid barrier_90k".to_owned())?,
                    ),
                };
                let timeout_ms = number("timeout_ms", CAPTURE_DEFAULT_TIMEOUT_MS)
                    .min(CAPTURE_MAX_TIMEOUT_MS);
                let pointer = value
                    .get("pointer")
                    .and_then(Value::as_bool)
                    .unwrap_or(false);
                Ok(Self::Capture {
                    barrier_90k,
                    timeout_ms,
                    pointer,
                })
            }
            "pointer-move" => {
                let coordinate = |key: &str| -> Result<u32, String> {
                    value
                        .get(key)
                        .and_then(Value::as_u64)
                        .and_then(|raw| u32::try_from(raw).ok())
                        .ok_or_else(|| format!("missing or invalid {key}"))
                };
                Ok(Self::PointerMove {
                    x: coordinate("x")?,
                    y: coordinate("y")?,
                })
            }
            "lease-release" => Ok(Self::LeaseRelease),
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
            Self::Capture {
                barrier_90k,
                timeout_ms,
                pointer,
            } => {
                let mut body = json!({
                    "command": "capture",
                    "timeout_ms": timeout_ms,
                    "pointer": pointer,
                });
                if let Some(barrier) = barrier_90k {
                    body["barrier_90k"] = json!(barrier);
                }
                body.to_string()
            }
            Self::PointerMove { x, y } => {
                json!({"command": "pointer-move", "x": x, "y": y}).to_string()
            }
            Self::LeaseRelease => json!({"command": "lease-release"}).to_string(),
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
    control_request_with_client(
        path,
        &MirrorRequest {
            client: None,
            command: command.clone(),
        },
    )
}

/// Sends one request (command + optional client id) to a running
/// `mcl mirror-serve` and returns its JSON answer.
pub fn control_request_with_client(path: &Path, request: &MirrorRequest) -> Result<Value, String> {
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
        .write_all(request.encode().as_bytes())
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
    let control: Arc<Mutex<ControlState>> = Arc::new(Mutex::new(ControlState::default()));
    let start_control = Arc::clone(&control);
    // 最近一次 TrustStatus 的锁屏投影；会话重启时先重置为 false，直到新事件到达。
    let locked = Arc::new(AtomicBool::new(false));
    let start_locked = Arc::clone(&locked);
    let mirror_start = move |peer: SocketAddr, client: Option<&str>| -> Value {
        // 租约校验先于停旧会话：被其他客户端占用时不打断现有投屏。
        if let Err(busy) = start_control
            .lock()
            .expect("control mutex")
            .ensure_acquirable(client, monotonic_ms())
        {
            return busy;
        }
        let mut guard = start_session.lock().expect("session mutex");
        // A live session owns the phone's single mirror slot; restart from
        // scratch rather than racing two controllers against one peer.
        if let Some(mut current) = guard.take() {
            // stop() 会 join worker，旧会话的 Stopped 回调在返回前执行并清理租约与流状态。
            current.stop();
        }
        // 旧会话清理后显式重置流状态与锁屏投影，再为新会话获取租约：
        // 旧 Stopped 回调不会清掉新租约。
        control_shared.clear_streaming();
        start_locked.store(false, Ordering::SeqCst);
        if let Err(busy) = start_control
            .lock()
            .expect("control mutex")
            .acquire(client, monotonic_ms())
        {
            return busy;
        }
        // 新会话开始：清掉上一次会话留下的事件（含 stop 触发的 Stopped），
        // 否则 Host 会把旧的失败原因当成这次会话的结果。
        *start_status.lock().expect("status mutex") = None;
        let video_shared = Arc::clone(&control_shared);
        let state_shared = Arc::clone(&control_shared);
        let status_slot = Arc::clone(&start_status);
        let seq_slot = Arc::clone(&start_seq);
        let stop_control = Arc::clone(&start_control);
        let locked_slot = Arc::clone(&start_locked);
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
                    MirrorStateEvent::TrustStatus { locked, .. } => {
                        locked_slot.store(*locked, Ordering::SeqCst);
                    }
                    // 手机端断开/锁屏/网络断：会话结束。清出租约、流 meta 与
                    // GOP ring；watcher 立即收到空 meta 帧 → Host 投影
                    // streaming=false → 面板退出画面回到设备列表。不动
                    // session：回调运行在 controller 线程内，take 会在此线程
                    // 里 drop controller。
                    MirrorStateEvent::Stopped { .. } => {
                        state_shared.clear_streaming();
                        stop_control.lock().expect("control mutex").clear();
                        locked_slot.store(false, Ordering::SeqCst);
                    }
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
        let _ = mirror_start(peer, None);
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
        let (request, answer) = match command_rx.recv_timeout(Duration::from_millis(300)) {
            Ok(request) => request,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => break,
        };
        let reply = match request {
            Ok(request) => handle_command(
                request,
                &session,
                &status,
                &state_seq,
                probe.as_ref(),
                &stream_shared,
                &control,
                &locked,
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
    control.lock().expect("control mutex").clear();
    discovery_stop.store(true, Ordering::SeqCst);
    accept_stop.store(true, Ordering::Relaxed);
    let _ = std::fs::remove_file(&control_path);
    let _ = std::fs::remove_file(&stream_path);
    Ok(())
}

#[allow(clippy::too_many_lines, clippy::too_many_arguments)]
fn handle_command(
    request: MirrorRequest,
    session: &Arc<Mutex<Option<MirrorController>>>,
    status: &Arc<Mutex<Option<Value>>>,
    state_seq: &Arc<AtomicU64>,
    probe: Option<&AccountProbe>,
    shared: &Arc<StreamShared>,
    control: &Arc<Mutex<ControlState>>,
    locked: &Arc<AtomicBool>,
    stop: &AtomicBool,
    mirror_start: &dyn Fn(SocketAddr, Option<&str>) -> Value,
    devices: &Mutex<Vec<DiscoveredDevice>>,
) -> Value {
    let now = monotonic_ms();
    let client = request.client.as_deref();
    // owner 的任意命令刷新租约活动时间；过期租约在这里被清掉。
    control
        .lock()
        .expect("control mutex")
        .touch_owner(client, now);
    match request.command {
        MirrorCommand::Status => {
            let (meta, frames, bytes) = shared.stats();
            let running = session.lock().expect("session mutex").is_some();
            let owner = control
                .lock()
                .expect("control mutex")
                .owner_info(now)
                .map(|(client, last_seen_ms)| {
                    json!({"client": client, "last_seen_ms": last_seen_ms})
                });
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
                "control": owner,
                "locked": locked.load(Ordering::SeqCst),
            })
        }
        MirrorCommand::Devices => {
            let snapshot = devices.lock().expect("discovery mutex");
            let devices: Vec<Value> = snapshot.iter().map(device_json).collect();
            json!({"ok": true, "devices": devices})
        }
        MirrorCommand::MirrorStart(peer) => match peer {
            MirrorPeer::Address(address) => mirror_start(address, client),
            MirrorPeer::Query(target) => match wait_discovered_peer(&target, devices) {
                Ok(address) => mirror_start(address, client),
                Err(error) => json!({"ok": false, "error": error}),
            },
        },
        MirrorCommand::MirrorStop => {
            // 关闭会话无条件释放租约并清指针；stop() join worker 后显式清空
            // 流 meta / GOP ring / offsets，确保无会话时也不残留旧帧。
            control.lock().expect("control mutex").clear();
            let stopped = {
                let mut guard = session.lock().expect("session mutex");
                if let Some(mut controller) = guard.take() {
                    controller.stop();
                    true
                } else {
                    false
                }
            };
            shared.clear_streaming();
            locked.store(false, Ordering::SeqCst);
            json!({"ok": true, "stopped": stopped})
        }
        MirrorCommand::Input(action) => {
            let guard = session.lock().expect("session mutex");
            let Some(controller) = guard.as_ref() else {
                return json!({"ok": false, "error": "mirror session is not running"});
            };
            if let Err(busy) = control.lock().expect("control mutex").check_owner(client, now) {
                return busy;
            }
            let (meta, _, _) = shared.stats();
            if let Err(error) = validate_action_points(&action, (meta.width, meta.height)) {
                return json!({"ok": false, "error": error});
            }
            match dispatch_action(controller, &action) {
                Ok(()) => {
                    // barrier 在输入注入完成后按发送时刻计算：长按/滑动结束后的
                    // 新画面才会满足 pts >= barrier，中途帧不会被误当返回帧。
                    let sent = monotonic_ms();
                    let barrier = shared.fresh_barrier_90k(sent);
                    let mut reply = json!({"ok": true});
                    if let Some(barrier) = barrier {
                        reply["fresh_barrier_90k"] = json!(barrier);
                    }
                    reply
                }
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
        MirrorCommand::Capture {
            barrier_90k,
            timeout_ms,
            pointer,
        } => {
            let guard = session.lock().expect("session mutex");
            let Some(controller) = guard.as_ref() else {
                return json!({"ok": false, "error": "mirror session is not running"});
            };
            if let Err(busy) = control.lock().expect("control mutex").check_owner(client, now) {
                return busy;
            }
            let pointer_position = if pointer {
                let (meta, _, _) = shared.stats();
                control
                    .lock()
                    .expect("control mutex")
                    .capture_pointer(now, (meta.width, meta.height))
            } else {
                None
            };
            capture_reply(
                shared,
                controller,
                barrier_90k,
                timeout_ms,
                pointer_position,
            )
        }
        MirrorCommand::PointerMove { x, y } => {
            if let Err(busy) = control.lock().expect("control mutex").check_owner(client, now) {
                return busy;
            }
            let (meta, _, _) = shared.stats();
            let resolution = (meta.width, meta.height);
            if resolution.0 == 0 || resolution.1 == 0 {
                return json!({
                    "ok": false,
                    "error": "stream size is not known yet; try again once streaming starts"
                });
            }
            if x >= resolution.0 || y >= resolution.1 {
                return json!({
                    "ok": false,
                    "error": format!(
                        "pointer ({x}, {y}) is outside the stream resolution {}x{}",
                        resolution.0, resolution.1
                    )
                });
            }
            match control
                .lock()
                .expect("control mutex")
                .set_pointer(client, now, x, y, resolution)
            {
                Ok(()) => json!({"ok": true, "pointer": {"x": x, "y": y}}),
                Err(busy) => busy,
            }
        }
        MirrorCommand::LeaseRelease => {
            match control.lock().expect("control mutex").release(client, now) {
                Ok(()) => json!({"ok": true}),
                Err(busy) => busy,
            }
        }
        MirrorCommand::StartApp(package) => {
            let guard = session.lock().expect("session mutex");
            let Some(controller) = guard.as_ref() else {
                return json!({"ok": false, "error": "mirror session is not running"});
            };
            if let Err(busy) = control.lock().expect("control mutex").check_owner(client, now) {
                return busy;
            }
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
            if let Err(busy) = control.lock().expect("control mutex").check_owner(client, now) {
                return busy;
            }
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
                            json!({"name": app.name, "package": app.package})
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
            if let Err(busy) = control.lock().expect("control mutex").check_owner(client, now) {
                return busy;
            }
            controller.request_keyframe();
            json!({"ok": true})
        }
        MirrorCommand::Shutdown => {
            stop.store(true, Ordering::SeqCst);
            json!({"ok": true, "shutdown": true})
        }
    }
}

/// Waits for a fresh frame (PTS barrier, or request-IDR fallback when PTS is
/// unavailable) and returns its PNG inline as base64.
fn capture_reply(
    shared: &StreamShared,
    controller: &MirrorController,
    barrier_90k: Option<u64>,
    timeout_ms: u64,
    pointer: Option<(u32, u32)>,
) -> Value {
    let timeout_ms = timeout_ms.clamp(50, CAPTURE_MAX_TIMEOUT_MS);
    let capture = match barrier_90k {
        Some(barrier) if shared.min_offset_ms().is_some() => {
            shared.wait_fresh_capture(barrier, timeout_ms)
        }
        _ => {
            let baseline = shared.newest_seq();
            controller.request_keyframe();
            shared.wait_degraded_capture(baseline, timeout_ms)
        }
    };
    let capture = match capture {
        Ok(capture) => capture,
        Err(error) => return json!({"ok": false, "error": error}),
    };
    match crate::mirror_screenshot::platform::decode_gop_to_png_bytes(
        &capture.frames,
        capture.meta.codec == "h264",
        capture.meta.width,
        capture.meta.height,
        pointer,
    ) {
        Ok((png, width, height)) => json!({
            "ok": true,
            "png_b64": base64::engine::general_purpose::STANDARD.encode(png),
            "width": width,
            "height": height,
            "pts_90k": capture.target_pts,
            "fresh": capture.fresh.as_json(),
        }),
        Err(error) => json!({"ok": false, "error": error}),
    }
}

/// Validates touch coordinates against the known stream resolution. Negative
/// coordinates are always rejected; upper bounds are skipped until the stream
/// header is ready (`0x0` before the first `Streaming` event).
fn validate_action_points(action: &InputAction, resolution: (u32, u32)) -> Result<(), String> {
    let known = resolution.0 > 0 && resolution.1 > 0;
    let check = |x: i32, y: i32| -> Result<(), String> {
        let (Ok(px), Ok(py)) = (u32::try_from(x), u32::try_from(y)) else {
            return Err(format!("input point ({x}, {y}) is outside the stream resolution"));
        };
        if known && (px >= resolution.0 || py >= resolution.1) {
            return Err(format!(
                "input point ({x}, {y}) is outside the stream resolution {}x{}",
                resolution.0, resolution.1
            ));
        }
        Ok(())
    };
    match action {
        InputAction::Tap { x, y } | InputAction::LongPress { x, y, .. } => check(*x, *y),
        InputAction::Swipe {
            x1, y1, x2, y2, ..
        } => {
            check(*x1, *y1)?;
            check(*x2, *y2)
        }
        InputAction::Text { .. } | InputAction::Key { .. } | InputAction::Nav { .. } => Ok(()),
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
    let request = MirrorRequest::decode(line.trim());
    let (answer_tx, answer_rx) = mpsc::channel();
    if sender.send((request, answer_tx)).is_err() {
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

    fn au_with_pts(keyframe: bool, len: usize, pts_90khz: Option<u64>) -> VideoAccessUnit {
        VideoAccessUnit {
            pts_90khz,
            ..au(keyframe, len)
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
        ring.push(&au(true, 10), 0);
        ring.push(&au(false, 5), 0);
        ring.push(&au(false, 5), 0);
        assert_eq!(ring.len(), 3);
        assert_eq!(ring.bytes(), 20);
        ring.push(&au(true, 7), 0);
        assert_eq!(ring.len(), 1);
        assert!(ring.oldest_frame_is_keyframe());
        assert_eq!(ring.bytes(), 7);
    }

    #[test]
    fn ring_evicts_oldest_when_over_budget_without_an_idr() {
        let mut ring = AuRingBuffer::new(64);
        for _ in 0..10 {
            ring.push(&au(false, 20), 0);
        }
        assert!(ring.bytes() <= 64 + 20);
        assert!(!ring.is_empty());
    }

    #[test]
    fn collect_after_reports_missed_ranges_for_resync() {
        // An IDR purge that removes frames the watcher already saw is not a
        // resync: the newest AU starts its own GOP and decodes standalone.
        let mut ring = AuRingBuffer::new(RING_MAX_BYTES);
        ring.push(&au(true, 4), 0);
        ring.push(&au(false, 4), 0);
        let last = ring.newest_seq();
        ring.push(&au(true, 4), 0);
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
            ring.push(&au(false, 10), 0);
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
            MirrorCommand::Capture {
                barrier_90k: Some(1_234_500),
                timeout_ms: 1_500,
                pointer: true,
            },
            MirrorCommand::Capture {
                barrier_90k: None,
                timeout_ms: CAPTURE_DEFAULT_TIMEOUT_MS,
                pointer: false,
            },
            MirrorCommand::PointerMove { x: 123, y: 456 },
            MirrorCommand::LeaseRelease,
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
    fn devices_reply_includes_sha256_did_prefix_hash() {
        let did = "ab12cd34";
        let expected: String = {
            let digest = Sha256::digest(did.as_bytes());
            digest[..8]
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect()
        };
        let reply = device_json(&DiscoveredDevice {
            did: did.to_owned(),
            name: "Xiaomi 15 Pro".to_owned(),
            ip: "192.168.1.8".to_owned(),
            port: 7788,
            account_hash: Some("A1B2".to_owned()),
        });
        assert_eq!(reply["hash"], json!(expected));
        assert_eq!(expected.len(), 16);
        assert_eq!(device_hash(did), expected);
        assert_ne!(device_hash(did), device_hash("ef56gh78"));
    }

    #[test]
    fn request_round_trips_with_client_and_new_commands() {
        let request = MirrorRequest {
            client: Some("desktop-host".to_owned()),
            command: MirrorCommand::Capture {
                barrier_90k: Some(42),
                timeout_ms: 2_000,
                pointer: true,
            },
        };
        let decoded = MirrorRequest::decode(&request.encode()).unwrap();
        assert_eq!(decoded, request);
        assert_eq!(decoded.client.as_deref(), Some("desktop-host"));

        // client 必须为字符串；缺省时为 None。
        assert!(MirrorRequest::decode(r#"{"command":"status","client":5}"#).is_err());
        assert_eq!(
            MirrorRequest::decode(r#"{"command":"lease-release"}"#).unwrap(),
            MirrorRequest {
                client: None,
                command: MirrorCommand::LeaseRelease,
            }
        );
    }

    #[test]
    fn control_lease_blocks_other_clients_until_release_or_ttl() {
        let mut control = ControlState::default();
        let no_lease = control.check_owner(Some("ai"), 100).unwrap_err();
        assert_eq!(no_lease["error"], "busy");
        assert!(no_lease["owner"].is_null());

        control.acquire(Some("ai"), 1_000).unwrap();
        assert!(control.check_owner(Some("ai"), 1_100).is_ok());
        let busy = control.acquire(Some("host"), 1_200).unwrap_err();
        assert_eq!(busy["error"], "busy");
        assert_eq!(busy["owner"]["client"], "ai");
        assert_eq!(busy["owner"]["last_seen_ms"], 1_100);
        assert!(control.check_owner(Some("host"), 1_200).is_err());
        assert!(control.release(Some("host"), 1_200).is_err());

        // owner 的任意命令刷新 last_seen：跨过初始 TTL 仍有效。
        control.touch_owner(Some("ai"), 20_000);
        assert!(control.check_owner(Some("ai"), 40_000).is_ok());

        // 超过 TTL 未活动：其他客户端可接手。
        let takeover = 40_000 + LEASE_TTL_MS + 1;
        control.acquire(Some("host"), takeover).unwrap();
        assert!(control.check_owner(Some("ai"), takeover + 1).is_err());

        // 释放自己的租约后不再允许受限命令。
        let now = takeover + 2;
        control.check_owner(Some("host"), now).unwrap();
        assert!(control.release(Some("host"), now).is_ok());
        assert!(control.check_owner(Some("host"), now).is_err());
    }

    #[test]
    fn pointer_is_stored_per_lease_and_cleared_on_resolution_change() {
        let mut control = ControlState::default();
        control.acquire(Some("ai"), 100).unwrap();
        assert!(
            control
                .set_pointer(Some("ai"), 110, 10, 20, (1080, 2400))
                .is_ok()
        );
        assert_eq!(control.capture_pointer(120, (1080, 2400)), Some((10, 20)));
        // 分辨率变化后清除指针，切回旧分辨率也不恢复。
        assert_eq!(control.capture_pointer(130, (720, 1600)), None);
        assert_eq!(control.capture_pointer(140, (1080, 2400)), None);
        // 越界指针即使写入也不会被采信。
        assert!(
            control
                .set_pointer(Some("ai"), 150, 2_000, 10, (1080, 2400))
                .is_ok()
        );
        assert_eq!(control.capture_pointer(160, (1080, 2400)), None);
        // 只有 owner 能设置指针。
        assert!(control.set_pointer(Some("host"), 170, 1, 2, (1080, 2400)).is_err());
    }

    #[test]
    fn push_video_preserves_pts_and_records_offset_sample() {
        let shared = StreamShared::new();
        shared.push_video(&au_with_pts(true, 4, Some(9_000)));
        shared.push_video(&au_with_pts(false, 4, None));
        let (frames, _) = shared.latest_gop();
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].pts_90khz, Some(9_000));
        assert_eq!(frames[1].pts_90khz, None);
        assert!(shared.min_offset_ms().is_some());
    }

    #[test]
    fn offset_window_evicts_by_time_and_frame_budget() {
        let shared = StreamShared::new();
        shared.push_offset(1_000, -500);
        shared.push_offset(1_500, 300);
        assert_eq!(shared.min_offset_ms(), Some(-500));
        let expected = u64::try_from(10_000_i64 + SETTLE_MARGIN_MS - (-500)).unwrap() * 90;
        assert_eq!(shared.fresh_barrier_90k(10_000), Some(expected));

        // 超过 10s 的旧样本淘汰：min 从最早样本换成新样本。
        shared.push_offset(12_000, 400);
        assert_eq!(shared.min_offset_ms(), Some(400));

        // 帧数预算 240：只保留最近 240 个样本（时间窗内）。
        let shared = StreamShared::new();
        for index in 0..300_u64 {
            shared.push_offset(index * 10, i64::try_from(index).unwrap());
        }
        assert_eq!(shared.min_offset_ms(), Some(60));
    }

    #[test]
    fn fresh_capture_waits_for_pts_barrier_and_reports_timeout() {
        let shared = StreamShared::new();
        assert!(shared.wait_fresh_capture(1, 5).is_err());

        shared.push_video(&au_with_pts(true, 4, Some(100 * 90)));
        shared.push_video(&au_with_pts(false, 4, Some(200 * 90)));
        shared.push_video(&au_with_pts(false, 4, Some(300 * 90)));

        let capture = shared.wait_fresh_capture(250 * 90, 100).unwrap();
        assert_eq!(capture.fresh, CaptureFreshness::Fresh);
        assert_eq!(capture.target_pts, Some(300 * 90));
        assert_eq!(capture.frames.len(), 3);

        let stale = shared.wait_fresh_capture(999 * 90, 20).unwrap();
        assert_eq!(stale.fresh, CaptureFreshness::Stale);
        assert_eq!(stale.target_pts, Some(300 * 90));
        assert_eq!(stale.frames.len(), 3);
    }

    #[test]
    fn fresh_capture_waits_for_the_next_keyframe_after_idr_eviction() {
        let shared = StreamShared::new();
        shared.set_streaming(1080, 2400, "h264");
        // 把 ring 压到只能装两帧：第三帧到达时逐出头部 IDR，只剩 delta 帧。
        shared.ring.lock().unwrap().max_bytes = 8;
        shared.push_video(&au_with_pts(true, 4, Some(100 * 90)));
        shared.push_video(&au_with_pts(false, 4, Some(200 * 90)));
        shared.push_video(&au_with_pts(false, 4, Some(300 * 90)));
        assert!(!shared.ring.lock().unwrap().oldest_frame_is_keyframe());

        // 目标帧 PTS 已达标但 GOP 不可解码：不能返回 delta 头，超时也不得假装成功。
        let err = match shared.wait_fresh_capture(250 * 90, 20) {
            Ok(_) => panic!("expected an error while the ring head is a delta frame"),
            Err(err) => err,
        };
        assert!(err.contains("IDR"), "unexpected error: {err}");

        // 下一个 IDR 清空 ring 并重建可解码 GOP，之后从关键帧起返回。
        shared.push_video(&au_with_pts(true, 4, Some(400 * 90)));
        let capture = shared.wait_fresh_capture(250 * 90, 100).unwrap();
        assert_eq!(capture.fresh, CaptureFreshness::Fresh);
        assert_eq!(capture.target_pts, Some(400 * 90));
        assert_eq!(capture.frames.len(), 1);
        assert!(capture.frames[0].keyframe);
    }

    #[test]
    fn degraded_capture_falls_back_to_request_idr_and_timeout() {
        let shared = StreamShared::new();
        shared.push_video(&au_with_pts(true, 4, None));
        let baseline = shared.newest_seq();
        assert_eq!(baseline, 1);

        let timed_out = shared.wait_degraded_capture(baseline, 20).unwrap();
        assert_eq!(timed_out.fresh, CaptureFreshness::Stale);

        // 新 IDR 到达（seq 2 > baseline）后按 degraded 返回当前 GOP。
        shared.push_video(&au_with_pts(true, 4, Some(9_000)));
        let degraded = shared.wait_degraded_capture(baseline, 50).unwrap();
        assert_eq!(degraded.fresh, CaptureFreshness::Degraded);
        assert_eq!(degraded.frames.len(), 1);
        assert_eq!(degraded.frames[0].seq, 2);
        assert_eq!(degraded.target_pts, Some(9_000));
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

    #[test]
    fn input_duration_is_bounded_and_zero_uses_the_default() {
        let swipe = MirrorCommand::decode(
            r#"{"command":"input","kind":"swipe","x1":1,"y1":2,"x2":3,"y2":4,"ms":2000}"#,
        )
        .unwrap();
        assert_eq!(
            swipe,
            MirrorCommand::Input(InputAction::Swipe {
                x1: 1,
                y1: 2,
                x2: 3,
                y2: 4,
                ms: INPUT_MAX_DURATION_MS,
            })
        );
        let over = MirrorCommand::decode(
            r#"{"command":"input","kind":"long-press","x":1,"y":2,"ms":2001}"#,
        )
        .unwrap_err();
        assert!(over.contains("at most 2000 ms"), "unexpected error: {over}");
        let zero = MirrorCommand::decode(
            r#"{"command":"input","kind":"swipe","x1":1,"y1":2,"x2":3,"y2":4,"ms":0}"#,
        )
        .unwrap();
        assert_eq!(
            zero,
            MirrorCommand::Input(InputAction::Swipe {
                x1: 1,
                y1: 2,
                x2: 3,
                y2: 4,
                ms: 300,
            })
        );
        let zero_press = MirrorCommand::decode(
            r#"{"command":"input","kind":"long-press","x":1,"y":2,"ms":0}"#,
        )
        .unwrap();
        assert_eq!(
            zero_press,
            MirrorCommand::Input(InputAction::LongPress {
                x: 1,
                y: 2,
                ms: 600,
            })
        );
    }

    #[test]
    fn input_points_are_validated_against_stream_resolution() {
        let tap = InputAction::Tap { x: 10, y: 20 };
        // 流还未就绪（0x0）时只拒绝负数坐标。
        assert!(validate_action_points(&tap, (0, 0)).is_ok());
        assert!(validate_action_points(&tap, (1080, 2400)).is_ok());
        assert!(validate_action_points(&InputAction::Tap { x: -1, y: 0 }, (0, 0)).is_err());
        assert!(validate_action_points(&InputAction::Tap { x: 1080, y: 0 }, (1080, 2400)).is_err());
        assert!(validate_action_points(&InputAction::Tap { x: 0, y: 2400 }, (1080, 2400)).is_err());
        let swipe = InputAction::Swipe {
            x1: 1,
            y1: 2,
            x2: 3,
            y2: 2400,
            ms: 300,
        };
        assert!(validate_action_points(&swipe, (1080, 2400)).is_err());
        // 文本/按键/导航没有坐标，不受分辨率影响。
        assert!(validate_action_points(&InputAction::Key { code: 4 }, (0, 0)).is_ok());
    }

    #[test]
    fn clearing_streaming_drops_the_ring_and_offset_window() {
        let shared = StreamShared::new();
        shared.set_streaming(1080, 2400, "h264");
        shared.push_video(&au_with_pts(true, 4, Some(9_000)));
        shared.push_video(&au_with_pts(false, 4, Some(18_000)));
        assert!(shared.min_offset_ms().is_some());
        assert_eq!(shared.stats().1, 2);

        shared.clear_streaming();
        let (meta, frames, bytes) = shared.stats();
        assert_eq!(meta.codec, "");
        assert_eq!(meta.width, 0);
        assert_eq!(meta.height, 0);
        assert_eq!(frames, 0);
        assert_eq!(bytes, 0);
        assert_eq!(shared.min_offset_ms(), None);
        assert!(shared.latest_gop().0.is_empty());
    }

    #[test]
    fn gop_frames_skip_an_evicted_non_keyframe_head() {
        let mut ring = AuRingBuffer::new(RING_MAX_BYTES);
        ring.push(&au(false, 4), 0);
        ring.push(&au(true, 4), 0);
        ring.push(&au(false, 4), 0);
        let frames = ring.gop_frames();
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0].seq, 2);
        assert!(frames[0].keyframe);

        // 头部无可解码关键帧时返回空，由调用方等待下一个 IDR。
        let mut ring = AuRingBuffer::new(40);
        for _ in 0..7 {
            ring.push(&au(false, 10), 0);
        }
        assert!(ring.gop_frames().is_empty());
    }

    #[test]
    fn control_state_exposes_owner_and_allows_non_mutating_acquire_check() {
        let mut control = ControlState::default();
        assert!(control.owner_info(100).is_none());
        control.acquire(Some("ai"), 100).unwrap();
        assert_eq!(control.owner_info(110), Some(("ai".to_owned(), 100)));
        assert!(control.ensure_acquirable(Some("ai"), 120).is_ok());
        let busy = control.ensure_acquirable(Some("host"), 120).unwrap_err();
        assert_eq!(busy["error"], "busy");
        assert_eq!(busy["owner"]["client"], "ai");
        // 校验不刷新 last_seen；超过 TTL 后可被其他客户端获取。
        let after_ttl = 100 + LEASE_TTL_MS + 1;
        assert!(control.owner_info(after_ttl).is_none());
        assert!(control.ensure_acquirable(Some("host"), after_ttl).is_ok());
    }

    #[test]
    fn watcher_receives_meta_before_au_and_resyncs_at_a_keyframe() {
        use std::io::Read;

        fn read_frame(stream: &mut TcpStream) -> (u8, u8, u64, Vec<u8>) {
            let mut header = [0_u8; 14];
            stream.read_exact(&mut header).unwrap();
            let kind = header[0];
            let flags = header[1];
            let seq = u64::from_le_bytes(header[2..10].try_into().unwrap());
            let len = usize::try_from(u32::from_be_bytes(header[10..14].try_into().unwrap()))
                .unwrap();
            let mut payload = vec![0_u8; len];
            stream.read_exact(&mut payload).unwrap();
            (kind, flags, seq, payload)
        }

        let server = StreamServer::start().unwrap();
        let shared = server.shared();
        let mut watcher = TcpStream::connect(("127.0.0.1", server.port)).unwrap();
        watcher
            .set_read_timeout(Some(Duration::from_secs(2)))
            .unwrap();

        // 新连接即使 meta generation 为 0 也先收到 meta 帧。
        let (kind, _, _, payload) = read_frame(&mut watcher);
        assert_eq!(kind, 2);
        let meta: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(meta["width"], 0);

        // 新会话 meta 与 GOP 到达：先发 meta，再从关键帧起发 AU。
        shared.set_streaming(1080, 2400, "h264");
        shared.push_video(&au(true, 4));
        shared.push_video(&au(false, 4));
        let (kind, _, _, payload) = read_frame(&mut watcher);
        assert_eq!(kind, 2);
        let meta: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(meta["width"], 1080);
        assert_eq!(meta["codec"], "h264");
        let (kind, flags, seq, _) = read_frame(&mut watcher);
        assert_eq!(kind, 1);
        assert_eq!(flags & 1, 1);
        assert_eq!(seq, 1);
        let (kind, flags, seq, _) = read_frame(&mut watcher);
        assert_eq!(kind, 1);
        assert_eq!(flags & 1, 0);
        assert_eq!(seq, 2);

        // 会话结束（空 meta）后 watcher 收到空 meta，随后新会话重新从关键帧开始。
        shared.clear_streaming();
        let (kind, _, _, payload) = read_frame(&mut watcher);
        assert_eq!(kind, 2);
        let meta: Value = serde_json::from_slice(&payload).unwrap();
        assert_eq!(meta["width"], 0);
        shared.set_streaming(720, 1600, "h264");
        shared.push_video(&au(true, 4));
        let (kind, _, _, _) = read_frame(&mut watcher);
        assert_eq!(kind, 2);
        let (kind, flags, _, _) = read_frame(&mut watcher);
        assert_eq!(kind, 1);
        assert_eq!(flags & 1, 1);
    }
}
