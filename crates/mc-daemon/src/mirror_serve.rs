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

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpListener, TcpStream};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, TryRecvError};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant};

use base64::Engine as _;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use mc_discovery::browser::Browser;
use mc_mirror::ts_demux::{VideoAccessUnit, VideoCodec};

use crate::companion::{self, WakeScreenError};
use crate::companion_capture::{
    CaptureConnection, CaptureEvent, CaptureMeta, CaptureRequest, CONNECT_TIMEOUT, HANDSHAKE_TIMEOUT,
};
use crate::known_devices::{KnownDevice, KnownDevices};
use crate::native_mirror::{
    MirrorController, MirrorInputCommand, MirrorOptions, MirrorStateEvent, PhoneApp, query_recent,
};
use crate::notif_client;
use crate::raw_capture::RawCapture;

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

/// Rolling 3-second sample window for measured bitrate / frame rate.
#[derive(Debug, Default)]
struct StreamTelemetry {
    events: VecDeque<(Instant, usize)>,
}

impl StreamTelemetry {
    const WINDOW: Duration = Duration::from_secs(3);

    fn record(&mut self, bytes: usize) {
        let now = Instant::now();
        self.events.push_back((now, bytes));
        self.prune(now);
    }

    fn prune(&mut self, now: Instant) {
        while self
            .events
            .front()
            .is_some_and(|(at, _)| now.saturating_duration_since(*at) > Self::WINDOW)
        {
            self.events.pop_front();
        }
    }

    fn reset(&mut self) {
        self.events.clear();
    }

    fn measured(&mut self) -> (f64, f64) {
        let now = Instant::now();
        self.prune(now);
        let Some((first, _)) = self.events.front() else {
            return (0.0, 0.0);
        };
        let elapsed = now.saturating_duration_since(*first).as_secs_f64().max(1.0);
        let bytes: usize = self.events.iter().map(|(_, size)| *size).sum();
        let fps = self.events.len() as f64 / elapsed;
        let kbps = bytes as f64 * 8.0 / elapsed / 1000.0;
        (fps, kbps)
    }
}

/// State shared between the mirror callbacks, the stream server and the
/// control handler.
pub struct StreamShared {
    ring: Mutex<AuRingBuffer>,
    cond: Condvar,
    meta: Mutex<(StreamMeta, u64)>,
    /// 最近 10 秒 / 240 帧的「接收时刻 - PTS」偏移样本，用于真新帧屏障。
    offsets: Mutex<VecDeque<OffsetSample>>,
    telemetry: Mutex<StreamTelemetry>,
    /// Watcher 在缺少关键帧时请求控制循环向手机要一个 IDR。
    keyframe_requested: AtomicBool,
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
            telemetry: Mutex::new(StreamTelemetry::default()),
            keyframe_requested: AtomicBool::new(false),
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
        self.telemetry
            .lock()
            .expect("telemetry mutex")
            .record(au.annex_b.len());
        self.cond.notify_all();
    }

    /// Updates the advertised header and wakes consumers so they re-send it.
    /// A resolution or codec change invalidates the buffered GOP: old frames
    /// must never be paired with the new meta header.
    fn set_streaming(&self, width: u32, height: u32, codec: &str) {
        let guard = self.meta.lock().expect("meta mutex");
        let next = StreamMeta {
            codec: codec.to_owned(),
            width,
            height,
        };
        if guard.0 == next && next.width > 0 && next.height > 0 && !next.codec.is_empty() {
            return;
        }
        drop(guard);
        self.replace_streaming(width, height, codec);
    }

    /// Forces a stream generation switch even when width/height/codec stay the same
    /// (bitrate/fps changes still reconnect and must deliver a fresh keyframe).
    fn replace_streaming(&self, width: u32, height: u32, codec: &str) {
        let next = StreamMeta {
            codec: codec.to_owned(),
            width,
            height,
        };
        let mut guard = self.meta.lock().expect("meta mutex");
        let generation = guard.1 + 1;
        *guard = (next, generation);
        drop(guard);
        {
            let mut ring = self.ring.lock().expect("ring mutex");
            ring.entries.clear();
            ring.bytes = 0;
        }
        self.offsets.lock().expect("offsets mutex").clear();
        self.telemetry
            .lock()
            .expect("telemetry mutex")
            .reset();
        self.keyframe_requested.store(true, Ordering::SeqCst);
        self.cond.notify_all();
    }

    /// Requests a fresh IDR from the active session (consumed by the control loop).
    fn request_keyframe(&self) {
        self.keyframe_requested.store(true, Ordering::SeqCst);
    }

    fn take_keyframe_request(&self) -> bool {
        self.keyframe_requested.swap(false, Ordering::SeqCst)
    }

    /// Clears the advertised header plus all per-session video state when the
    /// mirror session ends on the phone side or is replaced by a new session.
    /// Watchers immediately receive the empty meta frame, which tells the host
    /// to re-project `streaming: false`; clearing the ring and offset window
    /// keeps the old GOP from leaking into a new session or a late watcher.
    fn clear_streaming(&self) {
        self.offsets.lock().expect("offsets mutex").clear();
        self.telemetry
            .lock()
            .expect("telemetry mutex")
            .reset();
        self.keyframe_requested.store(false, Ordering::SeqCst);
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

    /// 无配套软件时的截图回退：等待投屏流产出可解码 GOP（带屏障时等待
    /// 达到屏障的帧），返回 GOP 帧、目标帧 PTS 与是否达到屏障。
    /// 只从头部为关键帧的 GOP 取帧；等待超时返回当前可解码 GOP 且 fresh=false。
    pub fn wait_gop_capture(
        &self,
        barrier_90k: Option<u64>,
        timeout_ms: u64,
    ) -> Result<(Vec<AuFrame>, Option<u64>, bool), String> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let mut ring = self.ring.lock().expect("ring mutex");
        loop {
            if ring.oldest_frame_is_keyframe() && !ring.is_empty() {
                if let Some(barrier) = barrier_90k {
                    if let Some(index) = ring
                        .entries
                        .iter()
                        .rposition(|frame| frame.pts_90khz.is_some_and(|pts| pts >= barrier))
                    {
                        let target_pts = ring.entries[index].pts_90khz;
                        let frames = ring.entries.iter().take(index + 1).cloned().collect();
                        return Ok((frames, target_pts, true));
                    }
                } else {
                    let target_pts = ring.entries.back().and_then(|frame| frame.pts_90khz);
                    return Ok((ring.entries.iter().cloned().collect(), target_pts, true));
                }
            }
            let now = Instant::now();
            if now >= deadline {
                if ring.is_empty() {
                    return Err("no video buffered yet (is the mirror session streaming?)".to_owned());
                }
                if !ring.oldest_frame_is_keyframe() {
                    return Err(
                        "no decodable GOP buffered yet (waiting for the next IDR)".to_owned(),
                    );
                }
                let target_pts = ring.entries.back().and_then(|frame| frame.pts_90khz);
                return Ok((ring.entries.iter().cloned().collect(), target_pts, false));
            }
            let (guard, _) = self
                .cond
                .wait_timeout(ring, deadline.saturating_duration_since(now))
                .expect("ring condvar");
            ring = guard;
        }
    }

    /// Newest handed-out frame sequence number.
    #[must_use]
    pub fn newest_seq(&self) -> u64 {
        self.ring.lock().expect("ring mutex").newest_seq()
    }

    /// Measured frame rate and bitrate over the recent sample window.
    #[must_use]
    pub fn measured_rate(&self) -> (f64, f64) {
        self.telemetry
            .lock()
            .expect("telemetry mutex")
            .measured()
    }

    /// Waits until a frame with `pts_90khz >= barrier_90k` arrives; returns
    /// the GOP prefix through the newest such frame (the newest qualifying
    /// frame is the return target, earlier qualifying frames only references).
    /// On timeout the whole current GOP is returned with `fresh = false`.
    #[cfg(test)]
    fn wait_fresh_capture(
        &self,
        barrier_90k: u64,
        timeout_ms: u64,
    ) -> Result<CaptureFrames, String> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let mut ring = self.ring.lock().expect("ring mutex");
        loop {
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
    #[cfg(test)]
    fn wait_degraded_capture(
        &self,
        baseline_seq: u64,
        timeout_ms: u64,
    ) -> Result<CaptureFrames, String> {
        let deadline = Instant::now() + Duration::from_millis(timeout_ms);
        let mut ring = self.ring.lock().expect("ring mutex");
        loop {
            if !ring.is_empty()
                && ring.oldest_frame_is_keyframe()
                && ring.oldest_seq() > baseline_seq
            {
                let target_pts = ring.entries.back().and_then(|frame| frame.pts_90khz);
                return Ok(CaptureFrames {
                    frames: ring.entries.iter().cloned().collect(),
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
#[cfg(test)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum CaptureFreshness {
    /// 等待到了 `pts >= barrier` 的新帧。
    Fresh,
    /// 超时，返回当前最新帧。
    Stale,
    /// PTS 不可用，经 `request-idr` 兜底等到新 IDR。
    Degraded,
}

/// Buffered GOP slice chosen by `capture`.
#[cfg(test)]
struct CaptureFrames {
    frames: Vec<AuFrame>,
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

/// Returns true when the peer has closed the watcher connection (or sent
/// data, which this one-way protocol never expects). A read timeout of 1 ms
/// lets us poll liveness while the stream is idle/static.
fn watcher_gone(stream: &mut TcpStream) -> bool {
    let mut probe = [0_u8; 1];
    match stream.peek(&mut probe) {
        Ok(0) | Ok(_) => true,
        Err(error)
            if matches!(
                error.kind(),
                std::io::ErrorKind::WouldBlock
                    | std::io::ErrorKind::TimedOut
                    | std::io::ErrorKind::Interrupted
            ) =>
        {
            false
        }
        Err(_) => true,
    }
}

/// Serves one watcher until it disconnects.
fn serve_watcher(mut stream: TcpStream, shared: &StreamShared) {
    stream.set_nodelay(true).ok();
    stream
        .set_read_timeout(Some(Duration::from_millis(1)))
        .ok();
    let mut last_meta_gen: Option<u64> = None;
    let mut last_seq = 0_u64;
    let mut awaiting_keyframe = true;
    let mut last_keyframe_request: Option<Instant> = None;
    loop {
        if watcher_gone(&mut stream) {
            return;
        }
        let mut want_keyframe = false;
        let (meta, frames, video_active) = {
            let ring = shared.ring.lock().expect("ring mutex");
            let (meta, meta_gen) = shared.meta.lock().expect("meta mutex").clone();
            let has_video = !meta.codec.is_empty() && meta.width > 0 && meta.height > 0;
            if last_meta_gen != Some(meta_gen) {
                // 新连接或 meta 变化：先发 meta，再严格从该参数下的关键帧开始。
                last_meta_gen = Some(meta_gen);
                last_seq = 0;
                awaiting_keyframe = true;
                let frames = if has_video { ring.gop_frames() } else { Vec::new() };
                if has_video && frames.is_empty() {
                    last_seq = ring.newest_seq();
                    want_keyframe = true;
                } else if has_video {
                    awaiting_keyframe = false;
                }
                (Some(meta), frames, has_video)
            } else if !has_video {
                (None, Vec::new(), false)
            } else if awaiting_keyframe {
                let frames = ring.gop_frames();
                if frames.is_empty() {
                    last_seq = ring.newest_seq();
                    want_keyframe = true;
                    (None, Vec::new(), true)
                } else {
                    awaiting_keyframe = false;
                    (None, frames, true)
                }
            } else {
                let (behind, mut frames) = ring.collect_after(last_seq);
                if behind {
                    frames = ring.gop_frames();
                    if frames.is_empty() {
                        // 被逐出后头部已无关键帧：绝不转发剩余 delta，等新 IDR。
                        awaiting_keyframe = true;
                        last_seq = ring.newest_seq();
                        want_keyframe = true;
                    }
                }
                (None, frames, true)
            }
        };
        if want_keyframe {
            let now = Instant::now();
            if last_keyframe_request
                .is_none_or(|at| now.saturating_duration_since(at) >= Duration::from_millis(500))
            {
                last_keyframe_request = Some(now);
                shared.request_keyframe();
            }
        }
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
        // Poll readiness/liveness every 200 ms: a static picture produces no
        // frames, but a disconnected watcher must still end its thread promptly.
        let guard = shared.ring.lock().expect("ring mutex");
        if video_active && guard.newest_seq() > last_seq {
            continue;
        }
        let _ = shared
            .cond
            .wait_timeout(guard, Duration::from_millis(200))
            .expect("ring condvar");
    }
}

/// One control-plane request from a local client (the `YCode` host).
///
/// `client` identifies the caller for lease ownership; all control-plane
/// commands may carry it and default to `"default"` when omitted.
#[derive(Debug, Clone, PartialEq)]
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

    /// 同设备存活会话重复 `mirror-start` 时只刷新租约与活动时间，保留指针；
    /// 无有效租约时按新会话申请并清空指针。
    fn acquire_preserving_pointer(
        &mut self,
        client: Option<&str>,
        now: u64,
    ) -> Result<(), Value> {
        let id = normalize_client(client);
        if let Some(lease) = self.active_lease(now) {
            if lease.client != id {
                let owner = (lease.client.clone(), lease.last_seen_mono);
                return Err(busy_reply(Some((owner.0.as_str(), owner.1))));
            }
            lease.last_seen_mono = now;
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

    /// 分辨率变化后丢弃旧指针位置，但保留当前控制权租约。
    fn invalidate_pointer(&mut self) {
        if let Some(lease) = self.lease.as_mut() {
            lease.pointer = None;
            lease.pointer_resolution = None;
        }
    }

    /// Unconditionally clears the lease (session stop / session end).
    fn clear(&mut self) {
        self.lease = None;
    }
}

/// 默认画面分辨率宽度。
pub const STREAM_DEFAULT_WIDTH: u32 = 360;
/// 默认画面分辨率高度。
pub const STREAM_DEFAULT_HEIGHT: u32 = 800;
/// 默认帧率。
pub const STREAM_DEFAULT_FPS: u32 = 60;
/// 应用新画面参数时等待手机采集就绪的超时。
const STREAM_APPLY_TIMEOUT: Duration = Duration::from_secs(8);
/// 应用失败后尝试恢复旧参数的超时。
const STREAM_ROLLBACK_TIMEOUT: Duration = Duration::from_secs(3);

/// 界面调试区设置的画面参数，只保存在运行中的手机服务内存里。
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize)]
pub struct StreamConfig {
    /// 目标宽度（像素）。
    pub width: u32,
    /// 目标高度（像素）。
    pub height: u32,
    /// 目标码率（kbps），`0` 表示自动。
    pub bitrate_kbps: u32,
    /// 目标编码：`auto`、`h264` 或 `hevc`。
    pub codec: String,
    /// 目标帧率。
    pub fps: u32,
}

impl Default for StreamConfig {
    fn default() -> Self {
        Self {
            width: STREAM_DEFAULT_WIDTH,
            height: STREAM_DEFAULT_HEIGHT,
            bitrate_kbps: 0,
            codec: "auto".to_owned(),
            fps: STREAM_DEFAULT_FPS,
        }
    }
}

impl StreamConfig {
    /// 是否与默认参数完全一致（默认走系统投屏）。
    #[must_use]
    pub fn is_default(&self) -> bool {
        *self == Self::default()
    }

    /// 校验参数范围，返回可直接展示给用户的中文原因。
    pub fn validate(&self) -> Result<(), String> {
        if !(240..=2400).contains(&self.width) {
            return Err("宽度需在 240 到 2400 之间".to_owned());
        }
        if !(240..=3200).contains(&self.height) {
            return Err("高度需在 240 到 3200 之间".to_owned());
        }
        if self.width % 2 != 0 || self.height % 2 != 0 {
            return Err("宽度和高度必须为偶数".to_owned());
        }
        if u64::from(self.width) * u64::from(self.height) > 4_000_000 {
            return Err("分辨率像素总数不能超过 400 万".to_owned());
        }
        if self.bitrate_kbps != 0 && !(200..=20_000).contains(&self.bitrate_kbps) {
            return Err("码率需在 200 到 20000 kbps 之间（自动请留空）".to_owned());
        }
        if self.codec != "auto" && self.codec != "h264" && self.codec != "hevc" {
            return Err("编码格式只支持自动、H.264 或 HEVC".to_owned());
        }
        if !(1..=60).contains(&self.fps) {
            return Err("帧率需在 1 到 60 之间".to_owned());
        }
        Ok(())
    }

    fn resolved_codec(&self) -> &'static str {
        if self.codec == "hevc" { "hevc" } else { "h264" }
    }

    /// 自动码率按分辨率和帧率估算（kbps）：像素数 × 帧率 ÷ 20000，限制在 1000～12000。
    fn resolved_bitrate_kbps(&self) -> u32 {
        if self.bitrate_kbps > 0 {
            return self.bitrate_kbps;
        }
        let auto = u64::from(self.width) * u64::from(self.height) * u64::from(self.fps) / 20_000;
        u32::try_from(auto.clamp(1_000, 12_000)).unwrap_or(12_000)
    }

    fn capture_request(&self) -> CaptureRequest {
        CaptureRequest {
            width: self.width,
            height: self.height,
            bitrate_bps: self.resolved_bitrate_kbps().saturating_mul(1000),
            fps: self.fps,
            codec: self.resolved_codec().to_owned(),
        }
    }

    fn matches_meta(&self, meta: &CaptureMeta) -> bool {
        meta.width == self.width
            && meta.height == self.height
            && meta.codec.eq_ignore_ascii_case(self.resolved_codec())
            && meta.fps == self.fps
            && u64::from(meta.bitrate_bps) == u64::from(self.resolved_bitrate_kbps()) * 1000
    }
}

/// 当前实际输出画面的参数。
#[derive(Debug, Clone, PartialEq, Eq)]
struct StreamActual {
    width: u32,
    height: u32,
    codec: String,
    /// 手机端确认的目标帧率；系统投屏不返回时为 `None`。
    fps: Option<u32>,
    /// 手机端确认的目标码率（kbps）；自动码率或系统投屏时为 `None`。
    bitrate_kbps: Option<u32>,
}

impl StreamActual {
    fn from_meta(meta: &CaptureMeta) -> Self {
        Self {
            width: meta.width,
            height: meta.height,
            codec: meta.codec.clone(),
            fps: Some(meta.fps),
            bitrate_kbps: u32::try_from(meta.bitrate_bps / 1000).ok(),
        }
    }

    fn from_wfd(meta: &StreamMeta) -> Self {
        Self {
            width: meta.width,
            height: meta.height,
            codec: meta.codec.clone(),
            fps: None,
            bitrate_kbps: None,
        }
    }
}

/// 当前画面来源。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum StreamSource {
    /// 系统投屏协议（默认参数）。
    Wfd,
    /// 手机配套软件自采集编码（自定义参数）。
    Companion,
}

impl StreamSource {
    fn as_str(self) -> &'static str {
        match self {
            Self::Wfd => "wfd",
            Self::Companion => "companion",
        }
    }
}

/// 运行中的画面参数状态；由控制主循环与配套软件帧泵线程经参数锁串行修改，
/// 系统投屏回调只补写系统元数据。
struct StreamConfigRuntime {
    target: StreamConfig,
    actual: Option<StreamActual>,
    effective: bool,
    applying: bool,
    error: Option<String>,
    source: StreamSource,
    companion: Option<CaptureConnection>,
    /// 配套软件已回报 META，帧可以进入共享流。
    ready: bool,
    /// 最近一次系统投屏上报的分辨率/编码，用于回退。
    wfd_meta: Option<StreamMeta>,
    /// 每次目标/会话切换递增；异步启动结果与旧结果按代次丢弃。
    generation: u64,
    /// 会话启动时后台建立默认配套软件连接的接收端。
    pending_default: Option<(
        u64,
        Receiver<Result<(CaptureConnection, CaptureMeta), String>>,
    )>,
}

impl Default for StreamConfigRuntime {
    fn default() -> Self {
        Self {
            target: StreamConfig::default(),
            actual: None,
            effective: false,
            applying: false,
            error: None,
            source: StreamSource::Companion,
            companion: None,
            ready: false,
            wfd_meta: None,
            generation: 0,
            pending_default: None,
        }
    }
}


/// 组装状态回复里的 `stream_config` 字段（通用脚本/调试面板共用）。
fn stream_config_status_json(cfg: &StreamConfigRuntime, shared: &StreamShared) -> Value {
    let (measured_fps, measured_kbps) = shared.measured_rate();
    let measured = if cfg.actual.is_some() && (measured_fps > 0.0 || measured_kbps > 0.0) {
        Some(json!({
            "fps": (measured_fps * 10.0).round() / 10.0,
            "bitrate_kbps": (measured_kbps * 10.0).round() / 10.0,
        }))
    } else {
        None
    };
    let actual = cfg.actual.as_ref().map(|actual| {
        json!({
            "width": actual.width,
            "height": actual.height,
            "codec": actual.codec,
            "fps": actual.fps,
            "bitrate_kbps": actual.bitrate_kbps,
        })
    });
    json!({
        "target": {
            "width": cfg.target.width,
            "height": cfg.target.height,
            "bitrate_kbps": cfg.target.bitrate_kbps,
            "codec": cfg.target.codec,
            "fps": cfg.target.fps,
        },
        "actual": actual,
        "measured": measured,
        "effective": cfg.effective,
        "applying": cfg.applying,
        "error": cfg.error,
        "source": cfg.source.as_str(),
    })
}

/// 会话结束/新会话开始时把画面参数恢复默认并停止配套软件采集连接。
///
/// 原始显示分辨率与坐标基准由独立原始通道持有，不随串流状态重置。
fn reset_stream_config_for_session_end(
    config: &Mutex<StreamConfigRuntime>,
    suppress_wfd: &AtomicBool,
) {
    let companion = {
        let mut cfg = config.lock().expect("config mutex");
        cfg.generation = cfg.generation.wrapping_add(1).max(1);
        cfg.pending_default = None;
        cfg.target = StreamConfig::default();
        cfg.actual = None;
        cfg.effective = false;
        cfg.applying = false;
        cfg.error = None;
        cfg.source = StreamSource::Companion;
        cfg.ready = false;
        cfg.wfd_meta = None;
        suppress_wfd.store(false, Ordering::SeqCst);
        cfg.companion.take()
    };
    if let Some(conn) = companion {
        conn.stop();
    }
}

/// 把共享流切回系统投屏（配套软件失败回退），此时目标参数仍未生效。
fn restore_wfd_stream(
    cfg: &mut StreamConfigRuntime,
    shared: &StreamShared,
    error: Option<String>,
    previous: (u32, u32),
) -> bool {
    cfg.ready = false;
    cfg.source = StreamSource::Wfd;
    cfg.applying = false;
    cfg.error = error;
    cfg.effective = false;
    if let Some(wfd) = cfg.wfd_meta.clone() {
        shared.replace_streaming(wfd.width, wfd.height, &wfd.codec);
        cfg.actual = Some(StreamActual::from_wfd(&wfd));
        previous != (wfd.width, wfd.height)
    } else {
        shared.clear_streaming();
        cfg.actual = None;
        previous.0 != 0 || previous.1 != 0
    }
}

/// 启动一条配套软件采集连接并等待 META；失败时自行停止连接。
fn start_companion_and_wait(
    ip: IpAddr,
    key: &[u8],
    target: &StreamConfig,
    timeout: Duration,
) -> Result<(CaptureConnection, CaptureMeta), String> {
    let connection = CaptureConnection::spawn(
        ip,
        key.to_vec(),
        target.capture_request(),
        CONNECT_TIMEOUT,
        HANDSHAKE_TIMEOUT,
    )?;
    let deadline = Instant::now() + timeout;
    loop {
        match connection.try_recv() {
            Ok(CaptureEvent::Meta(meta)) => return Ok((connection, meta)),
            Ok(CaptureEvent::Frame { .. }) => {}
            Ok(CaptureEvent::Error(message)) => {
                connection.stop();
                return Err(message);
            }
            Err(TryRecvError::Empty) => {
                if Instant::now() >= deadline {
                    connection.stop();
                    return Err(format!("等待手机采集就绪超时（{} 秒）", timeout.as_secs()));
                }
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(TryRecvError::Disconnected) => {
                connection.stop();
                return Err("手机采集连接已断开".to_owned());
            }
        }
    }
}

/// 把配套软件 META 应用到共享流与状态。
fn commit_companion_meta(
    cfg: &mut StreamConfigRuntime,
    target: &StreamConfig,
    meta: &CaptureMeta,
    connection: CaptureConnection,
    shared: &StreamShared,
) {
    cfg.companion = Some(connection);
    cfg.ready = true;
    cfg.actual = Some(StreamActual::from_meta(meta));
    cfg.effective = target.matches_meta(meta);
    cfg.error = if cfg.effective {
        None
    } else {
        Some("手机未按目标参数输出画面".to_owned())
    };
    cfg.source = StreamSource::Companion;
    cfg.applying = false;
    shared.replace_streaming(meta.width, meta.height, &meta.codec);
}

/// 会话启动时后台建立默认配套软件采集连接，结果交给泵线程非阻塞处理。
fn start_default_companion(
    config: &Mutex<StreamConfigRuntime>,
    suppress_wfd: &AtomicBool,
    ip: IpAddr,
) {
    let target = StreamConfig::default();
    let (tx, rx) = mpsc::channel();
    let stale = {
        let mut cfg = config.lock().expect("config mutex");
        let stale = cfg.companion.take();
        cfg.generation = cfg.generation.wrapping_add(1).max(1);
        cfg.pending_default = None;
        cfg.target = target.clone();
        cfg.actual = None;
        cfg.effective = false;
        cfg.applying = true;
        cfg.error = None;
        cfg.source = StreamSource::Companion;
        cfg.ready = false;
        suppress_wfd.store(true, Ordering::SeqCst);
        cfg.pending_default = Some((cfg.generation, rx));
        stale
    };
    if let Some(conn) = stale {
        conn.stop();
    }
    let spawned = std::thread::Builder::new()
        .name("mcl-default-stream".to_owned())
        .spawn(move || {
            let result = match crate::companion::pairing_key() {
                Ok(key) => start_companion_and_wait(ip, &key, &target, STREAM_APPLY_TIMEOUT),
                Err(error) => Err(error),
            };
            if let Err(send_error) = tx.send(result) {
                if let Ok((conn, _)) = send_error.0 {
                    conn.stop();
                }
            }
        });
    if let Err(error) = spawned {
        let mut cfg = config.lock().expect("config mutex");
        cfg.pending_default = None;
        cfg.applying = false;
        cfg.error = Some(format!("默认画面参数应用失败，已使用系统投屏：{error}"));
        suppress_wfd.store(false, Ordering::SeqCst);
    }
}

/// 恢复默认画面参数（360×800，由配套软件采集编码）。
fn reset_stream_config(
    session: &Mutex<Option<MirrorController>>,
    shared: &StreamShared,
    config: &Mutex<StreamConfigRuntime>,
    suppress_wfd: &AtomicBool,
) -> Result<(), String> {
    apply_stream_config(StreamConfig::default(), session, shared, config, suppress_wfd)
}

/// 应用新的画面参数；失败时先恢复旧参数，仍失败才回退系统投屏并返回明确错误。
fn apply_stream_config(
    requested: StreamConfig,
    session: &Mutex<Option<MirrorController>>,
    shared: &StreamShared,
    config: &Mutex<StreamConfigRuntime>,
    suppress_wfd: &AtomicBool,
) -> Result<(), String> {
    requested.validate()?;
    let (peer_ip, key) = {
        let guard = session.lock().expect("session mutex");
        let Some(controller) = guard.as_ref() else {
            return Err("当前未连接手机，无法应用画面参数".to_owned());
        };
        let key = crate::companion::pairing_key()?;
        (controller.peer().ip(), key)
    };
    let (old_companion, previous_target) = {
        let mut cfg = config.lock().expect("config mutex");
        cfg.generation = cfg.generation.wrapping_add(1).max(1);
        cfg.pending_default = None;
        // 先挡住系统投屏帧和元数据，再切换来源；否则切换窗口里 WFD 内容
        // 可能混进新参数对应的共享流。
        suppress_wfd.store(true, Ordering::SeqCst);
        let old_companion = cfg.companion.take();
        let previous_target = cfg.target.clone();
        cfg.target = requested.clone();
        cfg.actual = None;
        cfg.effective = false;
        cfg.applying = true;
        cfg.error = None;
        cfg.source = StreamSource::Companion;
        cfg.ready = false;
        (old_companion, previous_target)
    };
    if let Some(conn) = old_companion {
        conn.stop();
    }
    let previous = {
        let meta = shared.stats().0;
        (meta.width, meta.height)
    };
    // 重协商期间保留旧 meta 直到新参数或回退就绪：不让界面把短暂重连误判成会话结束。
    match start_companion_and_wait(peer_ip, &key, &requested, STREAM_APPLY_TIMEOUT) {
        Ok((conn, meta)) => {
            let mut cfg = config.lock().expect("config mutex");
            commit_companion_meta(&mut cfg, &requested, &meta, conn, shared);
            Ok(())
        }
        Err(error) => match start_companion_and_wait(
            peer_ip,
            &key,
            &previous_target,
            STREAM_ROLLBACK_TIMEOUT,
        ) {
            Ok((conn, meta)) => {
                let mut cfg = config.lock().expect("config mutex");
                commit_companion_meta(&mut cfg, &previous_target, &meta, conn, shared);
                cfg.error = Some(format!("应用画面参数失败，已恢复原参数：{error}"));
                Err(error)
            }
            Err(rollback_error) => {
                let mut cfg = config.lock().expect("config mutex");
                cfg.target = previous_target;
                restore_wfd_stream(
                    &mut cfg,
                    shared,
                    Some(format!(
                        "应用画面参数失败：{error}；恢复原参数也失败：{rollback_error}，已回退系统投屏"
                    )),
                    previous,
                );
                suppress_wfd.store(false, Ordering::SeqCst);
                drop(cfg);
                if let Some(controller) = session.lock().expect("session mutex").as_ref() {
                    controller.request_keyframe();
                }
                Err(error)
            }
        },
    }
}

/// 请求当前生效来源（配套软件或系统投屏）产生关键帧。
fn request_active_keyframe(controller: &MirrorController, config: &Mutex<StreamConfigRuntime>) {
    let requested = {
        let cfg = config.lock().expect("config mutex");
        if cfg.source == StreamSource::Companion {
            if let Some(conn) = &cfg.companion {
                conn.request_keyframe();
                true
            } else {
                false
            }
        } else {
            false
        }
    };
    if !requested {
        controller.request_keyframe();
    }
}

/// 消费 watcher 提出的关键帧请求；配套软件按当前连接请求 IDR，系统投屏走 controller。
fn service_keyframe_request(
    shared: &StreamShared,
    config: &Mutex<StreamConfigRuntime>,
    session: &Mutex<Option<MirrorController>>,
) {
    if !shared.take_keyframe_request() {
        return;
    }
    let handled = {
        let cfg = config.lock().expect("config mutex");
        if cfg.source == StreamSource::Companion {
            if let Some(conn) = &cfg.companion {
                conn.request_keyframe();
                true
            } else {
                false
            }
        } else {
            false
        }
    };
    if !handled
        && let Some(controller) = session.lock().expect("session mutex").as_ref()
    {
        controller.request_keyframe();
    }
}

/// 独立线程消费默认配套软件连接结果与配套软件事件：帧写入共享流，
/// 异常时回退系统投屏并保留目标参数。原始画面通道不受这里影响。
fn pump_companion(
    config: &Mutex<StreamConfigRuntime>,
    shared: &StreamShared,
    session: &Mutex<Option<MirrorController>>,
    control: &Mutex<ControlState>,
    suppress_wfd: &AtomicBool,
) {
    let mut stale: Option<CaptureConnection> = None;
    let mut invalidate = false;
    let mut request_wfd = false;
    {
        let mut cfg = config.lock().expect("config mutex");
        let pending = cfg
            .pending_default
            .as_ref()
            .and_then(|(generation, rx)| match rx.try_recv() {
                Ok(result) => Some((*generation, result)),
                Err(TryRecvError::Empty) => None,
                Err(TryRecvError::Disconnected) => Some((
                    *generation,
                    Err("默认画面参数连接线程意外结束".to_owned()),
                )),
            });
        if let Some((generation, result)) = pending {
            cfg.pending_default = None;
            if generation != cfg.generation {
                if let Ok((conn, _)) = result {
                    stale = Some(conn);
                }
            } else {
                match result {
                    Ok((conn, meta)) => {
                        let target = cfg.target.clone();
                        cfg.companion = Some(conn);
                        cfg.ready = true;
                        cfg.actual = Some(StreamActual::from_meta(&meta));
                        cfg.effective = target.matches_meta(&meta);
                        cfg.error = if cfg.effective {
                            None
                        } else {
                            Some("手机未按目标参数输出画面".to_owned())
                        };
                        cfg.source = StreamSource::Companion;
                        cfg.applying = false;
                        let previous = {
                            let current = shared.stats().0;
                            (current.width, current.height)
                        };
                        shared.replace_streaming(meta.width, meta.height, &meta.codec);
                        if previous != (meta.width, meta.height) {
                            invalidate = true;
                        }
                    }
                    Err(message) => {
                        cfg.ready = false;
                        cfg.effective = false;
                        cfg.source = StreamSource::Wfd;
                        cfg.applying = false;
                        let previous = {
                            let current = shared.stats().0;
                            (current.width, current.height)
                        };
                        invalidate = restore_wfd_stream(
                            &mut cfg,
                            shared,
                            Some(format!("默认画面参数应用失败，已回退系统投屏：{message}")),
                            previous,
                        );
                        suppress_wfd.store(false, Ordering::SeqCst);
                        request_wfd = cfg.wfd_meta.is_some();
                    }
                }
            }
        }
        let Some(conn) = cfg.companion.take() else {
            drop(cfg);
            if invalidate {
                control.lock().expect("control mutex").invalidate_pointer();
            }
            if let Some(conn) = stale {
                conn.stop();
            }
            if request_wfd
                && let Some(controller) = session.lock().expect("session mutex").as_ref()
            {
                controller.request_keyframe();
            }
            return;
        };
        let mut frames: Vec<VideoAccessUnit> = Vec::new();
        let mut failure: Option<String> = None;
        for _ in 0..256 {
            match conn.try_recv() {
                Ok(CaptureEvent::Meta(meta)) => {
                    // 同批次里此前收到的帧属于旧参数代次，不能配着新 META 发送。
                    frames.clear();
                    let target = cfg.target.clone();
                    cfg.ready = true;
                    cfg.actual = Some(StreamActual::from_meta(&meta));
                    cfg.effective = target.matches_meta(&meta);
                    cfg.error = if cfg.effective {
                        None
                    } else {
                        Some("手机未按目标参数输出画面".to_owned())
                    };
                    cfg.source = StreamSource::Companion;
                    cfg.applying = false;
                    let previous = {
                        let current = shared.stats().0;
                        (current.width, current.height)
                    };
                    // 同一连接收到新的 META 时强制代次切换：旧 GOP 不能配着新参数继续转发。
                    shared.replace_streaming(meta.width, meta.height, &meta.codec);
                    if previous != (meta.width, meta.height) {
                        invalidate = true;
                    }
                }
                Ok(CaptureEvent::Frame {
                    keyframe,
                    pts_us,
                    data,
                }) => {
                    if cfg.ready {
                        let hevc = cfg
                            .actual
                            .as_ref()
                            .is_some_and(|a| a.codec.eq_ignore_ascii_case("hevc"));
                        frames.push(VideoAccessUnit {
                            codec: if hevc {
                                VideoCodec::Hevc
                            } else {
                                VideoCodec::H264
                            },
                            pts_90khz: Some(pts_us.saturating_mul(9) / 100),
                            is_keyframe: keyframe,
                            annex_b: data,
                        });
                    }
                }
                Ok(CaptureEvent::Error(message)) => {
                    failure = Some(message);
                    break;
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => {
                    failure = Some("手机采集连接已断开".to_owned());
                    break;
                }
            }
        }
        if let Some(message) = failure {
            // 采集连接异常后的回退帧批次全部丢弃，避免旧参数画面流入系统投屏流。
            frames.clear();
            stale = Some(conn);
            cfg.ready = false;
            cfg.effective = false;
            cfg.source = StreamSource::Wfd;
            cfg.applying = false;
            let previous = {
                let meta = shared.stats().0;
                (meta.width, meta.height)
            };
            // 先切回系统投屏的参数与代次，再放开 WFD 帧写入，避免回退窗口混流。
            invalidate = restore_wfd_stream(
                &mut cfg,
                shared,
                Some(format!("{message}，已回退系统投屏")),
                previous,
            );
            suppress_wfd.store(false, Ordering::SeqCst);
            request_wfd = cfg.wfd_meta.is_some();
        } else {
            cfg.companion = Some(conn);
        }
        for frame in frames {
            shared.push_video(&frame);
        }
    }
    if invalidate {
        control.lock().expect("control mutex").invalidate_pointer();
    }
    if let Some(conn) = stale {
        conn.stop();
    }
    if request_wfd
        && let Some(controller) = session.lock().expect("session mutex").as_ref()
    {
        controller.request_keyframe();
    }
}

/// One control-plane request from a local client (the `YCode` host).
#[derive(Debug, Clone, PartialEq)]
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
    /// 应用新的画面参数；只保存在运行中的服务内存里，失败恢复旧参数。
    ApplyStreamConfig(StreamConfig),
    /// 恢复默认画面参数。
    ResetStreamConfig,
    /// Read the paired phone companion settings JSON.
    GetSettings,
    /// Submit a partial settings patch to the paired phone companion.
    UpdateSettings(Value),
    /// Pull the phone's current notifications with optional AND filters.
    ListNotifications {
        /// Exact package name filter.
        package: Option<String>,
        /// Case-insensitive exact app display name filter.
        app_name: Option<String>,
        /// Case-insensitive substring filter over title or text.
        content: Option<String>,
    },
    /// Clear one notification, one app's clearable notifications, or all.
    ClearNotifications {
        /// Target scope validated at decode time.
        scope: crate::notif_client::NotifClearScope,
    },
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
#[cfg(test)]
fn device_json(device: &DiscoveredDevice) -> Value {
    device_json_with_status(device, true, true, None)
}

/// JSON shape with reachability flags: `online=false` only after a confirmed
/// failed probe or explicit connect; `discovered=false` for remembered-only
/// devices that stopped advertising over mDNS (e.g. screen off).
/// `last_connected_ms` is the remembered last-successful-connection time; it
/// is `null` for phones this desktop never explicitly connected to, so
/// clients can tell "never connected" apart from a stale timestamp.
fn device_json_with_status(
    device: &DiscoveredDevice,
    online: bool,
    discovered: bool,
    last_connected_ms: Option<u64>,
) -> Value {
    json!({
        "did": device.did,
        "hash": device_hash(&device.did),
        "name": device.name,
        "ip": device.ip,
        "port": device.port,
        "account_hash": device.account_hash,
        "online": online,
        "discovered": discovered,
        "last_connected_ms": last_connected_ms,
    })
}

/// How often remembered-but-not-advertised devices are probed.
const DEVICE_PROBE_INTERVAL: Duration = Duration::from_secs(2);
/// TCP connect timeout for one reachability probe (companion port only).
const DEVICE_PROBE_TIMEOUT: Duration = Duration::from_millis(500);
/// Pause after a successful explicit wake before starting the mirror session.
const WAKE_SETTLE_DELAY: Duration = Duration::from_millis(400);

#[derive(Debug, Clone)]
struct ProbeEntry {
    ip: String,
    online: bool,
}

/// One device projected for `devices` replies.
#[derive(Debug, Clone)]
struct MergedDevice {
    device: DiscoveredDevice,
    online: bool,
    discovered: bool,
    /// 最近一次显式连接成功的时间（来自记忆）；从未连接过为 `None`。
    last_connected_ms: Option<u64>,
}

/// Single owner of live discovery plus remembered devices and their probe
/// state. The daemon writes `known-devices.json`; clients never persist it.
struct DeviceRegistry {
    live: Mutex<Vec<DiscoveredDevice>>,
    known: KnownDevices,
    probes: Mutex<HashMap<String, ProbeEntry>>,
}

impl DeviceRegistry {
    fn new(known_path: PathBuf) -> Arc<Self> {
        Arc::new(Self {
            live: Mutex::new(Vec::new()),
            known: KnownDevices::load(known_path),
            probes: Mutex::new(HashMap::new()),
        })
    }

    /// Replaces the live mDNS snapshot, remembers every discovered device
    /// (without rewriting unchanged periodic snapshots), and clears probe
    /// results once a device is visible again.
    fn update_live(&self, live: Vec<DiscoveredDevice>, now_ms: u64) {
        let live_dids: HashSet<String> = live.iter().map(|device| device.did.clone()).collect();
        for device in &live {
            self.known.upsert(known_from_discovered(device, now_ms), false);
        }
        self.probes
            .lock()
            .expect("probe mutex")
            .retain(|did, _| !live_dids.contains(did));
        *self.live.lock().expect("discovery mutex") = live;
    }

    /// Records a device after an explicit connect succeeded, moving it to the
    /// front of the remembered list, stamping the last-successful-connection
    /// time, and persisting the timestamp.
    fn remember(&self, device: &DiscoveredDevice, now_ms: u64) {
        let mut known = known_from_discovered(device, now_ms);
        known.last_connected_ms = Some(now_ms);
        self.known.upsert(known, true);
    }

    fn live_snapshot(&self) -> Vec<DiscoveredDevice> {
        self.live.lock().expect("discovery mutex").clone()
    }

    fn remembered_snapshot(&self) -> Vec<KnownDevice> {
        self.known.snapshot()
    }

    fn resolve_live(&self, target: &str) -> Option<DiscoveredDevice> {
        let live = self.live.lock().expect("discovery mutex");
        resolve_device(target, &live).cloned()
    }

    fn resolve_known(&self, target: &str) -> Option<DiscoveredDevice> {
        let remembered: Vec<DiscoveredDevice> = self
            .known
            .snapshot()
            .iter()
            .map(discovered_from_known)
            .collect();
        resolve_device(target, &remembered).cloned()
    }

    fn probe_targets(&self) -> Vec<KnownDevice> {
        let live: HashSet<String> = self
            .live
            .lock()
            .expect("discovery mutex")
            .iter()
            .map(|device| device.did.clone())
            .collect();
        self.known
            .snapshot()
            .into_iter()
            .filter(|device| !live.contains(&device.did))
            .collect()
    }

    fn set_probe(&self, did: &str, ip: &str, online: bool) {
        self.probes.lock().expect("probe mutex").insert(
            did.to_owned(),
            ProbeEntry {
                ip: ip.to_owned(),
                online,
            },
        );
    }

    /// Live devices (latest mDNS address/name) first, then remembered devices
    /// not currently advertised. Until the first probe result arrives a
    /// remembered device stays optimistically online. Every entry carries the
    /// remembered last-successful-connection time (`None` when this desktop
    /// has never explicitly connected to the phone).
    fn merged(&self) -> Vec<MergedDevice> {
        let live = self.live_snapshot();
        let mut seen: HashSet<String> = live.iter().map(|device| device.did.clone()).collect();
        let probes = self.probes.lock().expect("probe mutex").clone();
        let known_snapshot = self.known.snapshot();
        let connections: HashMap<&str, u64> = known_snapshot
            .iter()
            .filter_map(|device| device.last_connected_ms.map(|ms| (device.did.as_str(), ms)))
            .collect();
        let mut out: Vec<MergedDevice> = live
            .into_iter()
            .map(|device| MergedDevice {
                last_connected_ms: connections.get(device.did.as_str()).copied(),
                device,
                online: true,
                discovered: true,
            })
            .collect();
        for remembered in known_snapshot {
            if !seen.insert(remembered.did.clone()) {
                continue;
            }
            let online = probes
                .get(&remembered.did)
                .filter(|probe| probe.ip == remembered.ip)
                .is_none_or(|probe| probe.online);
            out.push(MergedDevice {
                device: discovered_from_known(&remembered),
                online,
                discovered: false,
                last_connected_ms: remembered.last_connected_ms,
            });
        }
        out
    }
}

fn known_from_discovered(device: &DiscoveredDevice, now_ms: u64) -> KnownDevice {
    KnownDevice {
        did: device.did.clone(),
        name: device.name.clone(),
        ip: device.ip.clone(),
        port: device.port,
        account_hash: device.account_hash.clone(),
        last_seen_ms: now_ms,
        last_connected_ms: None,
    }
}

fn discovered_from_known(device: &KnownDevice) -> DiscoveredDevice {
    DiscoveredDevice {
        did: device.did.clone(),
        name: device.name.clone(),
        ip: device.ip.clone(),
        port: device.port,
        account_hash: device.account_hash.clone(),
    }
}

fn device_address(device: &DiscoveredDevice) -> Option<SocketAddr> {
    device
        .ip
        .parse::<IpAddr>()
        .ok()
        .map(|ip| SocketAddr::from((ip, device.port)))
}

/// Reachability probe: opens a TCP connection to the companion port and closes
/// it immediately without sending any bytes. This wakes nothing.
fn probe_companion_port(ip: &str) -> bool {
    let Ok(ip) = ip.parse::<IpAddr>() else {
        return false;
    };
    let address = SocketAddr::from((ip, companion::COMPANION_PORT));
    TcpStream::connect_timeout(&address, DEVICE_PROBE_TIMEOUT).is_ok()
}

fn spawn_device_probe(registry: Arc<DeviceRegistry>, stop: Arc<AtomicBool>) {
    let _ = std::thread::Builder::new()
        .name("mirror-device-probe".to_owned())
        .spawn(move || {
            while !stop.load(Ordering::SeqCst) {
                let targets = registry.probe_targets();
                if !targets.is_empty() {
                    let results: Vec<(String, String, bool)> = std::thread::scope(|scope| {
                        let handles: Vec<_> = targets
                            .iter()
                            .map(|device| {
                                let did = device.did.clone();
                                let ip = device.ip.clone();
                                scope.spawn(move || {
                                    let online = probe_companion_port(&ip);
                                    (did, ip, online)
                                })
                            })
                            .collect();
                        handles
                            .into_iter()
                            .filter_map(|handle| handle.join().ok())
                            .collect()
                    });
                    if stop.load(Ordering::SeqCst) {
                        break;
                    }
                    for (did, ip, online) in results {
                        registry.set_probe(&did, &ip, online);
                    }
                }
                let deadline = Instant::now() + DEVICE_PROBE_INTERVAL;
                while !stop.load(Ordering::SeqCst) && Instant::now() < deadline {
                    std::thread::sleep(Duration::from_millis(100));
                }
            }
        });
}

/// 连接线程可直接读取的共享快照：`status` 与 `devices` 不排队等待主循环，
/// 避免截图/输入等耗时命令执行期间心跳超时。
#[derive(Clone)]
struct FastControl {
    status: Arc<Mutex<Option<Value>>>,
    state_seq: Arc<AtomicU64>,
    shared: Arc<StreamShared>,
    control: Arc<Mutex<ControlState>>,
    locked: Arc<AtomicBool>,
    stream_config: Arc<Mutex<StreamConfigRuntime>>,
    raw: Arc<RawCapture>,
    session_alive: Arc<AtomicBool>,
    devices: Arc<DeviceRegistry>,
}

impl FastControl {
    fn status_reply(&self, client: Option<&str>, now: u64) -> Value {
        self.control
            .lock()
            .expect("control mutex")
            .touch_owner(client, now);
        let (meta, frames, bytes) = self.shared.stats();
        let running = self.session_alive.load(Ordering::SeqCst);
        self.raw.request_probe();
        let display = effective_display_size(&self.raw, &self.shared, &self.stream_config);
        let owner = self
            .control
            .lock()
            .expect("control mutex")
            .owner_info(now)
            .map(|(client, last_seen_ms)| {
                json!({"client": client, "last_seen_ms": last_seen_ms})
            });
        let stream_config_json = {
            let cfg = self.stream_config.lock().expect("config mutex");
            stream_config_status_json(&cfg, &self.shared)
        };
        json!({
            "ok": true,
            "running": running,
            "display": {"width": display.0, "height": display.1},
            "stream": {
                "codec": meta.codec,
                "width": meta.width,
                "height": meta.height,
                "frames": frames,
                "bytes": bytes,
            },
            "stream_config": stream_config_json,
            "state": self.status.lock().expect("status mutex").as_ref(),
            "state_seq": self.state_seq.load(Ordering::SeqCst),
            "control": owner,
            "locked": self.locked.load(Ordering::SeqCst),
        })
    }

    fn devices_reply(&self, client: Option<&str>, now: u64) -> Value {
        self.control
            .lock()
            .expect("control mutex")
            .touch_owner(client, now);
        let devices: Vec<Value> = self
            .devices
            .merged()
            .into_iter()
            .map(|entry| {
                device_json_with_status(
                    &entry.device,
                    entry.online,
                    entry.discovered,
                    entry.last_connected_ms,
                )
            })
            .collect();
        json!({"ok": true, "devices": devices})
    }
}

/// Runs mDNS discovery in the background so `devices` and query targets of
/// `mirror-start` always see a fresh snapshot without paying the discovery
/// startup latency per command.
fn spawn_discovery(
    identity: mc_proto::did::DidShort,
    stop: Arc<AtomicBool>,
    registry: Arc<DeviceRegistry>,
) {
    // Thread creation failure leaves an empty live snapshot; the daemon keeps
    // serving commands, remembered devices remain available, and
    // `mirror-start` still accepts literal addresses.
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
                        registry.update_live(
                            discovery_snapshot(active, identity),
                            crate::now_millis(),
                        );
                        std::thread::sleep(Duration::from_millis(250));
                    }
                }
            }
        });
}

/// Resolves `did:xxx` / `name:xxx` / a bare did-or-name substring against a
/// discovery snapshot. Matching is case-insensitive `contains`, mirroring
/// `native_send::discover_peer`.
fn resolve_device<'a>(
    target: &str,
    snapshot: &'a [DiscoveredDevice],
) -> Option<&'a DiscoveredDevice> {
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
}

#[cfg(test)]
fn resolve_peer(target: &str, snapshot: &[DiscoveredDevice]) -> Option<SocketAddr> {
    resolve_device(target, snapshot).and_then(device_address)
}

/// Resolves a query target against the live discovery snapshot, polling up
/// to [`DISCOVERY_RESOLVE_TIMEOUT`] while adverts arrive.
fn wait_discovered_device(
    target: &str,
    registry: &DeviceRegistry,
) -> Result<DiscoveredDevice, String> {
    let deadline = std::time::Instant::now() + DISCOVERY_RESOLVE_TIMEOUT;
    loop {
        if let Some(device) = registry.resolve_live(target) {
            return Ok(device);
        }
        if std::time::Instant::now() >= deadline {
            return Err(format!("device not found: {target}"));
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// Handles `mirror-start` with a query target: live mDNS first, then a
/// remembered device (explicit wake only after a lease check), and finally a
/// bounded discovery wait. Only this explicit connect path may wake the phone.
fn start_query(
    target: &str,
    client: Option<&str>,
    control: &Arc<Mutex<ControlState>>,
    registry: &DeviceRegistry,
    mirror_start: &dyn Fn(SocketAddr, Option<&str>) -> Value,
) -> Value {
    if let Some(device) = registry.resolve_live(target) {
        let Some(address) = device_address(&device) else {
            return json!({"ok": false, "error": format!("device not found: {target}")});
        };
        let reply = mirror_start(address, client);
        if reply.get("ok").and_then(Value::as_bool) == Some(true) {
            registry.remember(&device, crate::now_millis());
            registry.set_probe(&device.did, &device.ip, true);
        }
        return reply;
    }
    if let Some(device) = registry.resolve_known(target) {
        if let Err(busy) = control
            .lock()
            .expect("control mutex")
            .ensure_acquirable(client, monotonic_ms())
        {
            return busy;
        }
        let Some(address) = device_address(&device) else {
            return json!({"ok": false, "error": format!("device not found: {target}")});
        };
        let key = match companion::pairing_key() {
            Ok(key) => key,
            Err(error) => {
                return json!({"ok": false, "error": format!("wake failed: {error}")});
            }
        };
        match companion::wake_screen(address.ip(), &key) {
            Ok(()) => std::thread::sleep(WAKE_SETTLE_DELAY),
            // 旧版配套软件不认识 WAKE，按记忆地址直接尝试连接即可。
            Err(WakeScreenError::Unsupported) => {}
            Err(WakeScreenError::Offline(_)) => {
                registry.set_probe(&device.did, &device.ip, false);
                return json!({"ok": false, "error": format!("device offline: {target}")});
            }
            Err(WakeScreenError::Rejected(reason)) => {
                return json!({"ok": false, "error": format!("wake failed: {reason}")});
            }
        }
        let reply = mirror_start(address, client);
        if reply.get("ok").and_then(Value::as_bool) == Some(true) {
            registry.remember(&device, crate::now_millis());
            registry.set_probe(&device.did, &device.ip, true);
        }
        return reply;
    }
    match wait_discovered_device(target, registry) {
        Ok(device) => {
            let Some(address) = device_address(&device) else {
                return json!({"ok": false, "error": format!("device not found: {target}")});
            };
            let reply = mirror_start(address, client);
            if reply.get("ok").and_then(Value::as_bool) == Some(true) {
                registry.remember(&device, crate::now_millis());
                registry.set_probe(&device.did, &device.ip, true);
            }
            reply
        }
        Err(error) => json!({"ok": false, "error": error}),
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
            "get-settings" => Ok(Self::GetSettings),
            "update-settings" => {
                let patch = value
                    .get("patch")
                    .ok_or_else(|| "missing patch".to_owned())?;
                if !patch.is_object() {
                    return Err("update-settings patch must be a JSON object".to_owned());
                }
                Ok(Self::UpdateSettings(patch.clone()))
            }
            "list-notifications" => {
                let optional_filter = |key: &str| -> Result<Option<String>, String> {
                    match value.get(key) {
                        None | Some(Value::Null) => Ok(None),
                        Some(Value::String(text)) => Ok(Some(text.clone())),
                        Some(_) => Err(format!("invalid {key}")),
                    }
                };
                Ok(Self::ListNotifications {
                    package: optional_filter("package")?,
                    app_name: optional_filter("app_name")?,
                    content: optional_filter("content")?,
                })
            }
            "clear-notifications" => {
                let scope = value
                    .get("scope")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing or invalid scope".to_owned())?;
                let optional_string = |key: &str| -> Result<Option<&str>, String> {
                    match value.get(key) {
                        None | Some(Value::Null) => Ok(None),
                        Some(Value::String(text)) => Ok(Some(text.as_str())),
                        Some(_) => Err(format!("invalid {key}")),
                    }
                };
                let key = optional_string("key")?;
                let package = optional_string("package")?;
                let clear_scope = match scope {
                    "key" => {
                        if package.is_some() {
                            return Err("scope key must not include package".to_owned());
                        }
                        let key = key
                            .filter(|key| !key.is_empty() && key.len() <= 512)
                            .ok_or_else(|| "missing or invalid key".to_owned())?;
                        crate::notif_client::NotifClearScope::Key(key.to_owned())
                    }
                    "app" => {
                        if key.is_some() {
                            return Err("scope app must not include key".to_owned());
                        }
                        let package = package
                            .filter(|package| valid_package_name(package))
                            .ok_or_else(|| "missing or invalid package".to_owned())?;
                        crate::notif_client::NotifClearScope::App(package.to_owned())
                    }
                    "all" => {
                        if key.is_some() || package.is_some() {
                            return Err("scope all must not include key or package".to_owned());
                        }
                        crate::notif_client::NotifClearScope::All
                    }
                    other => return Err(format!("unknown clear scope `{other}`")),
                };
                Ok(Self::ClearNotifications { scope: clear_scope })
            }
            "apply-stream-config" => {
                let field_u32 = |key: &str| -> Result<u32, String> {
                    value
                        .get(key)
                        .and_then(Value::as_u64)
                        .and_then(|raw| u32::try_from(raw).ok())
                        .ok_or_else(|| format!("missing or invalid {key}"))
                };
                let bitrate_kbps = match value.get("bitrate_kbps") {
                    None | Some(Value::Null) => 0,
                    Some(raw) => raw
                        .as_u64()
                        .and_then(|v| u32::try_from(v).ok())
                        .ok_or_else(|| "missing or invalid bitrate_kbps".to_owned())?,
                };
                let codec = value
                    .get("codec")
                    .and_then(Value::as_str)
                    .ok_or_else(|| "missing or invalid codec".to_owned())?
                    .to_owned();
                Ok(Self::ApplyStreamConfig(StreamConfig {
                    width: field_u32("width")?,
                    height: field_u32("height")?,
                    bitrate_kbps,
                    codec,
                    fps: field_u32("fps")?,
                }))
            }
            "reset-stream-config" => Ok(Self::ResetStreamConfig),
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
            Self::GetSettings => json!({"command": "get-settings"}).to_string(),
            Self::UpdateSettings(patch) => {
                json!({"command": "update-settings", "patch": patch}).to_string()
            }
            Self::ListNotifications {
                package,
                app_name,
                content,
            } => {
                let mut body = json!({"command": "list-notifications"});
                if let Some(package) = package {
                    body["package"] = json!(package);
                }
                if let Some(app_name) = app_name {
                    body["app_name"] = json!(app_name);
                }
                if let Some(content) = content {
                    body["content"] = json!(content);
                }
                body.to_string()
            }
            Self::ClearNotifications { scope } => match scope {
                crate::notif_client::NotifClearScope::Key(key) => {
                    json!({"command": "clear-notifications", "scope": "key", "key": key})
                        .to_string()
                }
                crate::notif_client::NotifClearScope::App(package) => json!({
                    "command": "clear-notifications",
                    "scope": "app",
                    "package": package,
                })
                .to_string(),
                crate::notif_client::NotifClearScope::All => {
                    json!({"command": "clear-notifications", "scope": "all"}).to_string()
                }
            },
            Self::ApplyStreamConfig(config) => json!({
                "command": "apply-stream-config",
                "width": config.width,
                "height": config.height,
                "bitrate_kbps": config.bitrate_kbps,
                "codec": config.codec,
                "fps": config.fps,
            })
            .to_string(),
            Self::ResetStreamConfig => json!({"command": "reset-stream-config"}).to_string(),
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
    let stream_config: Arc<Mutex<StreamConfigRuntime>> =
        Arc::new(Mutex::new(StreamConfigRuntime::default()));
    let stream_size = Arc::new(AtomicU64::new(0));
    let suppress_wfd = Arc::new(AtomicBool::new(false));
    let raw: Arc<RawCapture> = Arc::new(RawCapture::new());
    {
        let raw_control = Arc::clone(&control);
        raw.attach_display(Arc::clone(&stream_size), move || {
            raw_control
                .lock()
                .expect("control mutex")
                .invalidate_pointer();
        });
    }
    let start_raw = Arc::clone(&raw);
    let session_alive = Arc::new(AtomicBool::new(false));
    let start_alive = Arc::clone(&session_alive);
    // 当前投屏会话的手机地址：接管通知线程只按租约归属与这个地址驱动手机。
    let session_phone_ip: Arc<Mutex<Option<IpAddr>>> = Arc::new(Mutex::new(None));
    let start_phone_ip = Arc::clone(&session_phone_ip);
    let start_config = Arc::clone(&stream_config);
    let start_suppress = Arc::clone(&suppress_wfd);
    let start_stream_size = Arc::clone(&stream_size);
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
        // 同一设备、存活会话重复 mirror-start：幂等复用现有会话，保留串流参数与指针。
        if let Some(current) = guard.as_ref()
            && current.peer() == peer
            && start_alive.load(Ordering::SeqCst)
        {
            drop(guard);
            if let Err(busy) = start_control
                .lock()
                .expect("control mutex")
                .acquire_preserving_pointer(client, monotonic_ms())
            {
                return busy;
            }
            if start_alive.load(Ordering::SeqCst) {
                *start_phone_ip.lock().expect("session phone mutex") = Some(peer.ip());
            }
            return json!({"ok": true, "started": peer.to_string(), "reused": true});
        }
        // A live session owns the phone's single mirror slot; restart from
        // scratch rather than racing two controllers against one peer.
        if let Some(mut current) = guard.take() {
            // stop() 会 join worker，旧会话的 Stopped 回调在返回前执行并清理租约与流状态。
            current.stop();
        }
        // 旧会话清理后显式重置流状态、画面参数与锁屏投影，再为新会话获取租约：
        // 旧 Stopped 回调不会清掉新租约。
        control_shared.clear_streaming();
        reset_stream_config_for_session_end(&start_config, &start_suppress);
        start_locked.store(false, Ordering::SeqCst);
        start_raw.clear_peer();
        start_alive.store(false, Ordering::SeqCst);
        *start_phone_ip.lock().expect("session phone mutex") = None;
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
        let suppress_video = Arc::clone(&start_suppress);
        let config_video = Arc::clone(&start_config);
        let config_state = Arc::clone(&start_config);
        let suppress_state = Arc::clone(&start_suppress);
        let raw_state = Arc::clone(&start_raw);
        let stream_size_state = Arc::clone(&start_stream_size);
        let alive_slot = Arc::clone(&start_alive);
        let stopped_phone_ip = Arc::clone(&start_phone_ip);
        // 默认预览由配套软件低分辨率采集；启动瞬间先挡住系统投屏帧，
        // 等配套软件就绪或明确失败后再放开系统投屏回退。
        start_suppress.store(true, Ordering::SeqCst);
        // 先记录手机地址再置存活，避免通知线程看到存活却拿不到地址。
        *start_phone_ip.lock().expect("session phone mutex") = Some(peer.ip());
        start_alive.store(true, Ordering::SeqCst);
        let controller = MirrorController::start_with_audio_and_stream_size(
            build_options(peer),
            Arc::clone(&start_stream_size),
            move |au| {
                // 与来源切换共用参数锁：切换时先置抑制并完成共享流代次切换，
                // 已进入回调的系统投屏帧不会在这次切换后混进新流。
                let cfg = config_video.lock().expect("config mutex");
                // 配套软件按目标参数采集时，系统镜像帧不进入共享流。
                if !suppress_video.load(Ordering::SeqCst) && cfg.companion.is_none() {
                    video_shared.push_video(&au);
                }
            },
            |_| {},
            move |event| {
                match &event {
                    MirrorStateEvent::Streaming {
                        width,
                        height,
                        codec,
                    } => {
                        let meta = StreamMeta {
                            codec: codec.clone(),
                            width: *width,
                            height: *height,
                        };
                        let mut cfg = config_state.lock().expect("config mutex");
                        cfg.wfd_meta = Some(meta.clone());
                        let suppressed = suppress_state.load(Ordering::SeqCst)
                            || cfg.companion.is_some();
                        // 无原始通道时输入坐标以系统投屏协商尺寸为基准；
                        // 已配对时原始通道探测到的原生显示尺寸会覆盖这里。
                        if raw_state.display_size() == (0, 0) {
                            crate::native_mirror::store_stream_size(
                                stream_size_state.as_ref(),
                                *width,
                                *height,
                            );
                        }
                        if !suppressed {
                            state_shared.set_streaming(*width, *height, codec);
                            cfg.actual = Some(StreamActual::from_wfd(&meta));
                            cfg.source = StreamSource::Wfd;
                            // 系统投屏只作为配套软件不可用时的回退，永远不算目标参数生效。
                            cfg.effective = false;
                            if cfg.error.is_none() {
                                cfg.error = Some("当前参数未生效，画面来自系统投屏".to_owned());
                            }
                        }
                    }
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
                        reset_stream_config_for_session_end(&config_state, &suppress_state);
                        raw_state.clear_peer();
                        *stopped_phone_ip.lock().expect("session phone mutex") = None;
                        alive_slot.store(false, Ordering::SeqCst);
                    }
                    _ => {}
                }
                *status_slot.lock().expect("status mutex") = serde_json::to_value(&event).ok();
                seq_slot.fetch_add(1, Ordering::SeqCst);
            },
        );
        *guard = Some(controller);
        if start_alive.load(Ordering::SeqCst) {
            start_raw.set_peer(peer.ip());
            start_default_companion(&start_config, &start_suppress, peer.ip());
            if !start_alive.load(Ordering::SeqCst) {
                start_raw.clear_peer();
                reset_stream_config_for_session_end(&start_config, &start_suppress);
            }
        }
        json!({"ok": true, "started": peer.to_string()})
    };

    // 接管通知线程只观察租约归属与当前手机会话地址，不持有锁执行网络 IO。
    let monitor_stop = Arc::new(AtomicBool::new(false));
    let monitor_handle = {
        let monitor_stop = Arc::clone(&monitor_stop);
        let monitor_control = Arc::clone(&control);
        let monitor_alive = Arc::clone(&session_alive);
        let monitor_phone_ip = Arc::clone(&session_phone_ip);
        match crate::ai_takeover::spawn_monitor(monitor_stop, move || {
            let now = monotonic_ms();
            let ai_owner = monitor_control
                .lock()
                .expect("control mutex")
                .owner_info(now)
                .is_some_and(|(client, _)| client.starts_with("sandbox-"));
            if !ai_owner || !monitor_alive.load(Ordering::SeqCst) {
                return None;
            }
            *monitor_phone_ip.lock().expect("session phone mutex")
        }) {
            Ok(handle) => Some(handle),
            Err(error) => {
                eprintln!("mirror-serve: cannot start AI takeover monitor thread: {error}");
                None
            }
        }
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
    let devices = DeviceRegistry::new(dir.join("known-devices.json"));
    spawn_discovery(
        options.identity,
        Arc::clone(&discovery_stop),
        Arc::clone(&devices),
    );
    spawn_device_probe(Arc::clone(&devices), Arc::clone(&discovery_stop));

    let fast = FastControl {
        status: Arc::clone(&status),
        state_seq: Arc::clone(&state_seq),
        shared: Arc::clone(&stream_shared),
        control: Arc::clone(&control),
        locked: Arc::clone(&locked),
        stream_config: Arc::clone(&stream_config),
        raw: Arc::clone(&raw),
        session_alive: Arc::clone(&session_alive),
        devices: Arc::clone(&devices),
    };
    let (command_rx, accept_stop) = bind_control(&control_path, fast.clone())?;
    println!(
        "mirror-serve: control endpoint {} stream port {}",
        control_path.display(),
        stream.port
    );

    // 配套软件帧必须独立于控制主循环持续灌入：主循环在等待截图屏障/解码或处理
    // 其他命令时会阻塞，若仍由主循环轮询，截图会等不到新帧，预览也会按 100ms 成批卡顿。
    // 单独线程定时消费事件，并处理 watcher 提出的关键帧请求。
    let pump_stop = Arc::new(AtomicBool::new(false));
    let pump_handle = {
        let pump_stop = Arc::clone(&pump_stop);
        let pump_config = Arc::clone(&stream_config);
        let pump_shared = Arc::clone(&stream_shared);
        let pump_session = Arc::clone(&session);
        let pump_control = Arc::clone(&control);
        let pump_suppress = Arc::clone(&suppress_wfd);
        std::thread::Builder::new()
            .name("mcl-companion-pump".to_owned())
            .spawn(move || {
                while !pump_stop.load(Ordering::SeqCst) {
                    pump_companion(
                        &pump_config,
                        &pump_shared,
                        &pump_session,
                        &pump_control,
                        &pump_suppress,
                    );
                    service_keyframe_request(&pump_shared, &pump_config, &pump_session);
                    std::thread::sleep(Duration::from_millis(5));
                }
            })
            .map_err(|error| format!("cannot start companion pump thread: {error}"))?
    };
    while !stop.load(Ordering::SeqCst) {
        let (request, answer) = match command_rx.recv_timeout(Duration::from_millis(100)) {
            Ok(request) => request,
            Err(RecvTimeoutError::Timeout) => continue,
            Err(RecvTimeoutError::Disconnected) => break,
        };
        let reply = match request {
            Ok(request) => handle_command(
                request,
                &fast,
                &session,
                probe.as_ref(),
                &stream_shared,
                &control,
                &locked,
                &stream_config,
                &raw,
                &suppress_wfd,
                stop,
                &mirror_start,
                &devices,
                &session_phone_ip,
            ),
            Err(error) => json!({"ok": false, "error": error}),
        };
        let _ = answer.send(reply);
    }

    pump_stop.store(true, Ordering::SeqCst);
    let _ = pump_handle.join();
    // 退出前先让接管线程发送一次尽力结束通知，再停止投屏会话。
    monitor_stop.store(true, Ordering::SeqCst);
    if let Some(handle) = monitor_handle {
        let _ = handle.join();
    }
    if let Some(mut controller) = session.lock().expect("session mutex").take() {
        controller.stop();
    }
    control.lock().expect("control mutex").clear();
    reset_stream_config_for_session_end(&stream_config, &suppress_wfd);
    raw.clear_peer();
    *session_phone_ip.lock().expect("session phone mutex") = None;
    session_alive.store(false, Ordering::SeqCst);
    discovery_stop.store(true, Ordering::SeqCst);
    accept_stop.store(true, Ordering::Relaxed);
    let _ = std::fs::remove_file(&control_path);
    let _ = std::fs::remove_file(&stream_path);
    Ok(())
}

#[allow(clippy::too_many_lines, clippy::too_many_arguments)]
fn handle_command(
    request: MirrorRequest,
    fast: &FastControl,
    session: &Arc<Mutex<Option<MirrorController>>>,
    probe: Option<&AccountProbe>,
    shared: &Arc<StreamShared>,
    control: &Arc<Mutex<ControlState>>,
    locked: &Arc<AtomicBool>,
    stream_config: &Arc<Mutex<StreamConfigRuntime>>,
    raw: &Arc<RawCapture>,
    suppress_wfd: &Arc<AtomicBool>,
    stop: &AtomicBool,
    mirror_start: &dyn Fn(SocketAddr, Option<&str>) -> Value,
    devices: &Arc<DeviceRegistry>,
    session_phone_ip: &Arc<Mutex<Option<IpAddr>>>,
) -> Value {
    let now = monotonic_ms();
    let client = request.client.as_deref();
    // owner 的任意命令刷新租约活动时间；过期租约在这里被清掉。
    control
        .lock()
        .expect("control mutex")
        .touch_owner(client, now);
    match request.command {
        MirrorCommand::Status => fast.status_reply(client, now),
        MirrorCommand::Devices => fast.devices_reply(client, now),
        MirrorCommand::MirrorStart(peer) => match peer {
            MirrorPeer::Address(address) => mirror_start(address, client),
            MirrorPeer::Query(target) => {
                start_query(&target, client, control, devices, mirror_start)
            }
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
            reset_stream_config_for_session_end(stream_config, suppress_wfd);
            raw.clear_peer();
            *session_phone_ip.lock().expect("session phone mutex") = None;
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
            let display = effective_display_size(raw, shared, stream_config);
            if let Err(error) = validate_action_points(&action, display) {
                return json!({"ok": false, "error": error});
            }
            match dispatch_action(controller, &action) {
                Ok(()) => {
                    // 新鲜画面屏障直接使用手机单调时钟：原始画面时间戳来自同一时钟，
                    // 不再受视频编码流是否出帧、PTS 偏移或 GOP 缓冲影响。
                    // 无配套软件时回退到投屏流帧的 PTS 偏移窗口生成屏障。
                    let mut reply = json!({"ok": true});
                    if let Ok(phone_us) = raw.phone_now_us() {
                        reply["fresh_barrier_90k"] =
                            json!(phone_fresh_barrier_90k(phone_us));
                    } else if let Some(barrier) = shared.fresh_barrier_90k(monotonic_ms()) {
                        reply["fresh_barrier_90k"] = json!(barrier);
                    }
                    reply
                }
                Err(error) => json!({"ok": false, "error": error}),
            }
        }
        MirrorCommand::Screenshot(out) => {
            // Raw Annex-B dumps keep the ffplay verification path; every other
            // extension writes a PNG from the independent raw frame channel.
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
                let raw_result = raw.capture(0, 3_000);
                let png_and_size = match raw_result {
                    Ok(frame) => crate::mirror_screenshot::encode_rgba_png(
                        &frame.rgba,
                        frame.width,
                        frame.height,
                    )
                    .map(|png| (png, frame.width, frame.height)),
                    Err(error) => {
                        // 无配套软件时原始通道不可用，回退到最近可解码的投屏 GOP。
                        if raw.display_size() != (0, 0) {
                            return json!({"ok": false, "error": error});
                        }
                        match wfd_capture_png(shared, control, None, 3_000, false) {
                            Ok(capture) => Ok((capture.png, capture.width, capture.height)),
                            Err(fallback) => Err(format!(
                                "{error}（投屏流截图回退失败：{fallback}）"
                            )),
                        }
                    }
                };
                match png_and_size {
                    Ok((png, width, height)) => match std::fs::write(&out, png) {
                        Ok(()) => json!({
                            "ok": true,
                            "format": "png",
                            "out": out.to_string_lossy(),
                            "width": width,
                            "height": height,
                        }),
                        Err(error) => json!({
                            "ok": false,
                            "error": format!("cannot write {}: {error}", out.display()),
                        }),
                    },
                    Err(error) => json!({"ok": false, "error": error}),
                }
            }
        }
        MirrorCommand::Capture {
            barrier_90k,
            timeout_ms,
            pointer,
        } => {
            // 只做短暂运行态检查，等待原始画面/解压/PNG 编码期间不持有会话锁。
            if session.lock().expect("session mutex").is_none() {
                return json!({"ok": false, "error": "mirror session is not running"});
            }
            if let Err(busy) = control.lock().expect("control mutex").check_owner(client, now) {
                return busy;
            }
            capture_reply(raw, shared, control, barrier_90k, timeout_ms, pointer)
        }
        MirrorCommand::PointerMove { x, y } => {
            if let Err(busy) = control.lock().expect("control mutex").check_owner(client, now) {
                return busy;
            }
            raw.request_probe();
            let resolution = effective_display_size(raw, shared, stream_config);
            if resolution.0 == 0 || resolution.1 == 0 {
                return json!({
                    "ok": false,
                    "error": "display resolution is not known yet; try again once connected"
                });
            }
            if x >= resolution.0 || y >= resolution.1 {
                return json!({
                    "ok": false,
                    "error": format!(
                        "pointer ({x}, {y}) is outside the display resolution {}x{}",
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
            let peer_ip = {
                let guard = session.lock().expect("session mutex");
                let Some(controller) = guard.as_ref() else {
                    return json!({"ok": false, "error": "mirror session is not running"});
                };
                controller.peer().ip()
            };
            if let Err(busy) = control.lock().expect("control mutex").check_owner(client, now) {
                return busy;
            }
            let package_name = package.clone();
            let key = match crate::companion::pairing_key() {
                Ok(key) => key,
                Err(error) => return json!({"ok": false, "error": error}),
            };
            if let Err(error) = crate::companion::launch_app(peer_ip, &key, &package) {
                return json!({"ok": false, "error": error});
            }
            json!({"ok": true, "package": package_name})
        }
        MirrorCommand::GetSettings => {
            let peer_ip = match settings_peer_and_owner(session, control, client, now) {
                Ok(ip) => ip,
                Err(reply) => return reply,
            };
            let result = match companion::pairing_key() {
                Ok(key) => companion::get_settings(peer_ip, &key),
                Err(error) => Err(companion::SettingsError::Failed(error)),
            };
            settings_reply(result)
        }
        MirrorCommand::UpdateSettings(patch) => {
            let peer_ip = match settings_peer_and_owner(session, control, client, now) {
                Ok(ip) => ip,
                Err(reply) => return reply,
            };
            let result = match companion::pairing_key() {
                Ok(key) => companion::update_settings(peer_ip, &key, &patch),
                Err(error) => Err(companion::SettingsError::Failed(error)),
            };
            settings_reply(result)
        }
        MirrorCommand::ListNotifications {
            package,
            app_name,
            content,
        } => {
            let Some(ip) = resolve_notification_phone(session_phone_ip, devices) else {
                return notif_error_reply(notif_client::NotifError::Offline(
                    "无法定位手机：请先连接过该手机，或让手机与电脑处在同一局域网后再试。"
                        .to_owned(),
                ));
            };
            let key = match companion::pairing_key() {
                Ok(key) => key,
                Err(error) => {
                    return notif_error_reply(notif_client::NotifError::Failed(error));
                }
            };
            match notif_client::list_notifications(ip, &key) {
                Ok(value) => {
                    let all = value
                        .get("notifications")
                        .and_then(Value::as_array)
                        .map_or(&[][..], Vec::as_slice);
                    let total = all.len();
                    let filtered = filter_notifications(
                        all,
                        package.as_deref(),
                        app_name.as_deref(),
                        content.as_deref(),
                    );
                    json!({"ok": true, "notifications": filtered, "total": total})
                }
                Err(error) => notif_error_reply(error),
            }
        }
        MirrorCommand::ClearNotifications { scope } => {
            let session_running = session.lock().expect("session mutex").is_some();
            if let Err(busy) = clear_notifications_lease_gate(session_running, control, client, now)
            {
                return busy;
            }
            let Some(ip) = resolve_notification_phone(session_phone_ip, devices) else {
                return notif_error_reply(notif_client::NotifError::Offline(
                    "无法定位手机：请先连接过该手机，或让手机与电脑处在同一局域网后再试。"
                        .to_owned(),
                ));
            };
            let key = match companion::pairing_key() {
                Ok(key) => key,
                Err(error) => {
                    return notif_error_reply(notif_client::NotifError::Failed(error));
                }
            };
            match notif_client::clear_notifications(ip, &key, &scope) {
                Ok(value) => {
                    let cleared = value.get("cleared").and_then(Value::as_u64).unwrap_or(0);
                    let skipped = value
                        .get("skipped")
                        .cloned()
                        .unwrap_or_else(|| json!([]));
                    json!({"ok": true, "cleared": cleared, "skipped": skipped})
                }
                Err(error) => notif_error_reply(error),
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
            request_active_keyframe(controller, stream_config);
            json!({"ok": true})
        }
        MirrorCommand::ApplyStreamConfig(config) => {
            let reply = apply_stream_config(config, session, shared, stream_config, suppress_wfd);
            let status_json = {
                let cfg = stream_config.lock().expect("config mutex");
                stream_config_status_json(&cfg, shared)
            };
            match reply {
                Ok(()) => json!({"ok": true, "stream_config": status_json}),
                Err(error) => {
                    json!({"ok": false, "error": error, "stream_config": status_json})
                }
            }
        }
        MirrorCommand::ResetStreamConfig => {
            let reply = reset_stream_config(session, shared, stream_config, suppress_wfd);
            let status_json = {
                let cfg = stream_config.lock().expect("config mutex");
                stream_config_status_json(&cfg, shared)
            };
            match reply {
                Ok(()) => json!({"ok": true, "stream_config": status_json}),
                Err(error) => {
                    json!({"ok": false, "error": error, "stream_config": status_json})
                }
            }
        }
        MirrorCommand::Shutdown => {
            stop.store(true, Ordering::SeqCst);
            json!({"ok": true, "shutdown": true})
        }
    }
}

/// 设置命令共用前置校验：必须有存活投屏会话，且当前租约属于调用方。
fn settings_peer_and_owner(
    session: &Arc<Mutex<Option<MirrorController>>>,
    control: &Arc<Mutex<ControlState>>,
    client: Option<&str>,
    now: u64,
) -> Result<IpAddr, Value> {
    let peer_ip = {
        let guard = session.lock().expect("session mutex");
        let Some(controller) = guard.as_ref() else {
            return Err(json!({"ok": false, "error": "mirror session is not running"}));
        };
        controller.peer().ip()
    };
    if let Err(busy) = control.lock().expect("control mutex").check_owner(client, now) {
        return Err(busy);
    }
    Ok(peer_ip)
}

fn settings_reply(result: Result<Value, companion::SettingsError>) -> Value {
    match result {
        Ok(settings) => json!({"ok": true, "settings": settings}),
        Err(companion::SettingsError::Invalid(message)) => {
            json!({"ok": false, "error": "settings_invalid", "message": message})
        }
        Err(companion::SettingsError::Unsupported) => json!({
            "ok": false,
            "error": "settings_unsupported",
            "message": "手机上的 YCode 互联版本过旧，请更新配套软件后再读写设置。",
        }),
        Err(companion::SettingsError::Failed(message)) => {
            json!({"ok": false, "error": "settings_failed", "message": message})
        }
    }
}

/// 通知命令定位手机时不唤醒设备，最多探测的记住设备数（按最近使用排序）。
const NOTIF_REMEMBERED_PROBE_LIMIT: usize = 4;

/// 与配套软件一致的包名合法性校验。
fn valid_package_name(package: &str) -> bool {
    package.len() <= 255
        && package
            .chars()
            .next()
            .is_some_and(|first| first.is_ascii_alphabetic())
        && package
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '.')
}

/// 按包名（精确）、应用显示名（忽略大小写精确）、内容（忽略大小写子串匹配
/// 标题或正文）筛选通知；多条件同时满足（AND），保持手机返回的新到旧顺序。
fn filter_notifications(
    items: &[Value],
    package: Option<&str>,
    app_name: Option<&str>,
    content: Option<&str>,
) -> Vec<Value> {
    let app_filter = app_name.map(str::to_lowercase);
    let content_filter = content.map(str::to_lowercase);
    items
        .iter()
        .filter(|item| {
            if let Some(package) = package
                && item.get("package").and_then(Value::as_str) != Some(package)
            {
                return false;
            }
            if let Some(app) = &app_filter {
                let Some(item_app) = item.get("app_name").and_then(Value::as_str) else {
                    return false;
                };
                if item_app.to_lowercase() != *app {
                    return false;
                }
            }
            if let Some(needle) = &content_filter {
                let title = item.get("title").and_then(Value::as_str).unwrap_or("");
                let text = item.get("text").and_then(Value::as_str).unwrap_or("");
                if !title.to_lowercase().contains(needle.as_str())
                    && !text.to_lowercase().contains(needle.as_str())
                {
                    return false;
                }
            }
            true
        })
        .cloned()
        .collect()
}

/// 通知与清除共用的手机定位：会话手机 IP → 实时发现快照首台可用地址 →
/// 记住设备按最近使用顺序做 TCP 可达性探测（最多 4 台，不发送唤醒）。
fn resolve_notification_phone(
    session_phone_ip: &Arc<Mutex<Option<IpAddr>>>,
    devices: &DeviceRegistry,
) -> Option<IpAddr> {
    resolve_notification_phone_with(
        *session_phone_ip.lock().expect("session phone mutex"),
        devices,
        probe_companion_port,
    )
}

fn resolve_notification_phone_with(
    session_ip: Option<IpAddr>,
    devices: &DeviceRegistry,
    probe: impl Fn(&str) -> bool,
) -> Option<IpAddr> {
    if let Some(ip) = session_ip {
        return Some(ip);
    }
    if let Some(ip) = devices
        .live_snapshot()
        .iter()
        .find_map(|device| device.ip.parse::<IpAddr>().ok())
    {
        return Some(ip);
    }
    for device in devices
        .remembered_snapshot()
        .into_iter()
        .filter(|device| device.ip.parse::<IpAddr>().is_ok())
        .take(NOTIF_REMEMBERED_PROBE_LIMIT)
    {
        if probe(&device.ip) {
            return device.ip.parse::<IpAddr>().ok();
        }
    }
    None
}

/// 清除通知仅在存在投屏会话时校验未过期租约 owner；无会话不校验。
fn clear_notifications_lease_gate(
    session_running: bool,
    control: &Mutex<ControlState>,
    client: Option<&str>,
    now: u64,
) -> Result<(), Value> {
    if !session_running {
        return Ok(());
    }
    control
        .lock()
        .expect("control mutex")
        .check_owner(client, now)
}

fn notif_error_reply(error: notif_client::NotifError) -> Value {
    use notif_client::NotifError;
    let (code, message) = match error {
        NotifError::Unsupported => (
            "notif_unsupported",
            "手机上的 YCode 互联版本过旧，请更新配套软件后再查询或清除通知。".to_owned(),
        ),
        NotifError::NoListener => (
            "notif_no_listener",
            "手机未开启通知使用权：请在「YCode 互联」中打开第 8 项「通知使用权」后重试。"
                .to_owned(),
        ),
        NotifError::Offline(message) => ("offline", message),
        NotifError::Denied(message) => ("notif_denied", message),
        NotifError::NotFound => (
            "not_found",
            "该通知已不存在（可能已被清除或自行消失）。".to_owned(),
        ),
        NotifError::Failed(message) => ("notif_failed", message),
    };
    json!({"ok": false, "error": code, "message": message})
}

/// 手机单调时钟 + 250ms 稳定余量对应的 90kHz 新鲜画面屏障。
fn phone_fresh_barrier_90k(phone_us: u64) -> u64 {
    let barrier = (u128::from(phone_us) + 250_000) * 9 / 100;
    u64::try_from(barrier).unwrap_or(u64::MAX)
}

/// 把 90kHz 屏障换算回手机原始画面通道的微秒时间戳。
fn barrier_90k_to_us(barrier_90k: u64) -> u64 {
    let us = u128::from(barrier_90k) * 100 / 9;
    u64::try_from(us).unwrap_or(u64::MAX)
}

/// 原始通道不可用（无配套软件）时按当前投屏流 GOP 解码一帧 PNG。
struct WfdCapture {
    png: Vec<u8>,
    width: u32,
    height: u32,
    pts_90k: Option<u64>,
    fresh: bool,
}

fn wfd_capture_png(
    shared: &StreamShared,
    control: &Mutex<ControlState>,
    barrier_90k: Option<u64>,
    timeout_ms: u64,
    pointer: bool,
) -> Result<WfdCapture, String> {
    let (frames, target_pts, fresh) = shared.wait_gop_capture(barrier_90k, timeout_ms)?;
    let (meta, _, _) = shared.stats();
    if meta.width == 0 || meta.height == 0 {
        return Err("mirror stream resolution is not negotiated yet".to_owned());
    }
    let is_h264 = meta.codec.eq_ignore_ascii_case("h264")
        || frames.last().is_some_and(|frame| frame.is_h264);
    let pointer_position = if pointer {
        control
            .lock()
            .expect("control mutex")
            .capture_pointer(monotonic_ms(), (meta.width, meta.height))
    } else {
        None
    };
    let (png, width, height) = crate::mirror_screenshot::platform::decode_gop_to_png_bytes(
        &frames,
        is_h264,
        meta.width,
        meta.height,
        pointer_position,
    )?;
    let pts_90k = target_pts.or_else(|| frames.last().and_then(|frame| frame.pts_90khz));
    Ok(WfdCapture {
        png,
        width,
        height,
        pts_90k,
        fresh,
    })
}

/// 原始显示分辨率优先；无配套软件时回退到系统投屏协商出的手机显示尺寸。
fn effective_display_size(
    raw: &RawCapture,
    shared: &StreamShared,
    config: &Mutex<StreamConfigRuntime>,
) -> (u32, u32) {
    let raw_size = raw.display_size();
    if raw_size.0 > 0 && raw_size.1 > 0 {
        return raw_size;
    }
    let wfd = config
        .lock()
        .expect("config mutex")
        .wfd_meta
        .as_ref()
        .map(|meta| (meta.width, meta.height))
        .filter(|&(width, height)| width > 0 && height > 0);
    if let Some(size) = wfd {
        return size;
    }
    let (meta, _, _) = shared.stats();
    if meta.width > 0 && meta.height > 0 {
        return (meta.width, meta.height);
    }
    (0, 0)
}

/// 直接从手机原始画面通道取一帧（可选叠指针），返回 PNG 内联 base64。
/// 不读取视频编码流、编码缓冲或关键帧状态；原始通道不可用（无配套软件）
/// 时回退到当前投屏流 GOP 解码。
fn capture_reply(
    raw: &RawCapture,
    shared: &StreamShared,
    control: &Mutex<ControlState>,
    barrier_90k: Option<u64>,
    timeout_ms: u64,
    pointer: bool,
) -> Value {
    let timeout_ms = timeout_ms.clamp(50, CAPTURE_MAX_TIMEOUT_MS);
    let barrier_us = barrier_90k.map_or(0, barrier_90k_to_us);
    match raw.capture(barrier_us, timeout_ms) {
        Ok(mut frame) => {
            let pointer_position = if pointer {
                control
                    .lock()
                    .expect("control mutex")
                    .capture_pointer(monotonic_ms(), (frame.width, frame.height))
            } else {
                None
            };
            let png = match crate::mirror_screenshot::encode_rgba_png_with_pointer(
                &mut frame.rgba,
                frame.width,
                frame.height,
                pointer_position,
            ) {
                Ok(png) => png,
                Err(error) => return json!({"ok": false, "error": error}),
            };
            json!({
                "ok": true,
                "png_b64": base64::engine::general_purpose::STANDARD.encode(png),
                "width": frame.width,
                "height": frame.height,
                "pts_90k": frame.ts_us.saturating_mul(9) / 100,
                "fresh": frame.fresh,
            })
        }
        Err(error) => {
            // 只有原始显示尺寸未知（未配对/无配套软件）才回退投屏流；
            // 已配对但单次原始捕获失败时保持原有明确错误，避免混入预览流。
            if raw.display_size() != (0, 0) {
                return json!({"ok": false, "error": error});
            }
            match wfd_capture_png(shared, control, barrier_90k, timeout_ms, pointer) {
                Ok(capture) => json!({
                    "ok": true,
                    "png_b64": base64::engine::general_purpose::STANDARD.encode(capture.png),
                    "width": capture.width,
                    "height": capture.height,
                    "pts_90k": capture.pts_90k,
                    "fresh": capture.fresh,
                }),
                Err(fallback) => json!({
                    "ok": false,
                    "error": format!("{error}（投屏流截图回退失败：{fallback}）"),
                }),
            }
        }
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
fn bind_control(
    path: &Path,
    fast: FastControl,
) -> Result<(Receiver<ControlRequest>, Arc<AtomicBool>), String> {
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
                        // 每条连接独立线程处理：耗时命令等待主循环答复时，
                        // 其他连接仍可快速读取 status/devices 或排队。
                        let sender = tx.clone();
                        let conn_fast = fast.clone();
                        let conn_token = token.clone();
                        let _ = std::thread::Builder::new()
                            .name("mcl-mirror-control-conn".to_owned())
                            .spawn(move || {
                                serve_control(
                                    stream,
                                    writer,
                                    &sender,
                                    &conn_fast,
                                    Some(conn_token.as_str()),
                                );
                            });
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
fn bind_control(
    path: &Path,
    fast: FastControl,
) -> Result<(Receiver<ControlRequest>, Arc<AtomicBool>), String> {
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
                        // 每条连接独立线程处理：耗时命令等待主循环答复时，
                        // 其他连接仍可快速读取 status/devices 或排队。
                        let sender = tx.clone();
                        let conn_fast = fast.clone();
                        let _ = std::thread::Builder::new()
                            .name("mcl-mirror-control-conn".to_owned())
                            .spawn(move || {
                                serve_control(stream, writer, &sender, &conn_fast, None);
                            });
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

/// Reads one token line (when configured) plus one command line. `status` 与
/// `devices` 直接读共享快照回复；其余命令送主循环串行裁定并等待答复。
/// Reader and writer are separate because `TcpStream::try_clone` is not
/// available on a generic parameter.
fn serve_control<R: Read, W: Write>(
    reader: R,
    mut writer: W,
    sender: &mpsc::Sender<ControlRequest>,
    fast: &FastControl,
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
    if let Ok(request) = &request {
        let now = monotonic_ms();
        if matches!(&request.command, MirrorCommand::Status) {
            let reply = fast.status_reply(request.client.as_deref(), now);
            let _ = writeln!(writer, "{reply}");
            return;
        }
        if matches!(&request.command, MirrorCommand::Devices) {
            let reply = fast.devices_reply(request.client.as_deref(), now);
            let _ = writeln!(writer, "{reply}");
            return;
        }
    }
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
            MirrorCommand::ApplyStreamConfig(StreamConfig {
                width: 720,
                height: 1600,
                bitrate_kbps: 2000,
                codec: "hevc".to_owned(),
                fps: 30,
            }),
            MirrorCommand::ResetStreamConfig,
            MirrorCommand::GetSettings,
            MirrorCommand::UpdateSettings(json!({"aiTakeover.dimScreen": false})),
            MirrorCommand::ListNotifications {
                package: None,
                app_name: None,
                content: None,
            },
            MirrorCommand::ListNotifications {
                package: Some("com.tencent.mm".to_owned()),
                app_name: Some("微信".to_owned()),
                content: Some("张三".to_owned()),
            },
            MirrorCommand::ClearNotifications {
                scope: notif_client::NotifClearScope::Key("0|com.tencent.mm|1|null|1000".to_owned()),
            },
            MirrorCommand::ClearNotifications {
                scope: notif_client::NotifClearScope::App("com.tencent.mm".to_owned()),
            },
            MirrorCommand::ClearNotifications {
                scope: notif_client::NotifClearScope::All,
            },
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
    fn device_registry_merges_live_and_remembered_with_optimistic_probe() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("known-devices.json");
        let live = DiscoveredDevice {
            did: "ab12cd34".to_owned(),
            name: "Xiaomi 15 Pro".to_owned(),
            ip: "192.168.1.8".to_owned(),
            port: 7788,
            account_hash: Some("A1B2".to_owned()),
        };
        let registry = DeviceRegistry::new(path.clone());
        registry.update_live(vec![live.clone()], 100);
        let merged = registry.merged();
        assert_eq!(merged.len(), 1);
        assert!(merged[0].online);
        assert!(merged[0].discovered);

        // 重启后的新实例没有实时发现，也能从持久化文件恢复设备，首次探测
        // 结果出来前保持 online=true，避免把尚未探测的设备误报离线。
        let restarted = DeviceRegistry::new(path);
        let merged = restarted.merged();
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].device.did, "ab12cd34");
        assert!(merged[0].online);
        assert!(!merged[0].discovered);
        assert_eq!(restarted.probe_targets().len(), 1);

        restarted.set_probe("ab12cd34", "192.168.1.8", false);
        let merged = restarted.merged();
        assert!(!merged[0].online);
        assert!(!merged[0].discovered);

        restarted.set_probe("ab12cd34", "192.168.1.8", true);
        let merged = restarted.merged();
        assert!(merged[0].online);
        assert!(!merged[0].discovered);

        restarted.update_live(vec![live], 200);
        let merged = restarted.merged();
        assert!(merged[0].online);
        assert!(merged[0].discovered);
        assert!(restarted.probe_targets().is_empty());
    }

    #[test]
    fn devices_json_reports_reachability_flags() {
        let device = DiscoveredDevice {
            did: "ab12cd34".to_owned(),
            name: "Xiaomi 15 Pro".to_owned(),
            ip: "192.168.1.8".to_owned(),
            port: 7788,
            account_hash: None,
        };
        let standby = device_json_with_status(&device, true, false, None);
        assert_eq!(standby["online"], json!(true));
        assert_eq!(standby["discovered"], json!(false));
        // 从未连接成功过的手机：字段在但为 null，客户端能区分「从未连接」
        // 与某个具体时间戳。
        assert_eq!(standby["last_connected_ms"], Value::Null);
        let offline = device_json_with_status(&device, false, false, None);
        assert_eq!(offline["online"], json!(false));
        assert_eq!(offline["discovered"], json!(false));
        let online = device_json(&device);
        assert_eq!(online["online"], json!(true));
        assert_eq!(online["discovered"], json!(true));
        let connected = device_json_with_status(&device, true, true, Some(1_700_000_000_000));
        assert_eq!(connected["last_connected_ms"], json!(1_700_000_000_000_u64));
    }

    #[test]
    fn device_registry_tracks_last_connected_ms_across_restart() {
        let dir = tempfile::tempdir().expect("tempdir");
        let path = dir.path().join("known-devices.json");
        let live = DiscoveredDevice {
            did: "ab12cd34".to_owned(),
            name: "Xiaomi 15 Pro".to_owned(),
            ip: "192.168.1.8".to_owned(),
            port: 7788,
            account_hash: Some("A1B2".to_owned()),
        };
        let registry = DeviceRegistry::new(path.clone());

        // 只发现、从未显式连接：没有最近连接时间。
        registry.update_live(vec![live.clone()], 100);
        let merged = registry.merged();
        assert_eq!(merged.len(), 1);
        assert_eq!(merged[0].last_connected_ms, None);

        // 显式连接成功后记忆带时间，实时发现的合并条目同样带出。
        registry.remember(&live, 500);
        let merged = registry.merged();
        assert_eq!(merged[0].last_connected_ms, Some(500));

        // 重启后从文件恢复：实时发现与仅记忆两种条目都保留该时间。
        let restarted = DeviceRegistry::new(path);
        restarted.update_live(vec![live], 600);
        let merged = restarted.merged();
        assert_eq!(merged.len(), 1);
        assert!(merged[0].discovered);
        assert_eq!(merged[0].last_connected_ms, Some(500));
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
    fn wfd_capture_waits_for_pts_barrier_and_reports_timeout() {
        let shared = StreamShared::new();
        assert!(shared.wait_gop_capture(None, 5).is_err());

        shared.set_streaming(1080, 2400, "h264");
        shared.push_video(&au_with_pts(true, 4, Some(100 * 90)));
        shared.push_video(&au_with_pts(false, 4, Some(200 * 90)));
        shared.push_video(&au_with_pts(false, 4, Some(300 * 90)));

        let (frames, target_pts, fresh) = shared.wait_gop_capture(Some(250 * 90), 100).unwrap();
        assert!(fresh);
        assert_eq!(target_pts, Some(300 * 90));
        assert_eq!(frames.len(), 3);

        let (frames, target_pts, fresh) = shared.wait_gop_capture(None, 100).unwrap();
        assert!(fresh);
        assert_eq!(target_pts, Some(300 * 90));
        assert_eq!(frames.len(), 3);

        let (frames, target_pts, fresh) = shared.wait_gop_capture(Some(999 * 90), 20).unwrap();
        assert!(!fresh);
        assert_eq!(target_pts, Some(300 * 90));
        assert_eq!(frames.len(), 3);
    }

    #[test]
    fn effective_display_size_falls_back_to_wfd_and_shared_meta() {
        let raw = RawCapture::new();
        let shared = StreamShared::new();
        let mut cfg = StreamConfigRuntime::default();
        let config = Mutex::new(cfg);
        assert_eq!(effective_display_size(&raw, &shared, &config), (0, 0));

        shared.set_streaming(720, 1600, "h264");
        assert_eq!(effective_display_size(&raw, &shared, &config), (720, 1600));

        cfg = StreamConfigRuntime::default();
        cfg.wfd_meta = Some(StreamMeta {
            width: 1080,
            height: 2400,
            codec: "h264".to_owned(),
        });
        *config.lock().unwrap() = cfg;
        assert_eq!(effective_display_size(&raw, &shared, &config), (1080, 2400));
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
        assert!(
            MirrorCommand::decode(r#"{"command":"update-settings"}"#)
                .unwrap_err()
                .contains("patch")
        );
        assert!(
            MirrorCommand::decode(r#"{"command":"update-settings","patch":[]}"#)
                .unwrap_err()
                .contains("JSON object")
        );
        assert_eq!(
            MirrorCommand::decode(r#"{"command":"get-settings"}"#).unwrap(),
            MirrorCommand::GetSettings
        );
    }

    #[test]
    fn settings_reply_maps_phone_outcomes_to_the_control_error_shape() {
        let settings = json!({"aiTakeover.dimScreen": true});
        assert_eq!(
            settings_reply(Ok(settings.clone())),
            json!({"ok": true, "settings": settings})
        );
        assert_eq!(
            settings_reply(Err(companion::SettingsError::Invalid("未知设置项".to_owned()))),
            json!({
                "ok": false,
                "error": "settings_invalid",
                "message": "未知设置项",
            })
        );
        assert_eq!(
            settings_reply(Err(companion::SettingsError::Unsupported)),
            json!({
                "ok": false,
                "error": "settings_unsupported",
                "message": "手机上的 YCode 互联版本过旧，请更新配套软件后再读写设置。",
            })
        );
        assert_eq!(
            settings_reply(Err(companion::SettingsError::Failed("无法连接手机".to_owned()))),
            json!({
                "ok": false,
                "error": "settings_failed",
                "message": "无法连接手机",
            })
        );
    }

    #[test]
    fn settings_peer_and_owner_requires_a_running_session() {
        let session: Arc<Mutex<Option<MirrorController>>> = Arc::new(Mutex::new(None));
        let control = Arc::new(Mutex::new(ControlState::default()));
        let reply = settings_peer_and_owner(&session, &control, Some("sandbox-1"), 1_000)
            .expect_err("no session");
        assert_eq!(reply, json!({"ok": false, "error": "mirror session is not running"}));
    }

    #[test]
    fn notification_commands_reject_invalid_input_at_decode_time() {
        let reject = |line: &str, needle: &str| {
            let error = MirrorCommand::decode(line).expect_err(line);
            assert!(error.contains(needle), "unexpected error for {line}: {error}");
        };
        reject(
            r#"{"command":"list-notifications","package":5}"#,
            "package",
        );
        reject(
            r#"{"command":"list-notifications","app_name":[]}"#,
            "app_name",
        );
        reject(
            r#"{"command":"list-notifications","content":{}}"#,
            "content",
        );
        reject(r#"{"command":"clear-notifications"}"#, "scope");
        reject(
            r#"{"command":"clear-notifications","scope":"recent"}"#,
            "unknown clear scope",
        );
        reject(r#"{"command":"clear-notifications","scope":"key"}"#, "key");
        reject(
            r#"{"command":"clear-notifications","scope":"key","key":""}"#,
            "key",
        );
        reject(
            r#"{"command":"clear-notifications","scope":"key","key":5}"#,
            "key",
        );
        reject(
            r#"{"command":"clear-notifications","scope":"key","key":"k","package":"com.foo"}"#,
            "package",
        );
        let long_key = "x".repeat(513);
        reject(
            &json!({"command": "clear-notifications", "scope": "key", "key": long_key}).to_string(),
            "key",
        );
        reject(
            r#"{"command":"clear-notifications","scope":"app"}"#,
            "package",
        );
        reject(
            r#"{"command":"clear-notifications","scope":"app","package":"1bad"}"#,
            "package",
        );
        reject(
            r#"{"command":"clear-notifications","scope":"app","package":"com.foo","key":"k"}"#,
            "key",
        );
        reject(
            r#"{"command":"clear-notifications","scope":"all","key":"k"}"#,
            "key",
        );
        reject(
            r#"{"command":"clear-notifications","scope":"all","package":"com.foo"}"#,
            "package",
        );
        assert_eq!(
            MirrorCommand::decode(
                r#"{"command":"list-notifications","package":null,"content":"hi"}"#
            )
            .unwrap(),
            MirrorCommand::ListNotifications {
                package: None,
                app_name: None,
                content: Some("hi".to_owned()),
            }
        );
        assert_eq!(
            MirrorCommand::decode(r#"{"command":"clear-notifications","scope":"all"}"#).unwrap(),
            MirrorCommand::ClearNotifications {
                scope: notif_client::NotifClearScope::All,
            }
        );
    }

    #[test]
    fn filter_notifications_applies_and_rules_without_trimming() {
        let items = vec![
            json!({"package": "com.tencent.mm", "app_name": "微信", "title": "张三", "text": "晚上吃饭吗"}),
            json!({"package": "com.tencent.mm", "app_name": "微信", "title": "群聊", "text": "Hello World"}),
            json!({"package": "com.android.mms", "app_name": "信息", "title": "银行", "text": "验证码 1234"}),
        ];
        assert_eq!(filter_notifications(&items, None, None, None).len(), 3);
        let by_package = filter_notifications(&items, Some("com.tencent.mm"), None, None);
        assert_eq!(by_package.len(), 2);
        let by_app = filter_notifications(&items, None, Some("微信"), None);
        assert_eq!(by_app.len(), 2);
        let content_title = filter_notifications(&items, None, None, Some("银行"));
        assert_eq!(content_title.len(), 1);
        assert_eq!(content_title[0]["package"], json!("com.android.mms"));
        let content_text = filter_notifications(&items, None, None, Some("world"));
        assert_eq!(content_text.len(), 1);
        assert_eq!(content_text[0]["title"], json!("群聊"));
        let combined = filter_notifications(
            &items,
            Some("com.tencent.mm"),
            Some("微信"),
            Some("hello"),
        );
        assert_eq!(combined.len(), 1);
        assert_eq!(combined[0]["text"], json!("Hello World"));
        // 空串不做裁剪：包名空串匹配不到，内容空串命中全部。
        assert!(filter_notifications(&items, Some(""), Some(""), None).is_empty());
        assert_eq!(filter_notifications(&items, None, None, Some("")).len(), 3);
    }

    #[test]
    fn notif_error_reply_maps_every_variant_to_the_control_error_shape() {
        let expected = [
            (
                notif_client::NotifError::Unsupported,
                "notif_unsupported",
                "手机上的 YCode 互联版本过旧，请更新配套软件后再查询或清除通知。",
            ),
            (
                notif_client::NotifError::NoListener,
                "notif_no_listener",
                "手机未开启通知使用权：请在「YCode 互联」中打开第 8 项「通知使用权」后重试。",
            ),
            (
                notif_client::NotifError::Offline("无法连接".to_owned()),
                "offline",
                "无法连接",
            ),
            (
                notif_client::NotifError::Denied("密钥不匹配".to_owned()),
                "notif_denied",
                "密钥不匹配",
            ),
            (
                notif_client::NotifError::NotFound,
                "not_found",
                "该通知已不存在（可能已被清除或自行消失）。",
            ),
            (
                notif_client::NotifError::Failed("手机处理失败".to_owned()),
                "notif_failed",
                "手机处理失败",
            ),
        ];
        for (error, code, message) in expected {
            assert_eq!(
                notif_error_reply(error),
                json!({"ok": false, "error": code, "message": message})
            );
        }
    }

    #[test]
    fn clear_notifications_lease_gate_only_checks_when_session_runs() {
        let control = Arc::new(Mutex::new(ControlState::default()));
        // 无投屏会话：即使他人持有租约也不拦截。
        control
            .lock()
            .expect("control")
            .acquire(Some("desktop-host"), 1_000)
            .unwrap();
        assert_eq!(
            clear_notifications_lease_gate(false, &control, Some("sandbox-1"), 1_100),
            Ok(())
        );
        // 有投屏会话：他人租约 busy；无租约 busy(owner=null)；owner 通过。
        let busy = clear_notifications_lease_gate(true, &control, Some("sandbox-1"), 1_200)
            .expect_err("other owner");
        assert_eq!(busy["error"], json!("busy"));
        assert_eq!(busy["owner"]["client"], json!("desktop-host"));
        assert_eq!(
            clear_notifications_lease_gate(true, &control, Some("desktop-host"), 1_300),
            Ok(())
        );
        // 超过 TTL 后无活跃租约。
        let expired = 1_300 + LEASE_TTL_MS + 1;
        let no_owner = clear_notifications_lease_gate(true, &control, Some("desktop-host"), expired)
            .expect_err("expired");
        assert_eq!(no_owner["error"], json!("busy"));
        assert_eq!(no_owner["owner"], Value::Null);
        // 无活跃租约时任意 client 都被拒。
        let fresh = 1_000_000;
        assert!(clear_notifications_lease_gate(true, &control, None, fresh).is_err());
        assert!(clear_notifications_lease_gate(true, &control, Some("default"), fresh).is_err());
    }

    #[test]
    fn resolve_notification_phone_prefers_session_then_live_then_remembered_probe() {
        let dir = tempfile::tempdir().expect("tempdir");
        let registry = DeviceRegistry::new(dir.path().join("known-devices.json"));
        let ip = |address: &str| address.parse::<IpAddr>().unwrap();

        // 有会话手机地址时直接用，不探测也不看发现快照。
        registry.update_live(
            vec![DiscoveredDevice {
                did: "ab12cd34".to_owned(),
                name: "Xiaomi 15".to_owned(),
                ip: "192.168.1.8".to_owned(),
                port: 7788,
                account_hash: None,
            }],
            100,
        );
        let probes = std::cell::RefCell::new(Vec::new());
        let found = resolve_notification_phone_with(Some(ip("10.0.0.5")), &registry, |addr| {
            probes.borrow_mut().push(addr.to_owned());
            false
        });
        assert_eq!(found, Some(ip("10.0.0.5")));
        assert!(probes.borrow().is_empty());

        // 无会话地址时取实时发现快照的第一台可用地址。
        let found = resolve_notification_phone_with(None, &registry, |addr| {
            probes.borrow_mut().push(addr.to_owned());
            false
        });
        assert_eq!(found, Some(ip("192.168.1.8")));
        assert!(probes.borrow().is_empty());

        // 无发现快照时按记住设备最近使用顺序探测，最多 4 台且不唤醒。
        let empty_dir = tempfile::tempdir().expect("tempdir");
        let remembered = DeviceRegistry::new(empty_dir.path().join("known-devices.json"));
        for index in 1..=5_u64 {
            remembered.remember(
                &DiscoveredDevice {
                    did: format!("did{index}"),
                    name: format!("Phone {index}"),
                    ip: format!("10.0.0.{index}"),
                    port: 7788,
                    account_hash: None,
                },
                1_000 * index,
            );
        }
        let probed = std::cell::RefCell::new(Vec::new());
        let found = resolve_notification_phone_with(None, &remembered, |addr| {
            probed.borrow_mut().push(addr.to_owned());
            addr == "10.0.0.2"
        });
        assert_eq!(found, Some(ip("10.0.0.2")));
        assert_eq!(
            probed.borrow().as_slice(),
            &["10.0.0.5", "10.0.0.4", "10.0.0.3", "10.0.0.2"]
        );

        let probed = std::cell::RefCell::new(Vec::new());
        let found = resolve_notification_phone_with(None, &remembered, |addr| {
            probed.borrow_mut().push(addr.to_owned());
            addr == "10.0.0.1"
        });
        assert_eq!(found, None);
        assert_eq!(probed.borrow().len(), NOTIF_REMEMBERED_PROBE_LIMIT);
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

    #[test]
    fn stream_config_validation_reports_specific_reasons_and_auto_bitrate() {
        assert!(StreamConfig::default().validate().is_ok());
        assert_eq!(StreamConfig::default().width, 360);
        assert_eq!(StreamConfig::default().height, 800);
        let bad_width = StreamConfig { width: 239, ..StreamConfig::default() };
        assert_eq!(bad_width.validate().unwrap_err(), "宽度需在 240 到 2400 之间");
        let odd = StreamConfig { width: 841, ..StreamConfig::default() };
        assert_eq!(odd.validate().unwrap_err(), "宽度和高度必须为偶数");
        let too_many = StreamConfig { width: 2400, height: 2000, ..StreamConfig::default() };
        assert_eq!(too_many.validate().unwrap_err(), "分辨率像素总数不能超过 400 万");
        let bad_rate = StreamConfig { bitrate_kbps: 100, ..StreamConfig::default() };
        assert_eq!(bad_rate.validate().unwrap_err(), "码率需在 200 到 20000 kbps 之间（自动请留空）");
        let bad_codec = StreamConfig { codec: "vp9".to_owned(), ..StreamConfig::default() };
        assert_eq!(bad_codec.validate().unwrap_err(), "编码格式只支持自动、H.264 或 HEVC");
        let zero_fps = StreamConfig { fps: 0, ..StreamConfig::default() };
        assert_eq!(zero_fps.validate().unwrap_err(), "帧率需在 1 到 60 之间");
        let bad_fps = StreamConfig { fps: 61, ..StreamConfig::default() };
        assert_eq!(bad_fps.validate().unwrap_err(), "帧率需在 1 到 60 之间");
        assert!(StreamConfig { fps: 1, ..StreamConfig::default() }.validate().is_ok());
        assert!(StreamConfig { fps: 60, ..StreamConfig::default() }.validate().is_ok());

        assert_eq!(StreamConfig::default().resolved_bitrate_kbps(), 1000);
        assert_eq!(StreamConfig { width: 240, height: 240, fps: 10, ..StreamConfig::default() }.resolved_bitrate_kbps(), 1000);
        assert_eq!(StreamConfig { width: 2000, height: 2000, fps: 60, ..StreamConfig::default() }.resolved_bitrate_kbps(), 12000);
        assert_eq!(StreamConfig { bitrate_kbps: 2000, ..StreamConfig::default() }.resolved_bitrate_kbps(), 2000);
        assert_eq!(StreamConfig { codec: "auto".to_owned(), ..StreamConfig::default() }.resolved_codec(), "h264");
        assert_eq!(StreamConfig { codec: "hevc".to_owned(), ..StreamConfig::default() }.resolved_codec(), "hevc");
    }

    #[test]
    fn stream_config_status_exposes_target_actual_and_effective_flags() {
        let shared = StreamShared::new();
        let mut cfg = StreamConfigRuntime::default();
        let status: Value = serde_json::from_str(&stream_config_status_json(&cfg, &shared).to_string()).unwrap();
        assert_eq!(status["target"]["width"], 360);
        assert_eq!(status["target"]["height"], 800);
        assert_eq!(status["target"]["codec"], "auto");
        assert_eq!(status["target"]["fps"], 60);
        assert!(status["actual"].is_null());
        assert_eq!(status["effective"], false);
        assert_eq!(status["source"], "companion");

        let wfd = StreamMeta { width: 1080, height: 2400, codec: "h264".to_owned() };
        cfg.wfd_meta = Some(wfd.clone());
        cfg.actual = Some(StreamActual::from_wfd(&wfd));
        cfg.effective = false;
        cfg.error = Some("当前参数未生效，画面来自系统投屏".to_owned());
        let status: Value = serde_json::from_str(&stream_config_status_json(&cfg, &shared).to_string()).unwrap();
        assert_eq!(status["actual"]["width"], 1080);
        assert_eq!(status["actual"]["height"], 2400);
        assert_eq!(status["actual"]["codec"], "h264");
        assert_eq!(status["actual"]["fps"], Value::Null);
        assert_eq!(status["effective"], false);
        assert!(status["measured"].is_null());
        assert_eq!(status["error"], "当前参数未生效，画面来自系统投屏");
    }

    #[test]
    fn invalidate_pointer_keeps_control_lease() {
        let mut control = ControlState { lease: None };
        control.acquire(Some("sandbox"), 1_000).unwrap();
        control.set_pointer(Some("sandbox"), 1_000, 10, 20, (1080, 2400)).unwrap();
        assert_eq!(control.capture_pointer(1_000, (1080, 2400)), Some((10, 20)));
        control.invalidate_pointer();
        assert_eq!(control.capture_pointer(1_000, (1080, 2400)), None);
        let lease = control.active_lease(1_000).expect("lease kept");
        assert_eq!(lease.client, "sandbox");
        assert_eq!(lease.pointer, None);
        assert_eq!(lease.pointer_resolution, None);
    }

    #[test]
    fn acquire_preserving_pointer_reuses_lease_without_clearing_pointer() {
        let mut control = ControlState::default();
        control.acquire(Some("ai"), 1_000).unwrap();
        control
            .set_pointer(Some("ai"), 1_000, 10, 20, (1080, 2400))
            .unwrap();
        control
            .acquire_preserving_pointer(Some("ai"), 1_500)
            .unwrap();
        assert_eq!(control.capture_pointer(1_500, (1080, 2400)), Some((10, 20)));
        assert!(
            control
                .acquire_preserving_pointer(Some("host"), 1_600)
                .is_err()
        );
    }

    #[test]
    fn restore_wfd_stream_switches_shared_meta_and_reports_resolution_change() {
        let shared = StreamShared::new();
        let mut cfg = StreamConfigRuntime::default();
        let wfd = StreamMeta { width: 1080, height: 2400, codec: "h264".to_owned() };
        cfg.wfd_meta = Some(wfd.clone());
        shared.set_streaming(720, 1600, "hevc");
        let changed = restore_wfd_stream(&mut cfg, &shared, None, (720, 1600));
        assert!(changed);
        let (meta, _, _) = shared.stats();
        assert_eq!((meta.width, meta.height, meta.codec.as_str()), (1080, 2400, "h264"));
        assert_eq!(cfg.actual, Some(StreamActual::from_wfd(&wfd)));
        assert!(!cfg.effective);
        assert_eq!(cfg.source, StreamSource::Wfd);

        let mut custom = StreamConfigRuntime::default();
        custom.target = StreamConfig { width: 720, height: 1600, bitrate_kbps: 2000, codec: "hevc".to_owned(), fps: 30 };
        custom.wfd_meta = Some(wfd.clone());
        let changed = restore_wfd_stream(&mut custom, &shared, Some("失败".to_owned()), (1080, 2400));
        assert!(!changed);
        assert!(!custom.effective);
        assert_eq!(custom.error.as_deref(), Some("失败"));
    }

    #[test]
    fn apply_stream_config_rejects_invalid_target_before_touching_session() {
        let session = Mutex::new(None);
        let shared = StreamShared::new();
        let config = Mutex::new(StreamConfigRuntime::default());
        let suppress_wfd = AtomicBool::new(false);
        let err = apply_stream_config(
            StreamConfig { fps: 120, ..StreamConfig::default() },
            &session,
            &shared,
            &config,
            &suppress_wfd,
        )
        .unwrap_err();
        assert_eq!(err, "帧率需在 1 到 60 之间");
        let cfg = config.lock().unwrap();
        assert_eq!(cfg.target, StreamConfig::default());
        assert!(!cfg.applying);
        assert!(!suppress_wfd.load(Ordering::SeqCst));
    }

    #[test]
    fn raw_fresh_barrier_uses_phone_clock_and_round_trips_to_microseconds() {
        let barrier = phone_fresh_barrier_90k(1_000_000);
        assert_eq!(barrier, 112_500);
        assert_eq!(barrier_90k_to_us(barrier), 1_250_000);
        assert!(phone_fresh_barrier_90k(u64::MAX) > 0);
        assert_eq!(barrier_90k_to_us(u64::MAX), u64::MAX);
    }

    #[test]
    fn default_preview_is_companion_360x800_and_one_fps_is_valid() {
        let cfg = StreamConfigRuntime::default();
        assert_eq!(cfg.target, StreamConfig::default());
        assert_eq!(cfg.source, StreamSource::Companion);
        assert_eq!(cfg.wfd_meta, None);
        assert_eq!(cfg.actual, None);
        let fps_one = StreamConfig { fps: 1, ..StreamConfig::default() };
        assert!(fps_one.validate().is_ok());
        assert_eq!(fps_one.capture_request().fps, 1);
        assert_eq!(fps_one.width, 360);
        assert_eq!(fps_one.height, 800);
    }

    #[test]
    fn reset_for_session_end_clears_stream_config_without_touching_display_handle() {
        let config = Mutex::new(StreamConfigRuntime::default());
        let suppress = AtomicBool::new(true);
        reset_stream_config_for_session_end(&config, &suppress);
        let cfg = config.lock().unwrap();
        assert_eq!(cfg.target, StreamConfig::default());
        assert_eq!(cfg.source, StreamSource::Companion);
        assert!(!cfg.effective);
        assert!(cfg.pending_default.is_none());
        assert!(!suppress.load(Ordering::SeqCst));
    }
}
