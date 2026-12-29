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
import java.util.zip.Deflater;

/**
 * 原始画面服务（45881）：与视频编码流完全独立，直接从共享采集核心读取屏幕纹理，
 * 返回手机原生分辨率的原始画面，供 AI 截图与操作观察使用。
 *
 * 协议：配对密钥挑战应答（YCODE1 / CHALLENGE / RAW）后，同一连接上按行发送
 * SIZE、TIME、CAPTURE 命令；CAPTURE 先回复一行 FRAME 头，紧跟 zlib 无损压缩的
 * 紧排 RGBA 字节。1080×2400 原始画面约 10MB，局域网直接发送会非常慢；只做
 * 无损压缩（像素逐字节保持不变），daemon 解压还原后再编码 PNG。
 */
final class RawCaptureServer {
  static final int PORT = 45881;
  private static final String TAG = "YCodeRawCapture";
  private static final int MAX_LINE = 512;
  private static final int MAX_FRAME_BYTES = 64 * 1024 * 1024;

  private final KeepAwakeService service;
  private final ScreenCaptureEngine engine;
  private final SecureRandom random = new SecureRandom();
  private final Object socketsLock = new Object();
  private final Set<Socket> sockets = new HashSet<Socket>();
  private volatile boolean stopped = false;
  private ServerSocket server;

  RawCaptureServer(KeepAwakeService service, ScreenCaptureEngine engine) {
    this.service = service;
    this.engine = engine;
  }

  void start() {
    Thread thread = new Thread(new Runnable() {
      @Override public void run() { serve(); }
    }, "ycode-raw-server");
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
          }, "ycode-raw-client");
          worker.setDaemon(true);
          worker.start();
        }
      } catch (Throwable t) {
        if (!stopped) {
          Log.e(TAG, "serve error", t);
          try { Thread.sleep(1000); } catch (InterruptedException ignored) { break; }
        }
      } finally {
        ServerSocket current = server;
        server = null;
        if (current != null) {
          try { current.close(); } catch (Throwable ignored) {}
        }
      }
    }
  }

  private void handle(Socket socket) {
    try {
      socket.setSoTimeout(5000);
      socket.setTcpNoDelay(true);
      InputStream in = socket.getInputStream();
      // 64KB 缓冲减少小写入，配合 TCP_NODELAY 避免局域网发送被拆成大量小块。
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
      if (parts.length != 2 || !"RAW".equals(parts[0]) || !isHex(parts[1], 64)) {
        writeLine(out, "ERR invalid");
        return;
      }
      String keyHex = pairKey();
      if (keyHex == null || !isHex(keyHex, 64)) {
        writeLine(out, "ERR unpaired");
        return;
      }
      String payload = "YCODE1\n" + clientNonce + "\n" + serverNonce + "\nraw";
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
        if ("SIZE".equals(cmd[0])) {
          int[] size = engine.screenSize();
          writeLine(out, "SIZE " + size[0] + " " + size[1]);
        } else if ("TIME".equals(cmd[0])) {
          writeLine(out, "TIME " + (System.nanoTime() / 1000L));
        } else if ("CAPTURE".equals(cmd[0])) {
          if (cmd.length != 3) {
            writeLine(out, "ERR invalid");
            continue;
          }
          long barrierUs;
          int timeoutMs;
          try {
            barrierUs = Long.parseLong(cmd[1]);
            timeoutMs = Integer.parseInt(cmd[2]);
          } catch (NumberFormatException e) {
            writeLine(out, "ERR invalid");
            continue;
          }
          if (barrierUs < 0 || timeoutMs < 1 || timeoutMs > 15000) {
            writeLine(out, "ERR invalid");
            continue;
          }
          try {
            // 远程取原始画面前先退出屏保，避免把屏保画面当成手机当前界面。
            service.dismissScreensaverForRemote(250);
            ScreenCaptureEngine.RawFrame frame = engine.captureRaw(barrierUs, timeoutMs);
            if (frame.rgba.length > MAX_FRAME_BYTES) {
              writeLine(out, "ERR frame_too_large");
              continue;
            }
            byte[] compressed = compressZlib(frame.rgba);
            writeLine(out, "FRAME " + frame.width + " " + frame.height + " " + frame.tsUs
                + " " + (frame.fresh ? 1 : 0) + " zlib " + compressed.length);
            out.write(compressed);
            out.flush();
          } catch (Throwable t) {
            writeLine(out, "ERR " + sanitize(t.getMessage() == null ? "capture_failed" : t.getMessage()));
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

  /** zlib 无损压缩原始 RGBA：局域网传输体积大幅下降，解压后像素与原始帧完全一致。 */
  private static byte[] compressZlib(byte[] rgba) throws IOException {
    Deflater deflater = new Deflater(Deflater.BEST_SPEED);
    try {
      deflater.setInput(rgba);
      deflater.finish();
      ByteArrayOutputStream compressed =
          new ByteArrayOutputStream(Math.max(64 * 1024, rgba.length / 16));
      byte[] buffer = new byte[64 * 1024];
      while (!deflater.finished()) {
        int count = deflater.deflate(buffer);
        if (count > 0) {
          compressed.write(buffer, 0, count);
        } else if (!deflater.finished()) {
          throw new IOException("deflate stalled");
        }
      }
      return compressed.toByteArray();
    } finally {
      deflater.end();
    }
  }

  private String pairKey() {
    SharedPreferences prefs = service.getSharedPreferences(CompanionServer.PAIR_PREF, Context.MODE_PRIVATE);
    String value = prefs.getString(CompanionServer.PAIR_KEY, "");
    if (value == null) return null;
    return value.trim().toLowerCase(Locale.US);
  }

  private static String sanitize(String message) {
    if (message == null) return "capture_failed";
    String clean = message.replace('\n', ' ').replace('\r', ' ').trim();
    if (clean.length() > 200) clean = clean.substring(0, 200);
    if (clean.isEmpty()) clean = "capture_failed";
    return clean;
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
