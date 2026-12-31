//! Authenticated LAN client for the paired companion app's notification service.
//!
//! The companion listens on TCP 45882 with the same pairing key and
//! challenge-response handshake as the other channels. The `notif` domain opens
//! one persistent connection where `LIST`, `CLEAR`, `CLEARAPP` and `CLEARALL`
//! commands are answered by a one-line header (`NOTIFS <bytes>` /
//! `CLEARED <bytes>`) followed by a fixed-length UTF-8 JSON body.

use std::io::{BufRead, BufReader, Read, Write};
use std::net::{IpAddr, SocketAddr, TcpStream};
use std::time::Duration;

use serde_json::{Value, json};

use crate::companion;

/// Fixed TCP port the companion notification service listens on.
pub const NOTIF_PORT: u16 = 45882;

const CONNECT_TIMEOUT: Duration = Duration::from_secs(3);
const IO_TIMEOUT: Duration = Duration::from_secs(8);
const MAX_LINE_BYTES: usize = 4096;
const MAX_BODY_BYTES: usize = 4 * 1024 * 1024;
const MAX_KEY_BYTES: usize = 512;

/// Outcome of a companion notification request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NotifError {
    /// The notification endpoint could not be reached.
    Offline(String),
    /// An older companion build does not host the notification service.
    Unsupported,
    /// The notification listener permission has not been granted on the phone.
    NoListener,
    /// Pairing or authentication with the companion failed.
    Denied(String),
    /// The requested notification key is not among the active notifications.
    NotFound,
    /// The companion rejected or failed the request, or replied malformed data.
    Failed(String),
}

/// Which notifications a clear request targets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum NotifClearScope {
    /// One notification identified by its system key.
    Key(String),
    /// Every clearable notification of one app package.
    App(String),
    /// Every clearable notification of every app.
    All,
}

/// Reads the phone's current notification snapshot.
pub fn list_notifications(ip: IpAddr, key: &[u8]) -> Result<Value, NotifError> {
    list_notifications_at(
        SocketAddr::new(ip, NOTIF_PORT),
        key,
        CONNECT_TIMEOUT,
        IO_TIMEOUT,
    )
}

fn list_notifications_at(
    address: SocketAddr,
    key: &[u8],
    connect_timeout: Duration,
    io_timeout: Duration,
) -> Result<Value, NotifError> {
    let mut reader = open_channel(address, key, connect_timeout, io_timeout)?;
    write_command(&mut reader, "LIST")?;
    let body = read_result_body(&mut reader, "NOTIFS")?;
    let Some(notifications) = body.get("notifications").and_then(Value::as_array) else {
        return Err(NotifError::Failed(
            "手机配套软件返回的通知列表格式不正确".to_owned(),
        ));
    };
    Ok(json!({"notifications": notifications}))
}

/// Clears notifications according to `scope` and returns `{cleared, skipped}`.
pub fn clear_notifications(
    ip: IpAddr,
    key: &[u8],
    scope: &NotifClearScope,
) -> Result<Value, NotifError> {
    clear_notifications_at(
        SocketAddr::new(ip, NOTIF_PORT),
        key,
        scope,
        CONNECT_TIMEOUT,
        IO_TIMEOUT,
    )
}

fn clear_notifications_at(
    address: SocketAddr,
    key: &[u8],
    scope: &NotifClearScope,
    connect_timeout: Duration,
    io_timeout: Duration,
) -> Result<Value, NotifError> {
    let command = match scope {
        NotifClearScope::Key(key) => {
            if key.is_empty() || key.len() > MAX_KEY_BYTES {
                return Err(NotifError::Failed("通知 key 无效".to_owned()));
            }
            format!("CLEAR {}", companion::hex_encode(key.as_bytes()))
        }
        NotifClearScope::App(package) => {
            if !valid_package(package) {
                return Err(NotifError::Failed(format!(
                    "无效的应用包名：{package}"
                )));
            }
            format!("CLEARAPP {package}")
        }
        NotifClearScope::All => "CLEARALL".to_owned(),
    };
    let mut reader = open_channel(address, key, connect_timeout, io_timeout)?;
    write_command(&mut reader, &command)?;
    let body = read_result_body(&mut reader, "CLEARED")?;
    let Some(cleared) = body.get("cleared").and_then(Value::as_u64) else {
        return Err(NotifError::Failed(
            "手机配套软件返回的清除结果格式不正确".to_owned(),
        ));
    };
    let Some(skipped) = body.get("skipped").and_then(Value::as_array) else {
        return Err(NotifError::Failed(
            "手机配套软件返回的清除结果格式不正确".to_owned(),
        ));
    };
    Ok(json!({"cleared": cleared, "skipped": skipped}))
}

/// Connects and authenticates the `notif` channel; returns the buffered reader
/// whose underlying stream is used for writes as well.
fn open_channel(
    address: SocketAddr,
    key: &[u8],
    connect_timeout: Duration,
    io_timeout: Duration,
) -> Result<BufReader<TcpStream>, NotifError> {
    if key.is_empty() {
        return Err(NotifError::Failed("缺少手机配套软件配对密钥".to_owned()));
    }
    let stream = TcpStream::connect_timeout(&address, connect_timeout).map_err(|error| {
        if error.kind() == std::io::ErrorKind::ConnectionRefused {
            // 45882 被拒绝而手机本身可达，通常意味着配套软件旧版本没有此服务。
            NotifError::Unsupported
        } else {
            NotifError::Offline(format!("无法连接手机通知服务（{address}）：{error}"))
        }
    })?;
    stream
        .set_read_timeout(Some(io_timeout))
        .map_err(|error| NotifError::Failed(format!("设置读取超时失败：{error}")))?;
    stream
        .set_write_timeout(Some(io_timeout))
        .map_err(|error| NotifError::Failed(format!("设置写入超时失败：{error}")))?;
    let mut reader = BufReader::new(stream);

    let client_nonce = companion::client_nonce();
    write_raw(&mut reader, &format!("YCODE1 {client_nonce}\n"))?;
    let challenge = read_line(&mut reader)?;
    let server_nonce = challenge
        .strip_prefix("CHALLENGE ")
        .filter(|nonce| companion::is_hex(nonce, 32))
        .ok_or_else(|| NotifError::Failed(format!("手机配套软件握手异常：{challenge}")))?
        .to_ascii_lowercase();

    let signed = format!("YCODE1\n{client_nonce}\n{server_nonce}\nnotif");
    let mac = companion::hmac_hex(key, &signed);
    write_raw(&mut reader, &format!("NOTIF {mac}\n"))?;
    let reply = read_line(&mut reader)?;
    match reply.as_str() {
        "OK" => Ok(reader),
        "ERR invalid" => Err(NotifError::Unsupported),
        "ERR unpaired" => Err(NotifError::Denied(
            "手机配套软件尚未配对，请重新安装并完成配对".to_owned(),
        )),
        "ERR denied" => Err(NotifError::Denied(
            "手机配套软件拒绝配对密钥（密钥不匹配，请重新配对）".to_owned(),
        )),
        other => Err(NotifError::Failed(format!("手机配套软件返回异常：{other}"))),
    }
}

fn write_raw(reader: &mut BufReader<TcpStream>, line: &str) -> Result<(), NotifError> {
    let stream = reader.get_mut();
    stream
        .write_all(line.as_bytes())
        .and_then(|()| stream.flush())
        .map_err(|error| NotifError::Failed(format!("发送通知请求失败：{error}")))
}

fn write_command(reader: &mut BufReader<TcpStream>, command: &str) -> Result<(), NotifError> {
    write_raw(reader, &format!("{command}\n"))
}

fn read_line(reader: &mut BufReader<TcpStream>) -> Result<String, NotifError> {
    let mut line = String::new();
    let bytes = reader
        .read_line(&mut line)
        .map_err(|error| NotifError::Failed(format!("读取手机通知回复失败：{error}")))?;
    if bytes == 0 {
        return Err(NotifError::Failed("手机配套软件断开连接".to_owned()));
    }
    if bytes > MAX_LINE_BYTES {
        return Err(NotifError::Failed("手机配套软件回复过长".to_owned()));
    }
    Ok(line.trim_end_matches(['\r', '\n']).to_owned())
}

/// Reads the `TAG <bytes>` header plus JSON body, mapping phone error lines.
fn read_result_body(reader: &mut BufReader<TcpStream>, tag: &str) -> Result<Value, NotifError> {
    let header = read_line(reader)?;
    if let Some(error) = header.strip_prefix("ERR ") {
        return Err(command_error(error.trim()));
    }
    let Some(length) = header
        .strip_prefix(tag)
        .and_then(|rest| rest.strip_prefix(' '))
        .and_then(|rest| rest.trim().parse::<usize>().ok())
    else {
        return Err(NotifError::Failed(format!(
            "手机配套软件返回异常：{header}"
        )));
    };
    if length > MAX_BODY_BYTES {
        return Err(NotifError::Failed(
            "手机配套软件返回的通知数据过大".to_owned(),
        ));
    }
    let mut bytes = vec![0_u8; length];
    reader
        .read_exact(&mut bytes)
        .map_err(|error| NotifError::Failed(format!("读取手机通知数据失败：{error}")))?;
    let text = String::from_utf8(bytes)
        .map_err(|_| NotifError::Failed("手机返回的通知数据不是有效的 UTF-8".to_owned()))?;
    serde_json::from_str(&text)
        .map_err(|error| NotifError::Failed(format!("手机返回的通知数据不是有效的 JSON：{error}")))
}

fn command_error(code: &str) -> NotifError {
    match code {
        "invalid" => NotifError::Unsupported,
        "unpaired" => NotifError::Denied(
            "手机配套软件尚未配对，请重新安装并完成配对".to_owned(),
        ),
        "denied" => NotifError::Denied(
            "手机配套软件拒绝配对密钥（密钥不匹配，请重新配对）".to_owned(),
        ),
        "no_listener" => NotifError::NoListener,
        "not_found" => NotifError::NotFound,
        "error" => NotifError::Failed("手机配套软件处理通知请求失败".to_owned()),
        other => NotifError::Failed(format!("手机配套软件返回异常：ERR {other}")),
    }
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

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    use std::thread;

    fn serve_notif_once<F>(key: Vec<u8>, handler: F) -> (SocketAddr, thread::JoinHandle<()>)
    where
        F: FnOnce(&mut BufReader<TcpStream>) + Send + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("addr");
        let handle = thread::spawn(move || {
            let (stream, _) = listener.accept().expect("accept");
            stream
                .set_read_timeout(Some(Duration::from_secs(2)))
                .expect("timeout");
            let mut reader = BufReader::new(stream);
            let mut hello = String::new();
            reader.read_line(&mut hello).expect("hello");
            let client_nonce = hello
                .trim()
                .strip_prefix("YCODE1 ")
                .expect("protocol")
                .to_owned();
            assert!(companion::is_hex(&client_nonce, 32));
            let server_nonce = "0123456789abcdef0123456789abcdef";
            reader
                .get_mut()
                .write_all(format!("CHALLENGE {server_nonce}\n").as_bytes())
                .expect("challenge");
            let mut request = String::new();
            reader.read_line(&mut request).expect("request");
            let signed = format!("YCODE1\n{client_nonce}\n{server_nonce}\nnotif");
            assert_eq!(
                request.trim(),
                format!("NOTIF {}", companion::hmac_hex(&key, &signed))
            );
            reader.get_mut().write_all(b"OK\n").expect("ok");
            handler(&mut reader);
        });
        (address, handle)
    }

    fn send_body(reader: &mut BufReader<TcpStream>, tag: &str, value: &Value) {
        let body = value.to_string();
        let header = format!("{tag} {}\n", body.len());
        let stream = reader.get_mut();
        stream.write_all(header.as_bytes()).expect("header");
        stream.write_all(body.as_bytes()).expect("body");
        stream.flush().expect("flush");
    }

    #[test]
    fn list_signs_notif_domain_and_parses_length_prefixed_body() {
        let key = vec![0x5a; 32];
        let notifications = json!([{
            "package": "com.tencent.mm",
            "app_name": "微信",
            "key": "0|com.tencent.mm|1|null|1000",
            "id": 1,
            "title": "张三",
            "text": "你好",
            "sub_text": "",
            "big_text": "",
            "post_time": 1_700_000_000_000_u64,
            "when": 1_700_000_000_000_u64,
            "clearable": true,
        }]);
        let reply = json!({"notifications": notifications});
        let (address, handle) = serve_notif_once(key.clone(), move |reader| {
            let mut command = String::new();
            reader.read_line(&mut command).expect("command");
            assert_eq!(command.trim(), "LIST");
            send_body(reader, "NOTIFS", &reply);
        });
        let result = list_notifications_at(
            address,
            &key,
            Duration::from_secs(2),
            Duration::from_secs(2),
        )
        .expect("list");
        assert_eq!(result, json!({"notifications": notifications}));
        handle.join().expect("server");
    }

    #[test]
    fn clear_encodes_each_scope_as_its_wire_command() {
        let key = vec![0x3c; 32];
        let notification_key = "0|com.tencent.mm|1|中文 key/特殊|1000";
        let cases = [
            (
                NotifClearScope::Key(notification_key.to_owned()),
                format!("CLEAR {}", companion::hex_encode(notification_key.as_bytes())),
            ),
            (
                NotifClearScope::App("com.tencent.mm".to_owned()),
                "CLEARAPP com.tencent.mm".to_owned(),
            ),
            (NotifClearScope::All, "CLEARALL".to_owned()),
        ];
        for (scope, expected_command) in cases {
            let reply = json!({
                "cleared": 1,
                "skipped": [{"key": "k", "package": "com.foo", "reason": "ongoing"}],
            });
            let reply_clone = reply.clone();
            let command_text = expected_command.clone();
            let (address, handle) = serve_notif_once(key.clone(), move |reader| {
                let mut command = String::new();
                reader.read_line(&mut command).expect("command");
                assert_eq!(command.trim(), command_text);
                send_body(reader, "CLEARED", &reply_clone);
            });
            let result = clear_notifications_at(
                address,
                &key,
                &scope,
                Duration::from_secs(2),
                Duration::from_secs(2),
            )
            .expect("clear");
            assert_eq!(result, reply);
            handle.join().expect("server");
        }
    }

    #[test]
    fn list_classifies_phone_error_lines() {
        let cases = [
            ("ERR invalid", NotifError::Unsupported),
            ("ERR no_listener", NotifError::NoListener),
            ("ERR not_found", NotifError::NotFound),
            (
                "ERR unpaired",
                NotifError::Denied("手机配套软件尚未配对，请重新安装并完成配对".to_owned()),
            ),
            (
                "ERR denied",
                NotifError::Denied("手机配套软件拒绝配对密钥（密钥不匹配，请重新配对）".to_owned()),
            ),
            (
                "ERR error",
                NotifError::Failed("手机配套软件处理通知请求失败".to_owned()),
            ),
        ];
        for (line, expected) in cases {
            let key = vec![0x11; 32];
            let wire = line.to_owned();
            let (address, handle) = serve_notif_once(key.clone(), move |reader| {
                let mut command = String::new();
                reader.read_line(&mut command).expect("command");
                reader
                    .get_mut()
                    .write_all(format!("{wire}\n").as_bytes())
                    .expect("reply");
            });
            let error = list_notifications_at(
                address,
                &key,
                Duration::from_secs(2),
                Duration::from_secs(2),
            )
            .expect_err("error reply");
            assert_eq!(error, expected, "line {line}");
            handle.join().expect("server");
        }
    }

    #[test]
    fn clear_key_not_found_and_malformed_bodies_are_classified() {
        let key = vec![0x22; 32];
        let (address, handle) = serve_notif_once(key.clone(), |reader| {
            let mut command = String::new();
            reader.read_line(&mut command).expect("command");
            reader.get_mut().write_all(b"ERR not_found\n").expect("reply");
        });
        assert_eq!(
            clear_notifications_at(
                address,
                &key,
                &NotifClearScope::Key("missing".to_owned()),
                Duration::from_secs(2),
                Duration::from_secs(2),
            ),
            Err(NotifError::NotFound)
        );
        handle.join().expect("server");

        for body in [&b"not json"[..], &b"{}"[..], &b"{\"notifications\":1}"[..]] {
            let (address, handle) = serve_notif_once(key.clone(), move |reader| {
                let mut command = String::new();
                reader.read_line(&mut command).expect("command");
                let header = format!("NOTIFS {}\n", body.len());
                let stream = reader.get_mut();
                stream.write_all(header.as_bytes()).expect("header");
                stream.write_all(body).expect("body");
                stream.flush().expect("flush");
            });
            let error = list_notifications_at(
                address,
                &key,
                Duration::from_secs(2),
                Duration::from_secs(2),
            )
            .expect_err("malformed body");
            assert!(matches!(error, NotifError::Failed(_)), "{error:?}");
            handle.join().expect("server");
        }

        let (address, handle) = serve_notif_once(key.clone(), |reader| {
            let mut command = String::new();
            reader.read_line(&mut command).expect("command");
            reader
                .get_mut()
                .write_all(b"NOTIFS 999999999\n")
                .expect("huge header");
        });
        assert!(matches!(
            list_notifications_at(
                address,
                &key,
                Duration::from_secs(2),
                Duration::from_secs(2),
            ),
            Err(NotifError::Failed(_))
        ));
        handle.join().expect("server");
    }

    #[test]
    fn handshake_and_transport_failures_map_to_expected_variants() {
        let key = vec![0x33; 32];
        for (reply, expected) in [
            ("ERR invalid", NotifError::Unsupported),
            (
                "ERR unpaired",
                NotifError::Denied("手机配套软件尚未配对，请重新安装并完成配对".to_owned()),
            ),
            (
                "ERR denied",
                NotifError::Denied("手机配套软件拒绝配对密钥（密钥不匹配，请重新配对）".to_owned()),
            ),
        ] {
            let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
            let address = listener.local_addr().expect("addr");
            let handle = thread::spawn(move || {
                let (stream, _) = listener.accept().expect("accept");
                let mut reader = BufReader::new(stream);
                let mut hello = String::new();
                reader.read_line(&mut hello).expect("hello");
                reader
                    .get_mut()
                    .write_all(b"CHALLENGE 0123456789abcdef0123456789abcdef\n")
                    .expect("challenge");
                let mut request = String::new();
                reader.read_line(&mut request).expect("request");
                reader
                    .get_mut()
                    .write_all(format!("{reply}\n").as_bytes())
                    .expect("reply");
            });
            let error = list_notifications_at(
                address,
                &key,
                Duration::from_secs(2),
                Duration::from_secs(2),
            )
            .expect_err("handshake error");
            assert_eq!(error, expected);
            handle.join().expect("server");
        }

        // 端口无监听者（旧版配套软件）：系统明确拒绝连接时按不支持处理，
        // Windows 上本地端口探测可能先超时，此时按不可达处理。
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind");
        let address = listener.local_addr().expect("addr");
        drop(listener);
        assert!(matches!(
            list_notifications_at(
                address,
                &key,
                Duration::from_secs(5),
                Duration::from_secs(2),
            ),
            Err(NotifError::Unsupported | NotifError::Offline(_))
        ));

        // 连接超时归类为不可达（Offline），不误报版本过旧。
        let unreachable = SocketAddr::from(([10, 255, 255, 1], NOTIF_PORT));
        assert!(matches!(
            list_notifications_at(
                unreachable,
                &key,
                Duration::from_millis(200),
                Duration::from_millis(200),
            ),
            Err(NotifError::Offline(_))
        ));

        assert_eq!(
            list_notifications_at(
                SocketAddr::from(([127, 0, 0, 1], NOTIF_PORT)),
                &[],
                Duration::from_secs(2),
                Duration::from_secs(2),
            ),
            Err(NotifError::Failed("缺少手机配套软件配对密钥".to_owned()))
        );
    }

    #[test]
    fn invalid_clear_inputs_are_rejected_before_connecting() {
        let unreachable = SocketAddr::from(([127, 0, 0, 1], 1));
        assert!(matches!(
            clear_notifications_at(
                unreachable,
                &[0x44; 32],
                &NotifClearScope::Key(String::new()),
                Duration::from_millis(200),
                Duration::from_millis(200),
            ),
            Err(NotifError::Failed(_))
        ));
        assert!(matches!(
            clear_notifications_at(
                unreachable,
                &[0x44; 32],
                &NotifClearScope::App("bad package".to_owned()),
                Duration::from_millis(200),
                Duration::from_millis(200),
            ),
            Err(NotifError::Failed(_))
        ));
    }
}
