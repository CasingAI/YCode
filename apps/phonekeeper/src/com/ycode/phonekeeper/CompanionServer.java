package com.ycode.phonekeeper;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.util.Log;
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
import java.util.Locale;
import javax.crypto.Mac;
import javax.crypto.spec.SecretKeySpec;
import org.json.JSONObject;

/**
 * 局域网受控服务：只接受用配对密钥签名的 WAKE、LAUNCH、GETSETTINGS、SETSETTINGS 与 AI 请求，
 * 不提供 shell 或通用命令。每条连接只处理一条命令。
 */
final class CompanionServer {
  static final int PORT = 45879;
  static final String PAIR_PREF = "ycode_phonekeeper";
  static final String PAIR_KEY = "pair_key";
  private static final String TAG = "YCodeCompanion";
  private static final int MAX_LINE = 4096;

  private final KeepAwakeService service;
  private final SecureRandom random = new SecureRandom();
  private volatile boolean stopped = false;
  private ServerSocket server;

  CompanionServer(KeepAwakeService service) {
    this.service = service;
  }

  void start() {
    Thread thread = new Thread(new Runnable() {
      @Override public void run() { serve(); }
    }, "ycode-companion");
    thread.setDaemon(true);
    thread.start();
  }

  void stop() {
    stopped = true;
    ServerSocket current = server;
    if (current != null) {
      try { current.close(); } catch (Throwable ignored) {}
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
          }, "ycode-companion-client");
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
      socket.setSoTimeout(4000);
      InputStream in = socket.getInputStream();
      OutputStream out = socket.getOutputStream();

      String hello = readLine(in);
      if (hello == null) return;
      String[] first = hello.split(" ");
      if (first.length != 2 || !"YCODE1".equals(first[0]) || !isHex(first[1], 32)) {
        reply(out, "ERR invalid");
        return;
      }
      String clientNonce = first[1].toLowerCase(Locale.US);
      byte[] serverNonceBytes = new byte[16];
      random.nextBytes(serverNonceBytes);
      String serverNonce = hex(serverNonceBytes);
      writeLine(out, "CHALLENGE " + serverNonce);

      String request = readLine(in);
      if (request == null) return;
      String[] parts = request.split(" ", 3);
      boolean wake = parts.length == 2 && "WAKE".equals(parts[0]) && isHex(parts[1], 64);
      boolean isLaunch = parts.length == 3 && "LAUNCH".equals(parts[0]) && isHex(parts[1], 64);
      boolean isGetSettings = parts.length == 2 && "GETSETTINGS".equals(parts[0]) && isHex(parts[1], 64);
      boolean isSetSettings = parts.length == 3 && "SETSETTINGS".equals(parts[0])
          && isHex(parts[1], 64) && isHexString(parts[2]);
      String[] aiParts = request.split(" ");
      boolean isAi = false;
      boolean aiActive = false;
      long aiTtlMs = 0;
      if (aiParts.length == 4 && "AI".equals(aiParts[0]) && isHex(aiParts[1], 64)
          && ("0".equals(aiParts[2]) || "1".equals(aiParts[2]))
          && aiParts[3].matches("[0-9]{1,6}")) {
        long ttl;
        try {
          ttl = Long.parseLong(aiParts[3]);
        } catch (NumberFormatException e) {
          ttl = -1;
        }
        if (ttl >= 1 && ttl <= AiTakeoverController.TTL_MAX_MS) {
          isAi = true;
          aiActive = "1".equals(aiParts[2]);
          aiTtlMs = ttl;
        }
      }
      if (!wake && !isLaunch && !isGetSettings && !isSetSettings && !isAi) {
        reply(out, "ERR invalid");
        return;
      }
      if (isLaunch && !parts[2].matches("[A-Za-z][A-Za-z0-9_.]{0,254}")) {
        reply(out, "ERR invalid");
        return;
      }
      String macHex = (isAi ? aiParts[1] : parts[1]).toLowerCase(Locale.US);

      String keyHex = pairKey();
      if (keyHex == null || !isHex(keyHex, 64)) {
        reply(out, "ERR unpaired");
        return;
      }
      String signed;
      if (wake) {
        signed = "YCODE1\n" + clientNonce + "\n" + serverNonce + "\nwake";
      } else if (isLaunch) {
        signed = "YCODE1\n" + clientNonce + "\n" + serverNonce + "\nlaunch\n" + parts[2];
      } else if (isGetSettings) {
        signed = "YCODE1\n" + clientNonce + "\n" + serverNonce + "\ngetsettings";
      } else if (isSetSettings) {
        signed = "YCODE1\n" + clientNonce + "\n" + serverNonce + "\nsetsettings\n" + parts[2];
      } else {
        signed = "YCODE1\n" + clientNonce + "\n" + serverNonce + "\nai\n"
            + (aiActive ? "1" : "0") + "\n" + aiTtlMs;
      }
      byte[] expected = hmac(keyHex, signed);
      byte[] actual = hexToBytes(macHex);
      if (actual == null || !MessageDigest.isEqual(expected, actual)) {
        reply(out, "ERR denied");
        return;
      }
      if (wake) {
        if (!service.wakeFromCompanion()) {
          reply(out, "ERR wake_failed");
          return;
        }
        reply(out, "OK");
        return;
      }
      if (isGetSettings) {
        try {
          JSONObject settings = service.settingsStore().read();
          reply(out, "SETTINGS " + hex(settings.toString().getBytes(StandardCharsets.UTF_8)));
        } catch (Throwable t) {
          Log.e(TAG, "get settings error", t);
          reply(out, "ERR error");
        }
        return;
      }
      if (isSetSettings) {
        try {
          byte[] payload = hexToBytes(parts[2]);
          if (payload == null) {
            replySettingsInvalid(out, "设置编码无效：必须是十六进制文本");
            return;
          }
          String json = new String(payload, StandardCharsets.UTF_8);
          JSONObject updated = service.settingsStore().applyPatchJson(json);
          service.notifySettingsChanged();
          reply(out, "SETTINGS " + hex(updated.toString().getBytes(StandardCharsets.UTF_8)));
        } catch (PhoneSettings.SettingsException e) {
          replySettingsInvalid(out, e.getMessage());
        } catch (Throwable t) {
          Log.e(TAG, "set settings error", t);
          reply(out, "ERR error");
        }
        return;
      }
      if (isAi) {
        try {
          service.takeoverController().onAiCommand(aiActive, aiTtlMs);
          reply(out, "OK");
        } catch (Throwable t) {
          Log.e(TAG, "ai command error", t);
          reply(out, "ERR error");
        }
        return;
      }

      String pkg = parts[2];
      PackageManager pm = service.getPackageManager();
      try {
        pm.getPackageInfo(pkg, 0);
      } catch (PackageManager.NameNotFoundException e) {
        reply(out, "ERR not_installed");
        return;
      }
      Intent launch = pm.getLaunchIntentForPackage(pkg);
      if (launch == null) {
        reply(out, "ERR no_launcher");
        return;
      }
      launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_RESET_TASK_IF_NEEDED);
      if (!service.startFromCompanion(launch)) {
        reply(out, "ERR launch_failed");
        return;
      }
      service.onExpectedScreenChange("start-app");
      // 给系统完成 Activity 切换与首帧绘制的时间，避免紧接着的截图仍是旧界面。
      try { Thread.sleep(600); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
      reply(out, "OK");
    } catch (Throwable t) {
      Log.e(TAG, "client error", t);
      try { reply(socket.getOutputStream(), "ERR error"); } catch (Throwable ignored) {}
    } finally {
      try { socket.close(); } catch (Throwable ignored) {}
    }
  }

  private void replySettingsInvalid(OutputStream out, String reason) throws IOException {
    String message = reason == null || reason.isEmpty() ? "设置无效" : reason;
    reply(out, "ERR settings_invalid " + hex(message.getBytes(StandardCharsets.UTF_8)));
  }

  private String pairKey() {
    SharedPreferences prefs = service.getSharedPreferences(PAIR_PREF, android.content.Context.MODE_PRIVATE);
    String value = prefs.getString(PAIR_KEY, "");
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

  private static void reply(OutputStream out, String line) throws IOException {
    writeLine(out, line);
  }

  private static boolean isHex(String value, int length) {
    if (value == null || value.length() != length) return false;
    return isHexString(value);
  }

  private static boolean isHexString(String value) {
    if (value == null || value.isEmpty()) return false;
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
