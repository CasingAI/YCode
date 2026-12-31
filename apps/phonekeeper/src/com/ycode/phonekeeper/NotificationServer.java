package com.ycode.phonekeeper;
import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;
import java.io.BufferedOutputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.SocketTimeoutException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONObject;

/**
 * 通知服务（45882）：配对密钥挑战应答（YCODE1 / CHALLENGE / NOTIF）后，同一
 * 连接上按行发送 LIST、CLEAR、CLEARAPP、CLEARALL 命令，供 AI 按需读取与清除
 * 当前通知。列表与清除结果用「一行头 + 定长 UTF-8 JSON 体」回复，避开单行
 * 长度上限；通知使用权未授予（监听未连接）时回复 ERR no_listener。
 *
 * 与 45881 原始画面服务一样是持久多命令连接、逐命令回复；与 45879 的一次性
 * 命令连接（设置读取走单行 SETTINGS hex）区分开，因为通知列表体积不可控。
 */
final class NotificationServer {
  static final int PORT = 45882;
  private static final String TAG = "YCodeNotifServer";
  private static final int MAX_LINE = 4096;
  /** 清除命令里 key_hex 还原后的最大字符数，防止异常超长输入。 */
  private static final int MAX_KEY_CHARS = 512;

  private final KeepAwakeService service;
  private final SecureRandom random = new SecureRandom();
  private final Object socketsLock = new Object();
  private final Set<Socket> sockets = new HashSet<Socket>();
  private volatile boolean stopped = false;
  private ServerSocket server;

  NotificationServer(KeepAwakeService service) {
    this.service = service;
  }

  void start() {
    Thread thread = new Thread(new Runnable() {
      @Override public void run() { serve(); }
    }, "ycode-notif-server");
    thread.setDaemon(true);
    thread.start();
  }

  void stop() {
    stopped = true;
    ServerSocket current = server;
    if (current != null) {
      try { current.close(); } catch (Throwable ignored) {}
    }
    synchronized (socketsLock) {
      for (Socket socket : sockets) {
        try { socket.close(); } catch (Throwable ignored) {}
      }
      sockets.clear();
    }
  }

  private void serve() {
    while (!stopped) {
      try {
        ServerSocket candidate = new ServerSocket();
        candidate.setReuseAddress(true);
        candidate.bind(new InetSocketAddress(PORT));
        server = candidate;
        Log.i(TAG, "listening on " + PORT);
        while (!stopped) {
          final Socket client = candidate.accept();
          synchronized (socketsLock) { sockets.add(client); }
          Thread worker = new Thread(new Runnable() {
            @Override public void run() { handle(client); }
          }, "ycode-notif-client");
          worker.setDaemon(true);
          worker.start();
        }
      } catch (Throwable t) {
        if (!stopped) {
          Log.e(TAG, "serve error", t);
          try { Thread.sleep(1000); } catch (InterruptedException ignored) { break; }
        }
      }
    }
  }

  private void handle(Socket socket) {
    try {
      socket.setSoTimeout(5000);
      socket.setTcpNoDelay(true);
      InputStream in = socket.getInputStream();
      OutputStream out = new BufferedOutputStream(socket.getOutputStream(), 64 * 1024);

      String hello = readLine(in);
      if (hello == null) return;
      String[] first = hello.split(" ");
      if (first.length != 2 || !"YCODE1".equals(first[0]) || !isHex(first[1], 32)) {
        writeLine(out, "ERR invalid");
        return;
      }
      String clientNonce = first[1].toLowerCase(Locale.US);
      byte[] serverNonceBytes = new byte[16];
      random.nextBytes(serverNonceBytes);
      String serverNonce = hex(serverNonceBytes);
      writeLine(out, "CHALLENGE " + serverNonce);

      String request = readLine(in);
      if (request == null) return;
      String[] parts = request.split(" ");
      if (parts.length != 2 || !"NOTIF".equals(parts[0]) || !isHex(parts[1], 64)) {
        writeLine(out, "ERR invalid");
        return;
      }
      String keyHex = pairKey();
      if (keyHex == null || !isHex(keyHex, 64)) {
        writeLine(out, "ERR unpaired");
        return;
      }
      String payload = "YCODE1\n" + clientNonce + "\n" + serverNonce + "\nnotif";
      byte[] expected = hmac(keyHex, payload);
      byte[] actual = hexToBytes(parts[1].toLowerCase(Locale.US));
      if (actual == null || !MessageDigest.isEqual(expected, actual)) {
        writeLine(out, "ERR denied");
        return;
      }
      writeLine(out, "OK");
      socket.setSoTimeout(0);

      while (!stopped && !socket.isClosed()) {
        String line = readLine(in);
        if (line == null) break;
        String[] cmd = line.trim().split("\\s+");
        if (cmd.length == 0 || cmd[0].isEmpty()) continue;
        if ("LIST".equals(cmd[0])) {
          if (cmd.length != 1) {
            writeLine(out, "ERR invalid");
            continue;
          }
          NotifListenerService listener = NotifListenerService.connected();
          if (listener == null) {
            writeLine(out, "ERR no_listener");
            continue;
          }
          try {
            sendBody(out, "NOTIFS", listener.snapshotJson().toString());
          } catch (Throwable t) {
            Log.e(TAG, "list error", t);
            writeLine(out, "ERR error");
          }
        } else if ("CLEAR".equals(cmd[0])) {
          // 清除单条：key 以十六进制编码传输，因为通知 key 内可能含任意字符。
          if (cmd.length != 2) {
            writeLine(out, "ERR invalid");
            continue;
          }
          byte[] keyBytes = hexToBytes(cmd[1]);
          String key = keyBytes == null ? null : new String(keyBytes, StandardCharsets.UTF_8);
          if (key == null || key.isEmpty() || key.length() > MAX_KEY_CHARS) {
            writeLine(out, "ERR invalid");
            continue;
          }
          NotifListenerService listener = NotifListenerService.connected();
          if (listener == null) {
            writeLine(out, "ERR no_listener");
            continue;
          }
          try {
            JSONObject result = listener.clearByKey(key);
            if (result == null) {
              writeLine(out, "ERR not_found");
              continue;
            }
            sendBody(out, "CLEARED", result.toString());
          } catch (Throwable t) {
            Log.e(TAG, "clear error", t);
            writeLine(out, "ERR error");
          }
        } else if ("CLEARAPP".equals(cmd[0])) {
          if (cmd.length != 2 || !cmd[1].matches("[A-Za-z][A-Za-z0-9_.]{0,254}")) {
            writeLine(out, "ERR invalid");
            continue;
          }
          NotifListenerService listener = NotifListenerService.connected();
          if (listener == null) {
            writeLine(out, "ERR no_listener");
            continue;
          }
          try {
            sendBody(out, "CLEARED", listener.clearByPackage(cmd[1]).toString());
          } catch (Throwable t) {
            Log.e(TAG, "clear app error", t);
            writeLine(out, "ERR error");
          }
        } else if ("CLEARALL".equals(cmd[0])) {
          if (cmd.length != 1) {
            writeLine(out, "ERR invalid");
            continue;
          }
          NotifListenerService listener = NotifListenerService.connected();
          if (listener == null) {
            writeLine(out, "ERR no_listener");
            continue;
          }
          try {
            sendBody(out, "CLEARED", listener.clearAll().toString());
          } catch (Throwable t) {
            Log.e(TAG, "clear all error", t);
            writeLine(out, "ERR error");
          }
        } else {
          writeLine(out, "ERR invalid");
        }
      }
    } catch (Throwable t) {
      if (!stopped) Log.e(TAG, "client error", t);
    } finally {
      synchronized (socketsLock) { sockets.remove(socket); }
      try { socket.close(); } catch (Throwable ignored) {}
    }
  }

  /** 一行头（NOTIFS/CLEARED + 字节数）紧跟定长 UTF-8 JSON 体。 */
  private static void sendBody(OutputStream out, String tag, String json) throws IOException {
    byte[] body = json.getBytes(StandardCharsets.UTF_8);
    writeLine(out, tag + " " + body.length);
    out.write(body);
    out.flush();
  }

  private String pairKey() {
    SharedPreferences prefs = service.getSharedPreferences(CompanionServer.PAIR_PREF, Context.MODE_PRIVATE);
    String value = prefs.getString(CompanionServer.PAIR_KEY, "");
    if (value == null) return null;
    return value.trim().toLowerCase(Locale.US);
  }

  private static byte[] hmac(String keyHex, String payload) throws Exception {
    byte[] key = hexToBytes(keyHex);
    Mac mac = Mac.getInstance("HmacSHA256");
    mac.init(new SecretKeySpec(key, "HmacSHA256"));
    return mac.doFinal(payload.getBytes(StandardCharsets.UTF_8));
  }

  private static String readLine(InputStream in) throws IOException {
    ByteArrayOutputStream buffer = new ByteArrayOutputStream();
    while (true) {
      int b;
      try {
        b = in.read();
      } catch (SocketTimeoutException e) {
        return null;
      }
      if (b < 0) return null;
      if (b == '\n') break;
      if (b == '\r') continue;
      if (buffer.size() >= MAX_LINE) return null;
      buffer.write(b);
    }
    return new String(buffer.toByteArray(), StandardCharsets.UTF_8);
  }

  private static void writeLine(OutputStream out, String line) throws IOException {
    out.write((line + "\n").getBytes(StandardCharsets.UTF_8));
    out.flush();
  }

  private static boolean isHex(String value, int length) {
    if (value == null || value.length() != length) return false;
    for (int i = 0; i < value.length(); i++) {
      char c = value.charAt(i);
      boolean hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
      if (!hex) return false;
    }
    return true;
  }

  private static String hex(byte[] bytes) {
    StringBuilder sb = new StringBuilder(bytes.length * 2);
    for (byte b : bytes) sb.append(String.format(Locale.US, "%02x", b & 0xff));
    return sb.toString();
  }

  private static byte[] hexToBytes(String value) {
    if (value == null || (value.length() & 1) != 0) return null;
    byte[] out = new byte[value.length() / 2];
    for (int i = 0; i < out.length; i++) {
      int hi = Character.digit(value.charAt(i * 2), 16);
      int lo = Character.digit(value.charAt(i * 2 + 1), 16);
      if (hi < 0 || lo < 0) return null;
      out[i] = (byte) ((hi << 4) | lo);
    }
    return out;
  }
}
