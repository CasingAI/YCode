package com.ycode.phonekeeper;
import android.content.Context;
import android.content.SharedPreferences;
import android.util.Log;
import java.io.ByteArrayOutputStream;
import java.io.DataOutputStream;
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
import java.util.Locale;
import java.util.concurrent.BlockingQueue;
import java.util.concurrent.LinkedBlockingQueue;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;

/**
 * 局域网采集推流服务（45880）：配对密钥认证后按请求参数采集并编码屏幕，
 * 先回复一行 META，再连续发送 [u32 长度][flags][u64 pts_us][Annex-B 数据] 帧包；
 * 同一连接上可接收 KEYFRAME 行请求立即生成关键帧。
 */
final class CaptureStreamServer {
  static final int PORT = 45880;
  private static final String TAG = "YCodeCaptureServer";
  private static final int MAX_LINE = 512;
  private static final int MAX_PACKET = 8 * 1024 * 1024;
  private static final int MAX_QUEUED = 180;

  private final KeepAwakeService service;
  private final ScreenCaptureEngine engine;
  private final SecureRandom random = new SecureRandom();
  private volatile boolean stopped = false;
  private ServerSocket server;
  private Socket activeSocket;

  CaptureStreamServer(KeepAwakeService service, ScreenCaptureEngine engine) {
    this.service = service;
    this.engine = engine;
  }

  void start() {
    Thread thread = new Thread(new Runnable() {
      @Override public void run() { serve(); }
    }, "ycode-capture-server");
    thread.setDaemon(true);
    thread.start();
  }

  void stop() {
    stopped = true;
    ServerSocket current = server;
    if (current != null) {
      try { current.close(); } catch (Throwable ignored) {}
    }
    synchronized (this) {
      if (activeSocket != null) {
        try { activeSocket.close(); } catch (Throwable ignored) {}
        activeSocket = null;
      }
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
          Thread worker = new Thread(new Runnable() {
            @Override public void run() { handle(client); }
          }, "ycode-capture-client");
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

  private static final class FrameEvent {
    final boolean keyframe;
    final long ptsUs;
    final byte[] data;
    FrameEvent(boolean keyframe, long ptsUs, byte[] data) {
      this.keyframe = keyframe;
      this.ptsUs = ptsUs;
      this.data = data;
    }
  }

  private static final class ReadyEvent {
    final ScreenCaptureEngine.Meta meta;
    ReadyEvent(ScreenCaptureEngine.Meta meta) { this.meta = meta; }
  }

  private static final class ErrorEvent {
    final String message;
    ErrorEvent(String message) { this.message = message; }
  }

  private void handle(Socket socket) {
    ScreenCaptureEngine.Session session = null;
    try {
      socket.setSoTimeout(5000);
      socket.setTcpNoDelay(true);
      InputStream in = socket.getInputStream();
      OutputStream out = socket.getOutputStream();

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
      String[] parts = request.split(" ", 7);
      if (parts.length != 7 || !"STREAM".equals(parts[0]) || !isHex(parts[1], 64)) {
        writeLine(out, "ERR invalid");
        return;
      }
      String macHex = parts[1].toLowerCase(Locale.US);
      int width;
      int height;
      int bitrateBps;
      int fps;
      try {
        width = Integer.parseInt(parts[2]);
        height = Integer.parseInt(parts[3]);
        bitrateBps = Integer.parseInt(parts[4]);
        fps = Integer.parseInt(parts[5]);
      } catch (NumberFormatException e) {
        writeLine(out, "ERR invalid");
        return;
      }
      String codec = parts[6].toLowerCase(Locale.US);
      if (!"h264".equals(codec) && !"hevc".equals(codec)) {
        writeLine(out, "ERR invalid");
        return;
      }
      if (!validConfig(width, height, bitrateBps, fps)) {
        writeLine(out, "ERR invalid_params");
        return;
      }
      String keyHex = pairKey();
      if (keyHex == null || !isHex(keyHex, 64)) {
        writeLine(out, "ERR unpaired");
        return;
      }
      String payload = "YCODE1\n" + clientNonce + "\n" + serverNonce + "\nstream\n"
          + width + "x" + height + "x" + bitrateBps + "x" + fps + "x" + codec;
      byte[] expected = hmac(keyHex, payload);
      byte[] actual = hexToBytes(macHex);
      if (actual == null || !MessageDigest.isEqual(expected, actual)) {
        writeLine(out, "ERR denied");
        return;
      }

      // 只允许一路采集流：新连接接管时关闭旧连接。
      synchronized (this) {
        if (activeSocket != null && activeSocket != socket) {
          try { activeSocket.close(); } catch (Throwable ignored) {}
        }
        activeSocket = socket;
      }
      socket.setSoTimeout(0);

      final BlockingQueue<Object> events = new LinkedBlockingQueue<Object>(MAX_QUEUED);
      ScreenCaptureEngine.Config config =
          new ScreenCaptureEngine.Config(width, height, bitrateBps, fps, codec);
      ScreenCaptureEngine.Listener listener = new ScreenCaptureEngine.Listener() {
        @Override public void onReady(ScreenCaptureEngine.Meta meta) {
          events.offer(new ReadyEvent(meta));
        }
        @Override public void onFrame(boolean keyframe, long ptsUs, byte[] annexB) {
          FrameEvent frame = new FrameEvent(keyframe, ptsUs, annexB);
          if (!events.offer(frame)) {
            if (keyframe) {
              // 关键帧不能丢：丢弃一个最旧的帧腾位置。
              events.poll();
              events.offer(frame);
            }
          }
        }
        @Override public void onError(String message) {
          events.offer(new ErrorEvent(message));
        }
      };

      try {
        // 远程建立预览流前先退出屏保，避免预览停留在屏保画面。
        service.dismissScreensaverForRemote(250);
        session = engine.start(config, listener);
      } catch (Throwable t) {
        Log.e(TAG, "start capture failed", t);
        writeLine(out, "ERR " + sanitize(t.getMessage() == null ? "capture_failed" : t.getMessage()));
        return;
      }
      Object ready = events.poll(5000, TimeUnit.MILLISECONDS);
      if (ready instanceof ErrorEvent) {
        writeLine(out, "ERR " + sanitize(((ErrorEvent) ready).message));
        return;
      }
      if (!(ready instanceof ReadyEvent)) {
        writeLine(out, "ERR encoder_timeout");
        return;
      }
      ScreenCaptureEngine.Meta meta = ((ReadyEvent) ready).meta;

      final AtomicBoolean closed = new AtomicBoolean(false);
      final AtomicBoolean keyReaderStop = new AtomicBoolean(false);
      final ScreenCaptureEngine.Session activeSession = session;
      Thread keyReader = new Thread(new Runnable() {
        @Override public void run() {
          try {
            while (!keyReaderStop.get() && !closed.get()) {
              String line = readLineLong(in);
              if (line == null) break;
              if ("KEYFRAME".equals(line.trim())) {
                engine.requestKeyframe(activeSession);
              }
            }
          } catch (Throwable ignored) {
          } finally {
            if (!closed.get()) {
              closed.set(true);
              try { socket.close(); } catch (Throwable ignored) {}
            }
          }
        }
      }, "ycode-capture-keys");
      keyReader.setDaemon(true);
      keyReader.start();

      writeLine(out, "META " + meta.width + " " + meta.height + " " + meta.codec + " "
          + meta.fps + " " + meta.bitrateBps);
      DataOutputStream dataOut = new DataOutputStream(out);
      boolean streamStarted = false;
      while (!closed.get() && !stopped) {
        Object event = events.poll(500, TimeUnit.MILLISECONDS);
        if (event == null) continue;
        if (event instanceof ErrorEvent) {
          break;
        }
        if (event instanceof FrameEvent) {
          FrameEvent frame = (FrameEvent) event;
          if (!streamStarted && !frame.keyframe) continue;
          streamStarted = true;
          if (frame.data.length <= 0 || frame.data.length > MAX_PACKET) continue;
          try {
            dataOut.writeInt(frame.data.length);
            dataOut.writeByte(frame.keyframe ? 1 : 0);
            dataOut.writeLong(frame.ptsUs);
            dataOut.write(frame.data);
            dataOut.flush();
          } catch (IOException e) {
            break;
          }
        }
      }
      closed.set(true);
      keyReaderStop.set(true);
      try { socket.close(); } catch (Throwable ignored) {}
    } catch (Throwable t) {
      Log.e(TAG, "client error", t);
    } finally {
      try { socket.close(); } catch (Throwable ignored) {}
      synchronized (this) {
        if (activeSocket == socket) activeSocket = null;
      }
      if (session != null) {
        engine.stopSession(session);
      }
    }
  }

  private static boolean validConfig(int width, int height, int bitrateBps, int fps) {
    if (width < 240 || width > 2400 || height < 240 || height > 3200) return false;
    if ((width & 1) != 0 || (height & 1) != 0) return false;
    if ((long) width * height > 4_000_000L) return false;
    if (bitrateBps < 200_000 || bitrateBps > 20_000_000) return false;
    if (fps < 1 || fps > 60) return false;
    return true;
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

  private static String readLineLong(InputStream in) throws IOException {
    ByteArrayOutputStream buffer = new ByteArrayOutputStream();
    while (true) {
      int b = in.read();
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
