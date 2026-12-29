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
use sha2::{Digest, Sha256};

/// Fixed TCP port the paired companion app listens on in the local network.
pub const COMPANION_PORT: u16 = 45879;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const IO_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_LINE_BYTES: usize = 512;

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
