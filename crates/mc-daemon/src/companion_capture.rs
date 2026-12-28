//! 手机配套软件的屏幕采集推流客户端（TCP 45880）。
//!
//! 系统投屏协议在小米 12 Pro 上只接受编码格式，分辨率/码率/帧率都被厂商
//! 编码器覆盖；界面需要真正可调的调试参数，因此由配套软件用 MediaProjection
//! 自己采集并按目标参数编码，经与启动命令相同的配对密钥挑战应答后推送
//! Annex-B 帧。连接生命周期内参数固定，修改参数会重新建立一条连接。

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, Shutdown, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread::{self, JoinHandle};
use std::time::Duration;

use crate::companion;

/// 配套软件推流端口。
pub const CAPTURE_PORT: u16 = 45880;
/// 默认连接超时。
pub const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
/// 默认握手与编码器初始化超时。
pub const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(20);
const MAX_LINE_BYTES: usize = 512;
const MAX_FRAME_BYTES: usize = 8 * 1024 * 1024;

/// 一次采集连接请求的目标参数（编码器能接受的具体值）。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptureRequest {
    /// 目标宽度（像素）。
    pub width: u32,
    /// 目标高度（像素）。
    pub height: u32,
    /// 目标码率（bit/s）。
    pub bitrate_bps: u32,
    /// 目标帧率。
    pub fps: u32,
    /// `"h264"` 或 `"hevc"`。
    pub codec: String,
}

/// 手机端实际启动的编码参数。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CaptureMeta {
    /// 实际宽度。
    pub width: u32,
    /// 实际高度。
    pub height: u32,
    /// 实际编码格式。
    pub codec: String,
    /// 实际配置帧率。
    pub fps: u32,
    /// 实际配置码率（bit/s）。
    pub bitrate_bps: u32,
}

/// 采集线程上报的事件。
#[derive(Debug)]
pub enum CaptureEvent {
    /// 编码器就绪，之后开始收到帧。
    Meta(CaptureMeta),
    /// 一帧 Annex-B 数据。
    Frame {
        /// 是否关键帧。
        keyframe: bool,
        /// 手机单调时钟微秒时间戳。
        pts_us: u64,
        /// Annex-B 负载。
        data: Vec<u8>,
    },
    /// 连接或采集失败。
    Error(String),
}

/// 一条活动的采集连接。
pub struct CaptureConnection {
    stop: Arc<AtomicBool>,
    keyframe_requested: Arc<AtomicBool>,
    socket: Arc<Mutex<Option<TcpStream>>>,
    events: Receiver<CaptureEvent>,
    thread: Option<JoinHandle<()>>,
}

impl CaptureConnection {
    /// 连接手机配套软件并开始接收指定参数的采集流。
    pub fn spawn(
        ip: IpAddr,
        key: Vec<u8>,
        request: CaptureRequest,
        connect_timeout: Duration,
        handshake_timeout: Duration,
    ) -> Result<Self, String> {
        Self::spawn_to(
            SocketAddr::new(ip, CAPTURE_PORT),
            key,
            request,
            connect_timeout,
            handshake_timeout,
        )
    }

    fn spawn_to(
        address: SocketAddr,
        key: Vec<u8>,
        request: CaptureRequest,
        connect_timeout: Duration,
        handshake_timeout: Duration,
    ) -> Result<Self, String> {
        if key.is_empty() {
            return Err("缺少手机配套软件配对密钥".to_owned());
        }
        if request.width == 0 || request.height == 0 || request.fps == 0 || request.bitrate_bps == 0 {
            return Err("无效的采集参数".to_owned());
        }
        if request.codec != "h264" && request.codec != "hevc" {
            return Err(format!("不支持的编码格式：{}", request.codec));
        }
        let stop = Arc::new(AtomicBool::new(false));
        let keyframe_requested = Arc::new(AtomicBool::new(false));
        let socket = Arc::new(Mutex::new(None));
        let (events_tx, events_rx) = mpsc::channel();

        let thread_stop = Arc::clone(&stop);
        let thread_keyframe = Arc::clone(&keyframe_requested);
        let thread_socket = Arc::clone(&socket);
        let handle = thread::Builder::new()
            .name("mcl-companion-capture".to_owned())
            .spawn(move || {
                let result = capture_loop(
                    address,
                    key,
                    request,
                    connect_timeout,
                    handshake_timeout,
                    thread_stop.clone(),
                    thread_keyframe,
                    &thread_socket,
                    &events_tx,
                );
                if let Err(error) = result
                    && !thread_stop.load(Ordering::SeqCst)
                {
                    let _ = events_tx.send(CaptureEvent::Error(error));
                }
            })
            .map_err(|error| format!("无法启动手机采集线程：{error}"))?;

        Ok(Self {
            stop,
            keyframe_requested,
            socket,
            events: events_rx,
            thread: Some(handle),
        })
    }

    /// 尝试取出一个事件而不阻塞。
    pub fn try_recv(&self) -> Result<CaptureEvent, TryRecvError> {
        self.events.try_recv()
    }

    /// 请求手机端立即产生一个关键帧。
    pub fn request_keyframe(&self) {
        self.keyframe_requested.store(true, Ordering::SeqCst);
    }

    /// 停止接收并等待采集线程退出。
    pub fn stop(mut self) {
        self.signal_stop();
        if let Some(handle) = self.thread.take() {
            let _ = handle.join();
        }
    }

    fn signal_stop(&self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(stream) = self.socket.lock().expect("capture socket mutex").take() {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

impl Drop for CaptureConnection {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(stream) = self.socket.lock().expect("capture socket mutex").take() {
            let _ = stream.shutdown(Shutdown::Both);
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn capture_loop(
    address: SocketAddr,
    key: Vec<u8>,
    request: CaptureRequest,
    connect_timeout: Duration,
    handshake_timeout: Duration,
    stop: Arc<AtomicBool>,
    keyframe_requested: Arc<AtomicBool>,
    socket_slot: &Mutex<Option<TcpStream>>,
    events: &mpsc::Sender<CaptureEvent>,
) -> Result<(), String> {
    let stream = TcpStream::connect_timeout(&address, connect_timeout)
        .map_err(|error| format!("无法连接手机采集服务（{address}）：{error}"))?;
    stream
        .set_nodelay(true)
        .map_err(|error| format!("设置采集连接参数失败：{error}"))?;
    stream
        .set_read_timeout(Some(handshake_timeout))
        .map_err(|error| format!("设置采集读取超时失败：{error}"))?;
    stream
        .set_write_timeout(Some(handshake_timeout))
        .map_err(|error| format!("设置采集写入超时失败：{error}"))?;
    {
        let mut slot = socket_slot.lock().expect("capture socket mutex");
        *slot = stream.try_clone().ok();
    }
    if stop.load(Ordering::SeqCst) {
        return Ok(());
    }

    let mut writer = stream
        .try_clone()
        .map_err(|error| format!("复制采集连接失败：{error}"))?;
    let mut reader = BufReader::new(
        stream
            .try_clone()
            .map_err(|error| format!("复制采集读取连接失败：{error}"))?,
    );

    let client_nonce = companion::client_nonce();
    writer
        .write_all(format!("YCODE1 {client_nonce}\n").as_bytes())
        .and_then(|()| writer.flush())
        .map_err(|error| format!("发送采集握手失败：{error}"))?;
    let challenge =
        read_line(&mut reader).map_err(|error| format!("读取采集挑战失败：{error}"))?;
    let server_nonce = challenge
        .strip_prefix("CHALLENGE ")
        .filter(|nonce| companion::is_hex(nonce, 32))
        .ok_or_else(|| format!("手机采集服务握手异常：{challenge}"))?
        .to_ascii_lowercase();
    let signed = format!(
        "YCODE1\n{client_nonce}\n{server_nonce}\nstream\n{}x{}x{}x{}x{}",
        request.width,
        request.height,
        request.bitrate_bps,
        request.fps,
        request.codec
    );
    let mac = companion::hmac_hex(&key, &signed);
    writer
        .write_all(
            format!(
                "STREAM {mac} {} {} {} {} {}\n",
                request.width,
                request.height,
                request.bitrate_bps,
                request.fps,
                request.codec
            )
            .as_bytes(),
        )
        .and_then(|()| writer.flush())
        .map_err(|error| format!("发送采集请求失败：{error}"))?;

    let reply = read_line(&mut reader).map_err(|error| format!("读取采集回复失败：{error}"))?;
    if let Some(error) = reply.strip_prefix("ERR ") {
        return Err(phone_error_text(error));
    }
    let meta = parse_meta(&reply).ok_or_else(|| format!("手机采集服务返回异常：{reply}"))?;
    if events.send(CaptureEvent::Meta(meta)).is_err() {
        return Ok(());
    }

    // 帧流读取会阻塞，关键帧请求由独立线程写入同一连接，避免饿死。
    reader
        .get_ref()
        .set_read_timeout(None)
        .map_err(|error| format!("设置采集流读取模式失败：{error}"))?;
    let key_stop = Arc::new(AtomicBool::new(false));
    let key_thread = {
        let key_stop = Arc::clone(&key_stop);
        let stop = Arc::clone(&stop);
        thread::Builder::new()
            .name("mcl-companion-capture-keys".to_owned())
            .spawn(move || {
                let mut writer = writer;
                while !stop.load(Ordering::SeqCst) && !key_stop.load(Ordering::SeqCst) {
                    if keyframe_requested.swap(false, Ordering::SeqCst)
                        && writer
                            .write_all(b"KEYFRAME\n")
                            .and_then(|()| writer.flush())
                            .is_err()
                    {
                        break;
                    }
                    thread::sleep(Duration::from_millis(5));
                }
            })
            .map_err(|error| format!("无法启动关键帧请求线程：{error}"))?
    };
    let result = read_frames(&mut reader, &stop, events);
    key_stop.store(true, Ordering::SeqCst);
    let _ = key_thread.join();
    result
}

fn read_frames<R: Read>(
    reader: &mut R,
    stop: &AtomicBool,
    events: &mpsc::Sender<CaptureEvent>,
) -> Result<(), String> {
    let mut header = [0_u8; 13];
    loop {
        if stop.load(Ordering::SeqCst) {
            return Ok(());
        }
        if let Err(error) = reader.read_exact(&mut header) {
            if stop.load(Ordering::SeqCst) {
                return Ok(());
            }
            return Err(format!("读取手机采集帧失败：{error}"));
        }
        let length = u32::from_be_bytes([header[0], header[1], header[2], header[3]]) as usize;
        let keyframe = (header[4] & 1) != 0;
        let pts_us = u64::from_be_bytes([
            header[5], header[6], header[7], header[8], header[9], header[10], header[11],
            header[12],
        ]);
        if length == 0 || length > MAX_FRAME_BYTES {
            return Err(format!("手机采集帧长度异常：{length}"));
        }
        let mut data = vec![0_u8; length];
        if let Err(error) = reader.read_exact(&mut data) {
            if stop.load(Ordering::SeqCst) {
                return Ok(());
            }
            return Err(format!("读取手机采集帧数据失败：{error}"));
        }
        if events
            .send(CaptureEvent::Frame {
                keyframe,
                pts_us,
                data,
            })
            .is_err()
        {
            return Ok(());
        }
    }
}

fn phone_error_text(code: &str) -> String {
    match code.trim() {
        "invalid" => "手机配套软件认为采集请求无效".to_owned(),
        "invalid_params" => "手机配套软件不支持这组画面参数".to_owned(),
        "unpaired" => "手机配套软件尚未配对，请重新安装并完成配对".to_owned(),
        "denied" => "手机配套软件拒绝配对密钥（密钥不匹配，请重新配对）".to_owned(),
        "encoder_timeout" => "手机编码器初始化超时".to_owned(),
        other if other.starts_with("编码") || other.contains("授权") || other.contains("采集") => {
            format!("手机采集失败：{other}")
        }
        other => format!("手机采集失败（{other}）"),
    }
}

fn parse_meta(line: &str) -> Option<CaptureMeta> {
    let mut parts = line.split_whitespace();
    if parts.next()? != "META" {
        return None;
    }
    let width = parts.next()?.parse().ok()?;
    let height = parts.next()?.parse().ok()?;
    let codec = parts.next()?.to_ascii_lowercase();
    let fps = parts.next()?.parse().ok()?;
    let bitrate_bps = parts.next()?.parse().ok()?;
    if parts.next().is_some() {
        return None;
    }
    if codec != "h264" && codec != "hevc" {
        return None;
    }
    if width == 0 || height == 0 || fps == 0 || bitrate_bps == 0 {
        return None;
    }
    Some(CaptureMeta {
        width,
        height,
        codec,
        fps,
        bitrate_bps,
    })
}

fn read_line<R: BufRead>(reader: &mut R) -> Result<String, String> {
    let mut line = String::new();
    let bytes = reader
        .read_line(&mut line)
        .map_err(|error| error.to_string())?;
    if bytes == 0 {
        return Err("手机采集服务断开连接".to_owned());
    }
    if bytes > MAX_LINE_BYTES {
        return Err("手机采集服务回复过长".to_owned());
    }
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::time::Instant;

    fn next_event(connection: &CaptureConnection, timeout: Duration) -> CaptureEvent {
        let deadline = Instant::now() + timeout;
        loop {
            match connection.try_recv() {
                Ok(event) => return event,
                Err(TryRecvError::Empty) => {
                    assert!(
                        Instant::now() < deadline,
                        "timed out waiting for capture event"
                    );
                    thread::sleep(Duration::from_millis(5));
                }
                Err(TryRecvError::Disconnected) => panic!("capture connection closed"),
            }
        }
    }

    #[test]
    fn capture_handshake_meta_and_frames_round_trip() {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let key = vec![0x3c_u8; 32];
        let server_key = key.clone();
        let server = thread::spawn(move || {
            let (stream, _) = listener.accept().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut writer = stream.try_clone().unwrap();
            let mut hello = String::new();
            reader.read_line(&mut hello).unwrap();
            let client_nonce = hello.trim().strip_prefix("YCODE1 ").unwrap().to_owned();
            let server_nonce = "00112233445566778899aabbccddeeff";
            writer
                .write_all(format!("CHALLENGE {server_nonce}\n").as_bytes())
                .unwrap();
            let mut request = String::new();
            reader.read_line(&mut request).unwrap();
            let request = request.trim();
            let mut parts = request.split_whitespace();
            assert_eq!(parts.next(), Some("STREAM"));
            let mac = parts.next().unwrap();
            assert_eq!(parts.next(), Some("720"));
            assert_eq!(parts.next(), Some("1600"));
            assert_eq!(parts.next(), Some("2000000"));
            assert_eq!(parts.next(), Some("30"));
            assert_eq!(parts.next(), Some("h264"));
            let signed = format!(
                "YCODE1\n{client_nonce}\n{server_nonce}\nstream\n720x1600x2000000x30xh264"
            );
            assert_eq!(mac, companion::hmac_hex(&server_key, &signed));
            writer
                .write_all(b"META 720 1600 h264 30 2000000\n")
                .unwrap();
            writer.write_all(&[0, 0, 0, 4, 1]).unwrap();
            writer.write_all(&100_u64.to_be_bytes()).unwrap();
            writer.write_all(b"IDR0").unwrap();
            writer.write_all(&[0, 0, 0, 3, 0]).unwrap();
            writer.write_all(&200_u64.to_be_bytes()).unwrap();
            writer.write_all(b"P00").unwrap();
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            assert_eq!(line.trim(), "KEYFRAME");
        });

        let connection = CaptureConnection::spawn_to(
            address,
            key,
            CaptureRequest {
                width: 720,
                height: 1600,
                bitrate_bps: 2_000_000,
                fps: 30,
                codec: "h264".to_owned(),
            },
            Duration::from_secs(2),
            Duration::from_secs(2),
        )
        .unwrap();
        match next_event(&connection, Duration::from_secs(2)) {
            CaptureEvent::Meta(meta) => {
                assert_eq!(meta.width, 720);
                assert_eq!(meta.height, 1600);
                assert_eq!(meta.codec, "h264");
                assert_eq!(meta.fps, 30);
                assert_eq!(meta.bitrate_bps, 2_000_000);
            }
            other => panic!("unexpected event: {other:?}"),
        }
        match next_event(&connection, Duration::from_secs(2)) {
            CaptureEvent::Frame {
                keyframe,
                pts_us,
                data,
            } => {
                assert!(keyframe);
                assert_eq!(pts_us, 100);
                assert_eq!(data, b"IDR0");
            }
            other => panic!("unexpected event: {other:?}"),
        }
        match next_event(&connection, Duration::from_secs(2)) {
            CaptureEvent::Frame {
                keyframe,
                pts_us,
                data,
            } => {
                assert!(!keyframe);
                assert_eq!(pts_us, 200);
                assert_eq!(data, b"P00");
            }
            other => panic!("unexpected event: {other:?}"),
        }
        connection.request_keyframe();
        // 给采集线程一个帧周期处理关键帧请求；测试服务端收到 KEYFRAME 后退出。
        thread::sleep(Duration::from_millis(30));
        connection.stop();
        server.join().unwrap();
    }

    #[test]
    fn meta_and_error_line_parsing() {
        let meta = parse_meta("META 1080 2400 hevc 60 8000000").unwrap();
        assert_eq!(meta.width, 1080);
        assert_eq!(meta.height, 2400);
        assert_eq!(meta.codec, "hevc");
        assert_eq!(meta.fps, 60);
        assert_eq!(meta.bitrate_bps, 8_000_000);
        assert!(parse_meta("META 0 2400 h264 30 1000").is_none());
        assert!(parse_meta("META 1080 2400 vp9 30 1000").is_none());
        assert!(parse_meta("ERR invalid").is_none());
        assert!(phone_error_text("unpaired").contains("配对"));
    }
}
