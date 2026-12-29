//! 手机配套软件的原始画面通道客户端（TCP 45881）。
//!
//! 原始画面与视频编码流完全独立：手机共享采集核心直接读取当前屏幕纹理，
//! 按手机原生显示分辨率取 RGBA，传输时只做无损压缩，daemon 解压后逐字节
//! 还原原始像素。daemon 用独立连接处理 SIZE、TIME 与 CAPTURE，供 AI 截图、
//! 操作后的新鲜画面等待与指针叠层使用，不依赖视频编码连接、串流参数、
//! GOP 缓冲或关键帧。

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::sync::atomic::AtomicU64;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use flate2::read::ZlibDecoder;

use crate::companion;
use crate::native_mirror::store_stream_size;

/// 原始画面服务端口。
pub const RAW_PORT: u16 = 45881;
const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const COMMAND_TIMEOUT: Duration = Duration::from_secs(5);
/// 帧头等待在手机等待屏障的 `timeout_ms` 之外额外留出取帧与压缩时间。
const CAPTURE_HEADER_GRACE_MS: u64 = 5_000;
/// 读取压缩帧体的单次空闲超时；每收到数据即重新计时，不限制大帧总传输时长。
const BODY_IDLE_TIMEOUT: Duration = Duration::from_secs(10);
const MAX_LINE_BYTES: usize = 512;
const MAX_FRAME_BYTES: usize = 64 * 1024 * 1024;
const MAX_WIRE_BYTES: usize = MAX_FRAME_BYTES + 64 * 1024;

/// 一帧未压缩手机原始画面。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RawFrame {
    /// 原生显示宽度（像素）。
    pub width: u32,
    /// 原生显示高度（像素）。
    pub height: u32,
    /// 自上而下紧排 RGBA。
    pub rgba: Vec<u8>,
    /// 手机单调时钟微秒时间戳。
    pub ts_us: u64,
    /// 是否达到请求的屏障；无屏障取帧为 true 表示采集管线经自检确认处于实时状态
    /// （静屏没有新帧也算实时），false 表示带屏障等待超时、未达到请求的屏障。
    pub fresh: bool,
}

struct RawMeta {
    peer: Option<IpAddr>,
    generation: u64,
    size: (u32, u32),
    probing: bool,
}

struct RawIo {
    generation: u64,
    conn: Option<RawConn>,
}

struct RawConn {
    writer: TcpStream,
    reader: BufReader<TcpStream>,
}

#[derive(Debug)]
struct RawError {
    message: String,
}

impl RawError {
    fn new(message: impl Into<String>) -> Self {
        Self {
            message: message.into(),
        }
    }
}

/// 独立原始画面客户端；同一时间只保留一条到当前手机的可复用连接。
pub struct RawCapture {
    meta: Mutex<RawMeta>,
    io: Mutex<RawIo>,
    /// 网络操作串行化：同一连接不能并发写命令/读回复。
    op: Mutex<()>,
    stream_size: Mutex<Option<Arc<AtomicU64>>>,
    on_size_change: Mutex<Option<Box<dyn Fn() + Send + Sync>>>,
}

impl Default for RawCapture {
    fn default() -> Self {
        Self::new()
    }
}

impl RawCapture {
    /// 创建尚未绑定手机的原始画面客户端。
    #[must_use]
    pub fn new() -> Self {
        Self {
            meta: Mutex::new(RawMeta {
                peer: None,
                generation: 0,
                size: (0, 0),
                probing: false,
            }),
            io: Mutex::new(RawIo {
                generation: 0,
                conn: None,
            }),
            op: Mutex::new(()),
            stream_size: Mutex::new(None),
            on_size_change: Mutex::new(None),
        }
    }

    /// 绑定供输入缩放使用的显示分辨率句柄，以及原始显示尺寸变化回调。
    pub fn attach_display(
        &self,
        stream_size: Arc<AtomicU64>,
        on_change: impl Fn() + Send + Sync + 'static,
    ) {
        *self.stream_size.lock().expect("raw stream size mutex") = Some(stream_size);
        *self.on_size_change.lock().expect("raw observer mutex") = Some(Box::new(on_change));
    }

    /// 切换/确认当前手机；同设备重复调用保持既有连接与尺寸探测结果。
    pub fn set_peer(self: &Arc<Self>, ip: IpAddr) {
        {
            let mut meta = self.meta.lock().expect("raw meta mutex");
            if meta.peer == Some(ip) {
                drop(meta);
                self.request_probe();
                return;
            }
            meta.peer = Some(ip);
            meta.generation = meta.generation.wrapping_add(1).max(1);
            meta.size = (0, 0);
            meta.probing = false;
        }
        let stale = {
            let mut io = self.io.lock().expect("raw io mutex");
            io.generation = 0;
            io.conn.take()
        };
        drop(stale);
        self.store_size(0, 0);
        self.request_probe();
    }

    /// 会话结束后清掉手机绑定、连接与显示尺寸缓存。
    pub fn clear_peer(&self) {
        {
            let mut meta = self.meta.lock().expect("raw meta mutex");
            meta.peer = None;
            meta.generation = meta.generation.wrapping_add(1).max(1);
            meta.size = (0, 0);
            meta.probing = false;
        }
        let stale = {
            let mut io = self.io.lock().expect("raw io mutex");
            io.generation = 0;
            io.conn.take()
        };
        drop(stale);
        self.store_size(0, 0);
    }

    /// 当前缓存的原始显示分辨率；未知时为 `(0, 0)`。
    #[must_use]
    pub fn display_size(&self) -> (u32, u32) {
        self.meta.lock().expect("raw meta mutex").size
    }

    /// 显示尺寸未知时在后台向手机探测一次 `SIZE`，不阻塞调用方。
    pub fn request_probe(self: &Arc<Self>) {
        let Some(generation) = ({
            let mut meta = self.meta.lock().expect("raw meta mutex");
            match meta.peer {
                Some(_) if meta.size == (0, 0) && !meta.probing => {
                    meta.probing = true;
                    Some(meta.generation)
                }
                _ => None,
            }
        }) else {
            return;
        };
        let weak = Arc::downgrade(self);
        let spawned = std::thread::Builder::new()
            .name("mcl-raw-size-probe".to_owned())
            .spawn(move || {
                let Some(raw) = weak.upgrade() else {
                    return;
                };
                let result = raw.with_peer(|conn| conn.size());
                {
                    let mut meta = raw.meta.lock().expect("raw meta mutex");
                    if meta.generation == generation {
                        meta.probing = false;
                    }
                }
                if let Ok((width, height)) = result {
                    raw.update_size(generation, width, height);
                }
            });
        if spawned.is_err() {
            let mut meta = self.meta.lock().expect("raw meta mutex");
            if meta.generation == generation {
                meta.probing = false;
            }
        }
    }

    /// 读取手机单调时钟微秒；原始服务不可达时返回错误。
    pub fn phone_now_us(&self) -> Result<u64, String> {
        self.with_peer(|conn| conn.time_us())
    }

    /// 从手机共享采集核心取一帧原始 RGBA 画面。
    pub fn capture(
        &self,
        barrier_us: u64,
        timeout_ms: u64,
    ) -> Result<RawFrame, String> {
        if self.meta.lock().expect("raw meta mutex").peer.is_none() {
            return Err("当前未连接手机，无法获取原始画面".to_owned());
        }
        let timeout_ms = timeout_ms.clamp(50, 15_000);
        let generation = self.meta.lock().expect("raw meta mutex").generation;
        let frame = self.with_peer(|conn| conn.capture(barrier_us, timeout_ms))?;
        self.update_size(generation, frame.width, frame.height);
        Ok(frame)
    }

    fn update_size(&self, generation: u64, width: u32, height: u32) {
        if width == 0 || height == 0 {
            return;
        }
        let previous = {
            let mut meta = self.meta.lock().expect("raw meta mutex");
            if meta.generation != generation {
                return;
            }
            let previous = meta.size;
            meta.size = (width, height);
            previous
        };
        if previous == (width, height) {
            return;
        }
        self.store_size(width, height);
        if previous != (0, 0)
            && let Some(callback) = self
                .on_size_change
                .lock()
                .expect("raw observer mutex")
                .as_ref()
        {
            callback();
        }
    }

    fn store_size(&self, width: u32, height: u32) {
        if let Some(handle) = self
            .stream_size
            .lock()
            .expect("raw stream size mutex")
            .as_ref()
        {
            store_stream_size(handle, width, height);
        }
    }

    fn with_peer<T>(
        &self,
        operation: impl FnOnce(&mut RawConn) -> Result<T, RawError>,
    ) -> Result<T, String> {
        let _op = self.op.lock().expect("raw op mutex");
        let (ip, generation) = {
            let meta = self.meta.lock().expect("raw meta mutex");
            let ip = meta
                .peer
                .ok_or_else(|| "当前未连接手机，无法获取原始画面".to_owned())?;
            (ip, meta.generation)
        };
        let mut conn = {
            let mut io = self.io.lock().expect("raw io mutex");
            if io.generation == generation {
                io.conn.take()
            } else {
                io.conn = None;
                io.generation = generation;
                None
            }
        };
        if conn.is_none() {
            conn = Some(RawConn::connect(ip).map_err(|error| error.message)?);
        }
        let mut conn = conn.expect("raw connection present");
        let result = operation(&mut conn);
        if result.is_ok() {
            let still_current = {
                let meta = self.meta.lock().expect("raw meta mutex");
                meta.generation == generation && meta.peer == Some(ip)
            };
            if still_current {
                let mut io = self.io.lock().expect("raw io mutex");
                if io.generation == generation {
                    io.conn = Some(conn);
                }
            }
        }
        result.map_err(|error| error.message)
    }
}

impl RawConn {
    fn connect(ip: IpAddr) -> Result<Self, RawError> {
        let address = SocketAddr::new(ip, RAW_PORT);
        let key = companion::pairing_key().map_err(RawError::new)?;
        if key.is_empty() {
            return Err(RawError::new("缺少手机配套软件配对密钥"));
        }
        let stream = TcpStream::connect_timeout(&address, CONNECT_TIMEOUT).map_err(|error| {
            RawError::new(format!(
                "无法连接手机配套软件原始画面服务（{address}）：请确认手机已运行配套软件、在同一网络并已配对：{error}"
            ))
        })?;
        stream
            .set_nodelay(true)
            .map_err(|error| RawError::new(format!("设置原始画面连接参数失败：{error}")))?;
        stream
            .set_read_timeout(Some(HANDSHAKE_TIMEOUT))
            .map_err(|error| RawError::new(format!("设置原始画面读取超时失败：{error}")))?;
        stream
            .set_write_timeout(Some(HANDSHAKE_TIMEOUT))
            .map_err(|error| RawError::new(format!("设置原始画面写入超时失败：{error}")))?;
        let mut writer = stream
            .try_clone()
            .map_err(|error| RawError::new(format!("复制原始画面连接失败：{error}")))?;
        let mut reader = BufReader::new(
            stream
                .try_clone()
                .map_err(|error| RawError::new(format!("复制原始画面读取连接失败：{error}")))?,
        );
        let client_nonce = companion::client_nonce();
        writer
            .write_all(format!("YCODE1 {client_nonce}\n").as_bytes())
            .and_then(|()| writer.flush())
            .map_err(|error| RawError::new(format!("发送原始画面握手失败：{error}")))?;
        let challenge = read_line(&mut reader)?;
        let server_nonce = challenge
            .strip_prefix("CHALLENGE ")
            .filter(|nonce| companion::is_hex(nonce, 32))
            .ok_or_else(|| RawError::new(format!("手机原始画面服务握手异常：{challenge}")))?
            .to_ascii_lowercase();
        let signed = format!("YCODE1\n{client_nonce}\n{server_nonce}\nraw");
        let mac = companion::hmac_hex(&key, &signed);
        writer
            .write_all(format!("RAW {mac}\n").as_bytes())
            .and_then(|()| writer.flush())
            .map_err(|error| RawError::new(format!("发送原始画面认证请求失败：{error}")))?;
        let reply = read_line(&mut reader)?;
        if let Some(code) = reply.strip_prefix("ERR ") {
            return Err(RawError::new(phone_error_text(code)));
        }
        if reply != "OK" {
            return Err(RawError::new(format!("手机原始画面服务认证异常：{reply}")));
        }
        stream
            .set_read_timeout(Some(COMMAND_TIMEOUT))
            .map_err(|error| RawError::new(format!("设置原始画面命令读取超时失败：{error}")))?;
        Ok(Self { writer, reader })
    }

    fn write_command(&mut self, line: &str) -> Result<(), RawError> {
        self.writer
            .write_all(line.as_bytes())
            .and_then(|()| self.writer.flush())
            .map_err(|error| RawError::new(format!("发送手机原始画面命令失败：{error}")))
    }

    fn size(&mut self) -> Result<(u32, u32), RawError> {
        self.set_read_timeout(COMMAND_TIMEOUT)?;
        self.write_command("SIZE\n")?;
        let reply = read_line(&mut self.reader)?;
        if let Some(code) = reply.strip_prefix("ERR ") {
            return Err(RawError::new(phone_error_text(code)));
        }
        let mut parts = reply.split_whitespace();
        let parsed = match (parts.next(), parts.next(), parts.next()) {
            (Some("SIZE"), Some(width), Some(height)) => {
                width.parse::<u32>().ok().zip(height.parse::<u32>().ok())
            }
            _ => None,
        };
        match parsed {
            Some((width, height)) if width > 0 && height > 0 => Ok((width, height)),
            _ => Err(RawError::new(format!("手机原始画面服务返回异常尺寸：{reply}"))),
        }
    }

    fn time_us(&mut self) -> Result<u64, RawError> {
        self.set_read_timeout(COMMAND_TIMEOUT)?;
        self.write_command("TIME\n")?;
        let reply = read_line(&mut self.reader)?;
        if let Some(code) = reply.strip_prefix("ERR ") {
            return Err(RawError::new(phone_error_text(code)));
        }
        reply
            .strip_prefix("TIME ")
            .and_then(|value| value.trim().parse::<u64>().ok())
            .ok_or_else(|| RawError::new(format!("手机原始画面服务返回异常时钟：{reply}")))
    }

    fn capture(&mut self, barrier_us: u64, timeout_ms: u64) -> Result<RawFrame, RawError> {
        // 手机先等屏障再取帧并压缩；帧头等待要覆盖 timeout_ms 加处理时间，
        // 帧体另用空闲超时，避免大帧在慢速局域网里被总超时误杀。
        let header_timeout =
            Duration::from_millis(timeout_ms.saturating_add(CAPTURE_HEADER_GRACE_MS));
        self.set_read_timeout(header_timeout)?;
        self.write_command(&format!("CAPTURE {barrier_us} {timeout_ms}\n"))?;
        let header = read_line(&mut self.reader)?;
        if let Some(code) = header.strip_prefix("ERR ") {
            return Err(RawError::new(phone_error_text(code)));
        }
        let frame = parse_frame_header(&header)?;
        let expected = usize::try_from(frame.width)
            .ok()
            .and_then(|w| {
                usize::try_from(frame.height)
                    .ok()
                    .and_then(|h| w.checked_mul(h))
            })
            .and_then(|pixels| pixels.checked_mul(4))
            .filter(|_| frame.width > 0 && frame.height > 0)
            .ok_or_else(|| RawError::new("手机原始画面分辨率无效"))?;
        if expected > MAX_FRAME_BYTES {
            return Err(RawError::new(format!(
                "手机原始画面尺寸过大（{}x{}）",
                frame.width, frame.height
            )));
        }
        if frame.encoding != "zlib" {
            return Err(RawError::new(format!(
                "手机原始画面压缩格式不受支持：{}",
                frame.encoding
            )));
        }
        if frame.bytes == 0 || frame.bytes > MAX_WIRE_BYTES {
            return Err(RawError::new(format!(
                "手机原始画面传输字节数无效（{}）",
                frame.bytes
            )));
        }
        self.set_read_timeout(BODY_IDLE_TIMEOUT)?;
        let mut compressed = vec![0_u8; frame.bytes];
        self.reader
            .read_exact(&mut compressed)
            .map_err(|error| RawError::new(format!("读取手机原始画面数据失败：{error}")))?;
        let rgba = decode_zlib_payload(&compressed, expected)?;
        Ok(RawFrame {
            width: frame.width,
            height: frame.height,
            rgba,
            ts_us: frame.ts_us,
            fresh: frame.fresh,
        })
    }

    fn set_read_timeout(&self, timeout: Duration) -> Result<(), RawError> {
        self.reader
            .get_ref()
            .set_read_timeout(Some(timeout))
            .map_err(|error| RawError::new(format!("设置原始画面读取超时失败：{error}")))
    }
}

struct FrameHeader {
    width: u32,
    height: u32,
    ts_us: u64,
    fresh: bool,
    encoding: String,
    bytes: usize,
}

fn parse_frame_header(header: &str) -> Result<FrameHeader, RawError> {
    let mut parts = header.split_whitespace();
    let parsed = match (
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
        parts.next(),
    ) {
        (
            Some("FRAME"),
            Some(width),
            Some(height),
            Some(ts_us),
            Some(fresh),
            Some(encoding),
            Some(bytes),
            None,
        ) => {
            let width = width.parse::<u32>().ok();
            let height = height.parse::<u32>().ok();
            let ts_us = ts_us.parse::<u64>().ok();
            let fresh = match fresh {
                "0" => Some(false),
                "1" => Some(true),
                _ => None,
            };
            let bytes = bytes.parse::<usize>().ok();
            match (width, height, ts_us, fresh, bytes) {
                (Some(width), Some(height), Some(ts_us), Some(fresh), Some(bytes)) => {
                    Some(FrameHeader {
                        width,
                        height,
                        ts_us,
                        fresh,
                        encoding: encoding.to_owned(),
                        bytes,
                    })
                }
                _ => None,
            }
        }
        _ => None,
    };
    parsed.ok_or_else(|| RawError::new(format!("手机原始画面服务返回异常帧头：{header}")))
}

fn decode_zlib_payload(payload: &[u8], expected: usize) -> Result<Vec<u8>, RawError> {
    let decoder = ZlibDecoder::new(payload);
    let limit = u64::try_from(expected)
        .ok()
        .and_then(|value| value.checked_add(1))
        .ok_or_else(|| RawError::new("手机原始画面尺寸无效"))?;
    let mut rgba = Vec::with_capacity(expected);
    decoder
        .take(limit)
        .read_to_end(&mut rgba)
        .map_err(|error| RawError::new(format!("解压手机原始画面失败：{error}")))?;
    if rgba.len() != expected {
        return Err(RawError::new(format!(
            "手机原始画面解压后字节数不匹配（{}，期望 {expected}）",
            rgba.len()
        )));
    }
    Ok(rgba)
}

fn read_line(reader: &mut BufReader<TcpStream>) -> Result<String, RawError> {
    let mut line = String::new();
    let bytes = reader
        .read_line(&mut line)
        .map_err(|error| RawError::new(format!("读取手机原始画面回复失败：{error}")))?;
    if bytes == 0 {
        return Err(RawError::new("手机原始画面服务断开连接"));
    }
    if bytes > MAX_LINE_BYTES {
        return Err(RawError::new("手机原始画面回复过长"));
    }
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}

fn phone_error_text(code: &str) -> String {
    match code {
        "unpaired" => "手机配套软件尚未配对，请重新安装并完成配对".to_owned(),
        "denied" => "手机配套软件拒绝配对密钥（密钥不匹配，请重新配对）".to_owned(),
        "invalid" => "手机原始画面服务认为请求无效".to_owned(),
        "frame_too_large" => "手机原始画面尺寸过大，无法截图".to_owned(),
        "capture_failed" => "手机原始画面获取失败".to_owned(),
        other => format!("手机原始画面不可用：{other}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn raw_phone_errors_are_explicit_and_never_mention_video_buffer() {
        for code in ["unpaired", "denied", "invalid", "capture_failed", "画面失败"] {
            let text = phone_error_text(code);
            assert!(!text.contains("video"));
            assert!(!text.contains("缓冲"));
            assert!(text.contains("原始画面") || text.contains("配套软件"));
        }
    }

    #[test]
    fn frame_header_parses_zlib_payload_metadata() {
        let header = parse_frame_header("FRAME 1080 2400 123456 1 zlib 777").unwrap();
        assert_eq!(header.width, 1080);
        assert_eq!(header.height, 2400);
        assert_eq!(header.ts_us, 123456);
        assert!(header.fresh);
        assert_eq!(header.encoding, "zlib");
        assert_eq!(header.bytes, 777);
        assert!(parse_frame_header("FRAME 1080 2400 1 1 777").is_err());
        assert!(parse_frame_header("FRAME 1080 2400 1 maybe zlib 777").is_err());
    }

    #[test]
    fn zlib_payload_round_trips_exact_rgba_pixels() {
        use flate2::Compression;
        use flate2::write::ZlibEncoder;

        let mut pixels = vec![0_u8; 64 * 32 * 4];
        for (index, byte) in pixels.iter_mut().enumerate() {
            *byte = u8::try_from(index % 251).unwrap();
        }
        let mut encoder = ZlibEncoder::new(Vec::new(), Compression::best());
        encoder.write_all(&pixels).unwrap();
        let compressed = encoder.finish().unwrap();
        let decoded = decode_zlib_payload(&compressed, pixels.len()).unwrap();
        assert_eq!(decoded, pixels);
        // 压缩长度不能直接当原始长度；不匹配必须报错而不是返回残缺画面。
        assert!(decode_zlib_payload(&compressed, pixels.len() - 1).is_err());
        assert!(decode_zlib_payload(b"not-zlib", pixels.len()).is_err());
    }
}
