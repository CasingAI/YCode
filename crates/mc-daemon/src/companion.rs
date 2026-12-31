//! Authenticated launch client for the paired YCode companion Android app.
//!
//! The Xiaomi mirror protocol cannot launch arbitrary packages on HyperOS when
//! the vendor app's subscreen whitelist is inactive. The companion app exposes
//! a tiny LAN TCP endpoint authenticated with a challenge-response HMAC derived
//! from the desktop account certificate bundle; it only launches a package via
//! the system launcher entry on the phone's main display.

use std::io::{BufRead, BufReader, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use hmac::{Hmac, KeyInit, Mac};
use serde_json::Value;
use sha2::{Digest, Sha256};

/// Fixed TCP port the paired companion app listens on in the local network.
pub const COMPANION_PORT: u16 = 45879;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const IO_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_LINE_BYTES: usize = 4096;
const AI_CONNECT_TIMEOUT: Duration = Duration::from_secs(1);
const AI_IO_TIMEOUT: Duration = Duration::from_secs(2);
const AI_TTL_MAX_MS: u64 = 300_000;

/// Derives the pairing key from the account identity bundle on this desktop.
///
/// The companion app is paired once at install time with the same 32-byte key
/// (hex encoded) so both sides can sign challenges without a shared config file.
pub fn pairing_key() -> Result<[u8; 32], String> {
    let path = mc_identity::cloud_cert::IdentityCertBundle::default_path();
    let bytes = std::fs::read(&path).map_err(|error| {
        format!(
            "无法读取账号身份文件以派生配套软件配对密钥（{}）：{error}",
            path.display()
        )
    })?;
    let digest = Sha256::digest(&bytes);
    let mut key = [0_u8; 32];
    key.copy_from_slice(&digest);
    Ok(key)
}

/// Outcome of an explicit wake request to the paired companion app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WakeScreenError {
    /// The companion TCP endpoint could not be reached (phone offline or app gone).
    Offline(String),
    /// An older companion build answered `ERR invalid` because it does not know
    /// the WAKE command; callers may proceed straight to the remembered address.
    Unsupported,
    /// The companion rejected or failed the wake request.
    Rejected(String),
}

/// Explicitly wakes the phone screen through the paired companion app without
/// launching or switching apps. Only called when the user or AI asks to connect.
pub fn wake_screen(ip: IpAddr, key: &[u8]) -> Result<(), WakeScreenError> {
    wake_screen_at(
        SocketAddr::new(ip, COMPANION_PORT),
        key,
        CONNECT_TIMEOUT,
        IO_TIMEOUT,
    )
}

fn wake_screen_at(
    address: SocketAddr,
    key: &[u8],
    connect_timeout: Duration,
    io_timeout: Duration,
) -> Result<(), WakeScreenError> {
    if key.is_empty() {
        return Err(WakeScreenError::Rejected("缺少手机配套软件配对密钥".to_owned()));
    }
    let mut stream = TcpStream::connect_timeout(&address, connect_timeout)
        .map_err(|error| WakeScreenError::Offline(format!("无法连接手机配套软件（{address}）：{error}")))?;
    stream
        .set_read_timeout(Some(io_timeout))
        .map_err(|error| WakeScreenError::Rejected(format!("设置读取超时失败：{error}")))?;
    stream
        .set_write_timeout(Some(io_timeout))
        .map_err(|error| WakeScreenError::Rejected(format!("设置写入超时失败：{error}")))?;

    let client_nonce = client_nonce();
    let hello = format!("YCODE1 {client_nonce}\n");
    stream
        .write_all(hello.as_bytes())
        .and_then(|()| stream.flush())
        .map_err(|error| WakeScreenError::Rejected(format!("发送配套软件握手失败：{error}")))?;

    let mut reader = BufReader::new(
        stream
            .try_clone()
            .map_err(|error| WakeScreenError::Rejected(format!("复制手机连接失败：{error}")))?,
    );
    let challenge = read_line(&mut reader).map_err(WakeScreenError::Rejected)?;
    let server_nonce = challenge
        .strip_prefix("CHALLENGE ")
        .filter(|nonce| is_hex(nonce, 32))
        .ok_or_else(|| WakeScreenError::Rejected(format!("手机配套软件握手异常：{challenge}")))?
        .to_ascii_lowercase();

    let signed = format!("YCODE1\n{client_nonce}\n{server_nonce}\nwake");
    let mac = hmac_hex(key, &signed);
    let request = format!("WAKE {mac}\n");
    stream
        .write_all(request.as_bytes())
        .and_then(|()| stream.flush())
        .map_err(|error| WakeScreenError::Rejected(format!("发送唤醒手机请求失败：{error}")))?;

    let reply = read_line(&mut reader).map_err(WakeScreenError::Rejected)?;
    match reply.as_str() {
        "OK" => Ok(()),
        "ERR invalid" => Err(WakeScreenError::Unsupported),
        "ERR unpaired" => Err(WakeScreenError::Rejected(
            "手机配套软件尚未配对，请重新安装并完成配对".to_owned(),
        )),
        "ERR denied" => Err(WakeScreenError::Rejected(
            "手机配套软件拒绝配对密钥（密钥不匹配，请重新配对）".to_owned(),
        )),
        "ERR wake_failed" => Err(WakeScreenError::Rejected("手机系统未能亮屏".to_owned())),
        other => Err(WakeScreenError::Rejected(format!("手机配套软件返回异常：{other}"))),
    }
}

/// Launches `package` on the phone's main display through the paired companion app.
pub fn launch_app(ip: IpAddr, key: &[u8], package: &str) -> Result<(), String> {
    launch_app_at(
        SocketAddr::new(ip, COMPANION_PORT),
        key,
        package,
        CONNECT_TIMEOUT,
        IO_TIMEOUT,
    )
}

fn launch_app_at(
    address: SocketAddr,
    key: &[u8],
    package: &str,
    connect_timeout: Duration,
    io_timeout: Duration,
) -> Result<(), String> {
    if !valid_package(package) {
        return Err(format!("无效的应用包名：{package}"));
    }
    if key.is_empty() {
        return Err("缺少手机配套软件配对密钥".to_owned());
    }
    let mut stream = TcpStream::connect_timeout(&address, connect_timeout).map_err(|error| {
        format!("无法连接手机配套软件（{address}）：应用未运行、未配对或不在同一网络：{error}")
    })?;
    stream
        .set_read_timeout(Some(io_timeout))
        .map_err(|error| format!("设置读取超时失败：{error}"))?;
    stream
        .set_write_timeout(Some(io_timeout))
        .map_err(|error| format!("设置写入超时失败：{error}"))?;

    let client_nonce = client_nonce();
    let hello = format!("YCODE1 {client_nonce}\n");
    stream
        .write_all(hello.as_bytes())
        .and_then(|()| stream.flush())
        .map_err(|error| format!("发送配套软件握手失败：{error}"))?;

    let mut reader = BufReader::new(
        stream
            .try_clone()
            .map_err(|error| format!("复制手机连接失败：{error}"))?,
    );
    let challenge = read_line(&mut reader)?;
    let server_nonce = challenge
        .strip_prefix("CHALLENGE ")
        .filter(|nonce| is_hex(nonce, 32))
        .ok_or_else(|| format!("手机配套软件握手异常：{challenge}"))?
        .to_ascii_lowercase();

    let signed =
        format!("YCODE1\n{client_nonce}\n{server_nonce}\nlaunch\n{package}");
    let mac = hmac_hex(key, &signed);
    let request = format!("LAUNCH {mac} {package}\n");
    stream
        .write_all(request.as_bytes())
        .and_then(|()| stream.flush())
        .map_err(|error| format!("发送启动应用请求失败：{error}"))?;

    let reply = read_line(&mut reader)?;
    match reply.as_str() {
        "OK" => Ok(()),
        "ERR not_installed" => Err(format!("手机上未安装该应用：{package}")),
        "ERR no_launcher" => Err(format!("该应用没有可启动的入口：{package}")),
        "ERR unpaired" => Err("手机配套软件尚未配对，请重新安装并完成配对".to_owned()),
        "ERR denied" => Err("手机配套软件拒绝配对密钥（密钥不匹配，请重新配对）".to_owned()),
        "ERR launch_failed" => Err(format!("手机系统拒绝启动应用：{package}")),
        "ERR invalid" => Err("手机配套软件认为启动应用请求无效".to_owned()),
        other => Err(format!("手机配套软件返回异常：{other}")),
    }
}

/// Outcome of a companion settings read/write request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SettingsError {
    /// The companion rejected the settings JSON/keys/types/values.
    Invalid(String),
    /// An older companion build does not understand the settings command.
    Unsupported,
    /// Transport, pairing, authentication or companion-side failure.
    Failed(String),
}

impl SettingsError {
    /// Human-readable Chinese reason for the daemon error reply.
    #[must_use]
    pub fn message(&self) -> String {
        match self {
            Self::Invalid(reason) => reason.clone(),
            Self::Unsupported => {
                "手机上的 YCode 互联版本过旧，请更新配套软件后再读写设置。".to_owned()
            }
            Self::Failed(reason) => reason.clone(),
        }
    }
}

/// Outcome of an AI takeover notification to the companion app.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TakeoverNotifyError {
    /// The companion endpoint could not be reached.
    Offline(String),
    /// The companion predates the `AI` command (`ERR invalid`); stop retrying.
    Unsupported,
    /// Pairing/authentication/companion failure worth a bounded retry.
    Rejected(String),
}

enum ExchangeError {
    Offline(String),
    Failed(String),
}

/// Runs the challenge-response handshake and one signed companion command,
/// returning the trimmed reply line.
fn exchange(
    address: SocketAddr,
    key: &[u8],
    connect_timeout: Duration,
    io_timeout: Duration,
    payload: impl FnOnce(&str, &str) -> String,
    request: impl FnOnce(&str) -> String,
) -> Result<String, ExchangeError> {
    if key.is_empty() {
        return Err(ExchangeError::Failed("缺少手机配套软件配对密钥".to_owned()));
    }
    let mut stream = TcpStream::connect_timeout(&address, connect_timeout).map_err(|error| {
        ExchangeError::Offline(format!("无法连接手机配套软件（{address}）：{error}"))
    })?;
    stream
        .set_read_timeout(Some(io_timeout))
        .map_err(|error| ExchangeError::Failed(format!("设置读取超时失败：{error}")))?;
    stream
        .set_write_timeout(Some(io_timeout))
        .map_err(|error| ExchangeError::Failed(format!("设置写入超时失败：{error}")))?;

    let client_nonce = client_nonce();
    let hello = format!("YCODE1 {client_nonce}\n");
    stream
        .write_all(hello.as_bytes())
        .and_then(|()| stream.flush())
        .map_err(|error| ExchangeError::Failed(format!("发送配套软件握手失败：{error}")))?;

    let mut reader = BufReader::new(
        stream
            .try_clone()
            .map_err(|error| ExchangeError::Failed(format!("复制手机连接失败：{error}")))?,
    );
    let challenge = read_line(&mut reader).map_err(ExchangeError::Failed)?;
    let server_nonce = challenge
        .strip_prefix("CHALLENGE ")
        .filter(|nonce| is_hex(nonce, 32))
        .ok_or_else(|| ExchangeError::Failed(format!("手机配套软件握手异常：{challenge}")))?
        .to_ascii_lowercase();

    let signed = payload(&client_nonce, &server_nonce);
    let mac = hmac_hex(key, &signed);
    let line = request(&mac);
    stream
        .write_all(line.as_bytes())
        .and_then(|()| stream.flush())
        .map_err(|error| ExchangeError::Failed(format!("发送配套软件请求失败：{error}")))?;
    read_line(&mut reader).map_err(ExchangeError::Failed)
}

fn decode_hex(value: &str) -> Option<Vec<u8>> {
    if value.is_empty() || value.len() % 2 != 0 || !value.bytes().all(|b| b.is_ascii_hexdigit()) {
        return None;
    }
    let mut bytes = Vec::with_capacity(value.len() / 2);
    for pair in value.as_bytes().chunks_exact(2) {
        let hi = (pair[0] as char).to_digit(16)?;
        let lo = (pair[1] as char).to_digit(16)?;
        bytes.push(((hi << 4) | lo) as u8);
    }
    Some(bytes)
}

fn decode_reason(value: &str) -> Option<String> {
    decode_hex(value).and_then(|bytes| String::from_utf8(bytes).ok())
}

fn settings_error_from_reply(reply: &str) -> SettingsError {
    if reply == "ERR invalid" {
        return SettingsError::Unsupported;
    }
    if reply == "ERR unpaired" {
        return SettingsError::Failed("手机配套软件尚未配对，请重新安装并完成配对".to_owned());
    }
    if reply == "ERR denied" {
        return SettingsError::Failed(
            "手机配套软件拒绝配对密钥（密钥不匹配，请重新配对）".to_owned(),
        );
    }
    if let Some(rest) = reply.strip_prefix("ERR settings_invalid ") {
        let reason = decode_reason(rest)
            .filter(|reason| !reason.is_empty())
            .unwrap_or_else(|| "手机拒绝了设置".to_owned());
        return SettingsError::Invalid(reason);
    }
    if reply == "ERR settings_invalid" {
        return SettingsError::Invalid("手机拒绝了设置".to_owned());
    }
    if reply == "ERR error" {
        return SettingsError::Failed("手机配套软件处理设置失败".to_owned());
    }
    SettingsError::Failed(format!("手机配套软件返回异常：{reply}"))
}

fn parse_settings_reply(reply: &str) -> Result<Value, SettingsError> {
    let Some(hex) = reply.strip_prefix("SETTINGS ") else {
        return Err(settings_error_from_reply(reply));
    };
    let bytes = decode_hex(hex)
        .ok_or_else(|| SettingsError::Failed("手机返回的设置编码无效".to_owned()))?;
    let text = String::from_utf8(bytes)
        .map_err(|_| SettingsError::Failed("手机返回的设置不是有效的 UTF-8".to_owned()))?;
    let value: Value = serde_json::from_str(&text)
        .map_err(|error| SettingsError::Failed(format!("手机返回的设置不是有效的 JSON：{error}")))?;
    if !value.is_object() {
        return Err(SettingsError::Failed("手机返回的设置不是 JSON 对象".to_owned()));
    }
    Ok(value)
}

/// Reads the phone's full settings JSON through the paired companion app.
pub fn get_settings(ip: IpAddr, key: &[u8]) -> Result<Value, SettingsError> {
    get_settings_at(
        SocketAddr::new(ip, COMPANION_PORT),
        key,
        CONNECT_TIMEOUT,
        IO_TIMEOUT,
    )
}

fn get_settings_at(
    address: SocketAddr,
    key: &[u8],
    connect_timeout: Duration,
    io_timeout: Duration,
) -> Result<Value, SettingsError> {
    let reply = exchange(
        address,
        key,
        connect_timeout,
        io_timeout,
        |client, server| format!("YCODE1\n{client}\n{server}\ngetsettings"),
        |mac| format!("GETSETTINGS {mac}\n"),
    )
    .map_err(|error| match error {
        ExchangeError::Offline(message) | ExchangeError::Failed(message) => {
            SettingsError::Failed(message)
        }
    })?;
    parse_settings_reply(&reply)
}

/// Submits a partial settings patch through the paired companion app and
/// returns the merged full settings object.
pub fn update_settings(ip: IpAddr, key: &[u8], patch: &Value) -> Result<Value, SettingsError> {
    update_settings_at(
        SocketAddr::new(ip, COMPANION_PORT),
        key,
        patch,
        CONNECT_TIMEOUT,
        IO_TIMEOUT,
    )
}

fn update_settings_at(
    address: SocketAddr,
    key: &[u8],
    patch: &Value,
    connect_timeout: Duration,
    io_timeout: Duration,
) -> Result<Value, SettingsError> {
    if !patch.is_object() {
        return Err(SettingsError::Invalid("设置必须是 JSON 对象".to_owned()));
    }
    let payload_json = patch.to_string();
    let payload_hex = hex_encode(payload_json.as_bytes());
    let reply = exchange(
        address,
        key,
        connect_timeout,
        io_timeout,
        |client, server| format!("YCODE1\n{client}\n{server}\nsetsettings\n{payload_hex}"),
        |mac| format!("SETSETTINGS {mac} {payload_hex}\n"),
    )
    .map_err(|error| match error {
        ExchangeError::Offline(message) | ExchangeError::Failed(message) => {
            SettingsError::Failed(message)
        }
    })?;
    parse_settings_reply(&reply)
}

/// Sends one signed AI takeover start/refresh/end notification to the paired
/// companion app. Authentication/offline failures are retryable; `ERR invalid`
/// means the companion is too old and callers stop retrying.
pub fn notify_ai_takeover(
    ip: IpAddr,
    key: &[u8],
    active: bool,
    ttl_ms: u64,
) -> Result<(), TakeoverNotifyError> {
    notify_ai_takeover_at(
        SocketAddr::new(ip, COMPANION_PORT),
        key,
        active,
        ttl_ms,
        AI_CONNECT_TIMEOUT,
        AI_IO_TIMEOUT,
    )
}

fn notify_ai_takeover_at(
    address: SocketAddr,
    key: &[u8],
    active: bool,
    ttl_ms: u64,
    connect_timeout: Duration,
    io_timeout: Duration,
) -> Result<(), TakeoverNotifyError> {
    if !(1..=AI_TTL_MAX_MS).contains(&ttl_ms) {
        return Err(TakeoverNotifyError::Rejected(format!(
            "AI 接管有效期无效：{ttl_ms}"
        )));
    }
    let flag = if active { "1" } else { "0" };
    let reply = exchange(
        address,
        key,
        connect_timeout,
        io_timeout,
        |client, server| format!("YCODE1\n{client}\n{server}\nai\n{flag}\n{ttl_ms}"),
        |mac| format!("AI {mac} {flag} {ttl_ms}\n"),
    )
    .map_err(|error| match error {
        ExchangeError::Offline(message) => TakeoverNotifyError::Offline(message),
        ExchangeError::Failed(message) => TakeoverNotifyError::Rejected(message),
    })?;
    map_takeover_reply(&reply)
}

fn map_takeover_reply(reply: &str) -> Result<(), TakeoverNotifyError> {
    match reply {
        "OK" => Ok(()),
        "ERR invalid" => Err(TakeoverNotifyError::Unsupported),
        "ERR unpaired" => Err(TakeoverNotifyError::Rejected(
            "手机配套软件尚未配对，请重新安装并完成配对".to_owned(),
        )),
        "ERR denied" => Err(TakeoverNotifyError::Rejected(
            "手机配套软件拒绝配对密钥（密钥不匹配，请重新配对）".to_owned(),
        )),
        "ERR error" => Err(TakeoverNotifyError::Rejected(
            "手机配套软件处理接管命令失败".to_owned(),
        )),
        other => Err(TakeoverNotifyError::Rejected(format!(
            "手机配套软件返回异常：{other}"
        ))),
    }
}

fn read_line(reader: &mut BufReader<TcpStream>) -> Result<String, String> {
    let mut line = String::new();
    let bytes = reader
        .read_line(&mut line)
        .map_err(|error| format!("读取手机配套软件回复失败：{error}"))?;
    if bytes == 0 {
        return Err("手机配套软件断开连接".to_owned());
    }
    if bytes > MAX_LINE_BYTES {
        return Err("手机配套软件回复过长".to_owned());
    }
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}

fn valid_package(package: &str) -> bool {
    package.len() <= 255
        && package
            .chars()
            .next()
            .is_some_and(|first| first.is_ascii_alphabetic())
        && package
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || ch == '_' || ch == '.')
}

pub(crate) fn client_nonce() -> String {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut hasher = Sha256::new();
    hasher.update(std::process::id().to_le_bytes());
    let nanos = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_nanos();
    hasher.update(nanos.to_le_bytes());
    hasher.update(COUNTER.fetch_add(1, Ordering::Relaxed).to_le_bytes());
    let digest = hasher.finalize();
    hex_encode(&digest[..16])
}

pub(crate) fn hmac_hex(key: &[u8], payload: &str) -> String {
    type HmacSha256 = Hmac<Sha256>;
    let mut mac = <HmacSha256 as KeyInit>::new_from_slice(key).expect("HMAC accepts any key length");
    mac.update(payload.as_bytes());
    hex_encode(&mac.finalize().into_bytes())
}

pub(crate) fn hex_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        use std::fmt::Write as _;
        let _ = write!(out, "{byte:02x}");
    }
    out
}

pub(crate) fn is_hex(value: &str, length: usize) -> bool {
    value.len() == length && value.bytes().all(|byte| byte.is_ascii_hexdigit())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    fn serve_once(
        key: Vec<u8>,
        reply: &'static str,
        expected_package: &'static str,
    ) -> (SocketAddr, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("addr");
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut reader = BufReader::new(stream.try_clone().expect("clone"));
            let mut hello = String::new();
            reader.read_line(&mut hello).expect("hello");
            let client_nonce = hello
                .trim()
                .strip_prefix("YCODE1 ")
                .expect("protocol")
                .to_owned();
            assert!(is_hex(&client_nonce, 32));
            let server_nonce = "0123456789abcdef0123456789abcdef";
            stream
                .write_all(format!("CHALLENGE {server_nonce}\n").as_bytes())
                .expect("challenge");
            let mut request = String::new();
            reader.read_line(&mut request).expect("request");
            let request = request.trim();
            let mut parts = request.splitn(3, ' ');
            assert_eq!(parts.next(), Some("LAUNCH"));
            let mac = parts.next().expect("mac");
            assert_eq!(parts.next(), Some(expected_package));
            let signed = format!("YCODE1\n{client_nonce}\n{server_nonce}\nlaunch\n{expected_package}");
            assert_eq!(mac, hmac_hex(&key, &signed));
            stream.write_all(format!("{reply}\n").as_bytes()).expect("reply");
        });
        (address, handle)
    }

    #[test]
    fn launch_success_signs_challenge() {
        let key = vec![0x5a; 32];
        let (address, handle) = serve_once(key.clone(), "OK", "com.android.settings");
        launch_app_at(
            address,
            &key,
            "com.android.settings",
            Duration::from_secs(2),
            Duration::from_secs(2),
        )
        .expect("launch ok");
        handle.join().expect("server");
    }

    #[test]
    fn launch_maps_companion_errors() {
        let key = vec![0x3c; 32];
        let (address, handle) = serve_once(key.clone(), "ERR not_installed", "com.missing.app");
        let error = launch_app_at(
            address,
            &key,
            "com.missing.app",
            Duration::from_secs(2),
            Duration::from_secs(2),
        )
        .expect_err("must fail");
        assert!(error.contains("未安装"));
        handle.join().expect("server");
    }

    fn serve_wake_once(
        key: Vec<u8>,
        reply: &'static str,
    ) -> (SocketAddr, thread::JoinHandle<()>) {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("addr");
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut reader = BufReader::new(stream.try_clone().expect("clone"));
            let mut hello = String::new();
            reader.read_line(&mut hello).expect("hello");
            let client_nonce = hello
                .trim()
                .strip_prefix("YCODE1 ")
                .expect("protocol")
                .to_owned();
            assert!(is_hex(&client_nonce, 32));
            let server_nonce = "0123456789abcdef0123456789abcdef";
            stream
                .write_all(format!("CHALLENGE {server_nonce}\n").as_bytes())
                .expect("challenge");
            let mut request = String::new();
            reader.read_line(&mut request).expect("request");
            let request = request.trim();
            let mut parts = request.splitn(2, ' ');
            assert_eq!(parts.next(), Some("WAKE"));
            let mac = parts.next().expect("mac");
            let signed = format!("YCODE1\n{client_nonce}\n{server_nonce}\nwake");
            assert_eq!(mac, hmac_hex(&key, &signed));
            stream.write_all(format!("{reply}\n").as_bytes()).expect("reply");
        });
        (address, handle)
    }

    #[test]
    fn wake_success_signs_challenge() {
        let key = vec![0x5a; 32];
        let (address, handle) = serve_wake_once(key.clone(), "OK");
        wake_screen_at(
            address,
            &key,
            Duration::from_secs(2),
            Duration::from_secs(2),
        )
        .expect("wake ok");
        handle.join().expect("server");
    }

    #[test]
    fn wake_classifies_old_companion_and_rejections() {
        let key = vec![0x3c; 32];
        let (address, handle) = serve_wake_once(key.clone(), "ERR invalid");
        assert_eq!(
            wake_screen_at(
                address,
                &key,
                Duration::from_secs(2),
                Duration::from_secs(2),
            ),
            Err(WakeScreenError::Unsupported)
        );
        handle.join().expect("server");

        for (reply, expected_fragment) in [
            ("ERR unpaired", "尚未配对"),
            ("ERR denied", "拒绝配对密钥"),
            ("ERR wake_failed", "未能亮屏"),
        ] {
            let (address, handle) = serve_wake_once(key.clone(), reply);
            match wake_screen_at(
                address,
                &key,
                Duration::from_secs(2),
                Duration::from_secs(2),
            ) {
                Err(WakeScreenError::Rejected(message)) => {
                    assert!(message.contains(expected_fragment), "{message}");
                }
                other => panic!("expected rejected wake, got {other:?}"),
            }
            handle.join().expect("server");
        }
    }

    #[test]
    fn wake_reports_unreachable_companion_as_offline() {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("addr");
        drop(listener);
        assert!(matches!(
            wake_screen_at(
                address,
                &[1; 32],
                Duration::from_millis(200),
                Duration::from_millis(200),
            ),
            Err(WakeScreenError::Offline(_))
        ));
    }

    fn serve_signed_once<F>(key: Vec<u8>, handler: F) -> (SocketAddr, thread::JoinHandle<()>)
    where
        F: FnOnce(&str, &str, &str) -> String + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("addr");
        let handle = thread::spawn(move || {
            let (mut stream, _) = listener.accept().expect("accept");
            let mut reader = BufReader::new(stream.try_clone().expect("clone"));
            let mut hello = String::new();
            reader.read_line(&mut hello).expect("hello");
            let client_nonce = hello
                .trim()
                .strip_prefix("YCODE1 ")
                .expect("protocol")
                .to_owned();
            assert!(is_hex(&client_nonce, 32));
            let server_nonce = "0123456789abcdef0123456789abcdef";
            stream
                .write_all(format!("CHALLENGE {server_nonce}\n").as_bytes())
                .expect("challenge");
            let mut request = String::new();
            reader.read_line(&mut request).expect("request");
            let reply = handler(&client_nonce, server_nonce, request.trim());
            stream
                .write_all(format!("{reply}\n").as_bytes())
                .expect("reply");
        });
        (address, handle)
    }

    fn settings_hex(value: &Value) -> String {
        hex_encode(value.to_string().as_bytes())
    }

    #[test]
    fn get_settings_success_signs_challenge_and_decodes_reply() {
        let key = vec![0x5a; 32];
        let settings = serde_json::json!({
            "aiTakeover.dimScreen": true,
            "aiTakeover.screenBrightnessPercent": 0,
            "aiTakeover.silenceAllSounds": true,
            "aiTakeover.soundVolumePercent": 0,
            "screensaver.enabled": true,
            "screensaver.brightnessPercent": 6,
            "screensaver.showHint": true,
        });
        let reply = format!("SETTINGS {}", settings_hex(&settings));
        let expected_key = key.clone();
        let (address, handle) = serve_signed_once(key.clone(), move |client, server, request| {
            let signed = format!("YCODE1\n{client}\n{server}\ngetsettings");
            assert_eq!(request, format!("GETSETTINGS {}", hmac_hex(&expected_key, &signed)));
            reply.clone()
        });
        let decoded = get_settings_at(
            address,
            &key,
            Duration::from_secs(2),
            Duration::from_secs(2),
        )
        .expect("settings");
        assert_eq!(decoded, settings);
        handle.join().expect("server");
    }

    #[test]
    fn update_settings_signs_patch_hex_and_returns_merged_settings() {
        let key = vec![0x3c; 32];
        let patch = serde_json::json!({"aiTakeover.dimScreen": false});
        let merged = serde_json::json!({
            "aiTakeover.dimScreen": false,
            "aiTakeover.screenBrightnessPercent": 0,
            "aiTakeover.silenceAllSounds": true,
            "aiTakeover.soundVolumePercent": 0,
            "screensaver.enabled": true,
            "screensaver.brightnessPercent": 6,
            "screensaver.showHint": true,
        });
        let payload_hex = hex_encode(patch.to_string().as_bytes());
        let reply = format!("SETTINGS {}", settings_hex(&merged));
        let expected_key = key.clone();
        let expected_hex = payload_hex.clone();
        let (address, handle) = serve_signed_once(key.clone(), move |client, server, request| {
            let signed = format!(
                "YCODE1\n{client}\n{server}\nsetsettings\n{expected_hex}"
            );
            assert_eq!(
                request,
                format!("SETSETTINGS {} {expected_hex}", hmac_hex(&expected_key, &signed))
            );
            reply.clone()
        });
        let decoded = update_settings_at(
            address,
            &key,
            &patch,
            Duration::from_secs(2),
            Duration::from_secs(2),
        )
        .expect("updated");
        assert_eq!(decoded, merged);
        handle.join().expect("server");
    }

    #[test]
    fn settings_errors_decode_chinese_reason_and_classify_old_or_pairing_failures() {
        let key = vec![0x11; 32];
        let reason = "不支持的设置项：foo；设置项 aiTakeover.screenBrightnessPercent 必须是 0 到 100 的整数";
        let reply = format!("ERR settings_invalid {}", hex_encode(reason.as_bytes()));
        let (address, handle) = serve_signed_once(key.clone(), move |_, _, _| reply.clone());
        assert_eq!(
            get_settings_at(
                address,
                &key,
                Duration::from_secs(2),
                Duration::from_secs(2),
            ),
            Err(SettingsError::Invalid(reason.to_owned()))
        );
        handle.join().expect("server");

        for (reply, expected_fragment) in [
            ("ERR unpaired", "尚未配对"),
            ("ERR denied", "拒绝配对密钥"),
            ("ERR error", "处理设置失败"),
        ] {
            let (address, handle) =
                serve_signed_once(key.clone(), move |_, _, _| reply.to_owned());
            match get_settings_at(
                address,
                &key,
                Duration::from_secs(2),
                Duration::from_secs(2),
            ) {
                Err(SettingsError::Failed(message)) => {
                    assert!(message.contains(expected_fragment), "{message}");
                }
                other => panic!("expected failed settings, got {other:?}"),
            }
            handle.join().expect("server");
        }

        let (address, handle) =
            serve_signed_once(key.clone(), |_, _, _| "ERR invalid".to_owned());
        assert_eq!(
            get_settings_at(
                address,
                &key,
                Duration::from_secs(2),
                Duration::from_secs(2),
            ),
            Err(SettingsError::Unsupported)
        );
        handle.join().expect("server");

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("addr");
        drop(listener);
        match get_settings_at(
            address,
            &key,
            Duration::from_millis(200),
            Duration::from_millis(200),
        ) {
            Err(SettingsError::Failed(message)) => assert!(message.contains("无法连接")),
            other => panic!("expected offline settings, got {other:?}"),
        }
    }

    #[test]
    fn settings_reply_over_line_limit_is_rejected() {
        let key = vec![0x22; 32];
        let (address, handle) =
            serve_signed_once(key.clone(), |_, _, _| "A".repeat(5000));
        match get_settings_at(
            address,
            &key,
            Duration::from_secs(2),
            Duration::from_secs(2),
        ) {
            Err(SettingsError::Failed(message)) => assert!(message.contains("过长")),
            other => panic!("expected line-too-long failure, got {other:?}"),
        }
        handle.join().expect("server");
    }

    #[test]
    fn ai_takeover_notification_signs_start_and_end_and_maps_errors() {
        let key = vec![0x5a; 32];
        for (active, flag) in [(true, "1"), (false, "0")] {
            let expected_key = key.clone();
            let (address, handle) =
                serve_signed_once(key.clone(), move |client, server, request| {
                    let signed = format!(
                        "YCODE1\n{client}\n{server}\nai\n{flag}\n30000"
                    );
                    assert_eq!(
                        request,
                        format!("AI {} {flag} 30000", hmac_hex(&expected_key, &signed))
                    );
                    "OK".to_owned()
                });
            notify_ai_takeover_at(
                address,
                &key,
                active,
                30_000,
                Duration::from_secs(2),
                Duration::from_secs(2),
            )
            .expect("notify");
            handle.join().expect("server");
        }

        let (address, handle) =
            serve_signed_once(key.clone(), |_, _, _| "ERR invalid".to_owned());
        assert_eq!(
            notify_ai_takeover_at(
                address,
                &key,
                true,
                30_000,
                Duration::from_secs(2),
                Duration::from_secs(2),
            ),
            Err(TakeoverNotifyError::Unsupported)
        );
        handle.join().expect("server");

        let (address, handle) =
            serve_signed_once(key.clone(), |_, _, _| "ERR denied".to_owned());
        match notify_ai_takeover_at(
            address,
            &key,
            true,
            30_000,
            Duration::from_secs(2),
            Duration::from_secs(2),
        ) {
            Err(TakeoverNotifyError::Rejected(message)) => {
                assert!(message.contains("拒绝配对密钥"));
            }
            other => panic!("expected rejected takeover, got {other:?}"),
        }
        handle.join().expect("server");

        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("addr");
        drop(listener);
        assert!(matches!(
            notify_ai_takeover_at(
                address,
                &key,
                true,
                30_000,
                Duration::from_millis(200),
                Duration::from_millis(200),
            ),
            Err(TakeoverNotifyError::Offline(_))
        ));
        assert!(matches!(
            notify_ai_takeover_at(
                address,
                &key,
                true,
                0,
                Duration::from_millis(50),
                Duration::from_millis(50),
            ),
            Err(TakeoverNotifyError::Rejected(_))
        ));
        assert!(matches!(
            update_settings_at(
                address,
                &key,
                &serde_json::json!([1, 2]),
                Duration::from_millis(50),
                Duration::from_millis(50),
            ),
            Err(SettingsError::Invalid(_))
        ));
    }

    #[test]
    fn launch_rejects_invalid_package_before_network() {
        let error = launch_app_at(
            "127.0.0.1:1".parse().expect("addr"),
            &[1; 32],
            "com.android settings",
            Duration::from_millis(50),
            Duration::from_millis(50),
        )
        .expect_err("must fail");
        assert!(error.contains("无效的应用包名"));
    }
}
