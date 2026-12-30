package com.ycode.phonekeeper;

import android.content.ContentResolver;
import android.content.Context;
import android.media.AudioManager;
import android.provider.Settings;
import android.system.Os;
import android.util.Log;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Iterator;
import java.util.List;
import org.json.JSONArray;
import org.json.JSONObject;

/**
 * AI 接管效果唯一所有者：保存原始亮度/音量快照并应用设置，接管结束、到期、服务销毁或重启后恢复。
 *
 * 状态先写入私有目录的 phonekeeper-takeover.json（临时文件替换）再修改系统设置；重复收到
 * 接管开始只续期与重新核对，不覆盖原始快照。亮度需要修改系统设置权限，未授权时只跳过亮度；
 * 声音按系统允许修改的通道逐个应用，系统拒绝的通道直接跳过，恢复只写回实际改过的通道。
 */
final class AiTakeoverController {
  private static final String TAG = "YCodeTakeover";
  private static final String FILE_NAME = "phonekeeper-takeover.json";
  static final long TTL_MAX_MS = 300_000L;

  // 部分通道常量在公开 SDK 中标记为隐藏，按 AudioManager 的稳定整数值列出：
  // 通话 0、系统 1、铃声 2、媒体 3、闹钟 4、通知 5、蓝牙通话 6、系统强制 7、
  // 按键音 8、文字朗读 9、无障碍 10、助手 11。设备不支持的通道在读写时捕获异常并跳过。
  private static final int[] AUDIO_STREAMS = {
      AudioManager.STREAM_VOICE_CALL,
      AudioManager.STREAM_SYSTEM,
      AudioManager.STREAM_RING,
      AudioManager.STREAM_MUSIC,
      AudioManager.STREAM_ALARM,
      AudioManager.STREAM_NOTIFICATION,
      6,
      7,
      AudioManager.STREAM_DTMF,
      9,
      AudioManager.STREAM_ACCESSIBILITY,
      11
  };

  static final class Snapshot {
    static final Snapshot INACTIVE = new Snapshot(false, false, false, false);
    final boolean active;
    final boolean brightnessApplied;
    final boolean soundApplied;
    final boolean pendingRestore;

    Snapshot(boolean active, boolean brightnessApplied, boolean soundApplied, boolean pendingRestore) {
      this.active = active;
      this.brightnessApplied = brightnessApplied;
      this.soundApplied = soundApplied;
      this.pendingRestore = pendingRestore;
    }
  }

  private static final class StreamVolume {
    final int stream;
    final int index;

    StreamVolume(int stream, int index) {
      this.stream = stream;
      this.index = index;
    }
  }

  private static final class State {
    boolean active;
    long expiresAtWallMs;
    boolean brightnessSnapshotValid;
    int originalBrightnessMode;
    int originalBrightness;
    boolean brightnessApplied;
    final List<StreamVolume> soundApplied = new ArrayList<>();
  }

  private final Context context;
  private final PhoneSettings settings;
  private final AudioManager audio;
  private final File file;
  private final State state = new State();

  AiTakeoverController(Context context, PhoneSettings settings) {
    this.context = context.getApplicationContext();
    this.settings = settings;
    this.audio = (AudioManager) this.context.getSystemService(Context.AUDIO_SERVICE);
    this.file = new File(this.context.getFilesDir(), FILE_NAME);
    synchronized (this) {
      loadStateLocked();
    }
  }

  /** 接管命令入口：active=true 表示开始或续期，false 表示结束并恢复。 */
  synchronized void onAiCommand(boolean active, long ttlMs) {
    long now = System.currentTimeMillis();
    if (!active) {
      deactivateLocked();
      return;
    }
    long ttl = Math.max(1L, Math.min(ttlMs, TTL_MAX_MS));
    long expiry = now + ttl;
    if (!state.active) {
      if (hasPendingRestore()) {
        // 上一次恢复因权限被撤销等原因未完成时先尽力恢复；恢复成功会清空旧快照，
        // 未成功则保留旧快照，避免用被改动后的值覆盖原始值。
        restorePendingLocked();
      }
      state.active = true;
      state.expiresAtWallMs = expiry;
      if (!state.brightnessSnapshotValid && !state.brightnessApplied) {
        captureBrightnessSnapshotLocked();
      }
      persistLocked(); // 必须先持久化原始快照与接管状态，再应用效果
      Log.i(TAG, "takeover started, ttl=" + ttl + "ms");
    } else {
      state.expiresAtWallMs = expiry;
      persistLocked();
    }
    reconcileLocked();
  }

  /** 保活循环与设置变更后调用：检查到期、漂移并按当前设置重算效果。 */
  synchronized void reconcile() {
    reconcileLocked();
  }

  /** 保活服务销毁时调用：立即尝试恢复；失败保留待恢复状态供下次启动继续处理。 */
  synchronized void shutdown() {
    deactivateLocked();
  }

  synchronized Snapshot snapshot() {
    return new Snapshot(
        state.active,
        state.brightnessApplied,
        !state.soundApplied.isEmpty(),
        !state.active && hasPendingRestore());
  }

  private void reconcileLocked() {
    long now = System.currentTimeMillis();
    if (state.active && now >= state.expiresAtWallMs) {
      Log.i(TAG, "takeover expired");
      deactivateLocked();
      return;
    }
    if (state.active) {
      JSONObject cfg = settings.read();
      boolean dim = cfg.optBoolean(PhoneSettings.KEY_DIM_SCREEN, true);
      int brightnessPercent = cfg.optInt(PhoneSettings.KEY_BRIGHTNESS_PERCENT, 0);
      boolean silence = cfg.optBoolean(PhoneSettings.KEY_SILENCE_SOUNDS, true);
      int soundPercent = cfg.optInt(PhoneSettings.KEY_SOUND_VOLUME_PERCENT, 0);
      boolean changed = reconcileBrightnessLocked(dim, brightnessPercent);
      changed |= reconcileSoundsLocked(silence, soundPercent);
      if (changed) persistLocked();
    } else if (hasPendingRestore()) {
      restorePendingLocked();
    }
  }

  private void deactivateLocked() {
    if (state.active) Log.i(TAG, "takeover ended");
    state.active = false;
    state.expiresAtWallMs = 0;
    if (state.brightnessApplied) {
      if (restoreBrightnessLocked()) {
        state.brightnessApplied = false;
        state.brightnessSnapshotValid = false;
      }
    } else {
      state.brightnessSnapshotValid = false;
    }
    restoreSoundsLocked();
    persistOrDeleteLocked();
  }

  private void restorePendingLocked() {
    boolean changed = false;
    if (state.brightnessApplied) {
      if (restoreBrightnessLocked()) {
        state.brightnessApplied = false;
        state.brightnessSnapshotValid = false;
        changed = true;
      }
    } else if (state.brightnessSnapshotValid) {
      state.brightnessSnapshotValid = false;
      changed = true;
    }
    if (!state.soundApplied.isEmpty() && restoreSoundsLocked()) {
      changed = true;
    }
    if (changed) {
      persistOrDeleteLocked();
    }
  }

  private boolean hasPendingRestore() {
    return state.brightnessApplied || !state.soundApplied.isEmpty();
  }

  private void captureBrightnessSnapshotLocked() {
    try {
      ContentResolver cr = context.getContentResolver();
      state.originalBrightnessMode = Settings.System.getInt(
          cr,
          Settings.System.SCREEN_BRIGHTNESS_MODE,
          Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL);
      state.originalBrightness = Settings.System.getInt(
          cr,
          Settings.System.SCREEN_BRIGHTNESS,
          128);
      state.brightnessSnapshotValid = true;
    } catch (Throwable t) {
      state.brightnessSnapshotValid = false;
      Log.w(TAG, "capture brightness failed", t);
    }
  }

  private boolean reconcileBrightnessLocked(boolean enabled, int percent) {
    boolean changed = false;
    if (!enabled) {
      if (state.brightnessApplied) {
        if (restoreBrightnessLocked()) {
          state.brightnessApplied = false;
          state.brightnessSnapshotValid = false;
          changed = true;
        }
      } else if (state.brightnessSnapshotValid) {
        state.brightnessSnapshotValid = false;
        changed = true;
      }
      return changed;
    }
    if (!Settings.System.canWrite(context)) {
      // 未授予“修改系统设置”：只跳过亮度，不影响静音；补开授权后下一轮立即补上。
      return changed;
    }
    if (!state.brightnessSnapshotValid) {
      captureBrightnessSnapshotLocked();
      if (!state.brightnessSnapshotValid) return changed;
      changed = true;
    }
    int target = (int) Math.round(percent * 255.0 / 100.0);
    target = Math.max(0, Math.min(255, target));
    ContentResolver cr = context.getContentResolver();
    boolean touched = false;
    try {
      int mode = Settings.System.getInt(
          cr,
          Settings.System.SCREEN_BRIGHTNESS_MODE,
          Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL);
      if (mode != Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL) {
        Settings.System.putInt(
            cr,
            Settings.System.SCREEN_BRIGHTNESS_MODE,
            Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL);
        touched = true;
      }
    } catch (Throwable t) {
      Log.w(TAG, "set brightness mode failed", t);
    }
    try {
      int current = Settings.System.getInt(cr, Settings.System.SCREEN_BRIGHTNESS, -1);
      if (current != target) {
        Settings.System.putInt(cr, Settings.System.SCREEN_BRIGHTNESS, target);
        touched = true;
      }
    } catch (Throwable t) {
      Log.w(TAG, "set brightness failed", t);
    }
    if (touched && !state.brightnessApplied) {
      state.brightnessApplied = true;
      changed = true;
    }
    return changed;
  }

  private boolean restoreBrightnessLocked() {
    if (!state.brightnessSnapshotValid) return true;
    if (!Settings.System.canWrite(context)) return false;
    ContentResolver cr = context.getContentResolver();
    boolean ok = true;
    try {
      // 先写回原亮度值，再恢复原亮度模式，避免原模式为自动时立即被传感器覆盖。
      Settings.System.putInt(cr, Settings.System.SCREEN_BRIGHTNESS, state.originalBrightness);
    } catch (Throwable t) {
      ok = false;
      Log.w(TAG, "restore brightness value failed", t);
    }
    try {
      Settings.System.putInt(
          cr,
          Settings.System.SCREEN_BRIGHTNESS_MODE,
          state.originalBrightnessMode);
    } catch (Throwable t) {
      ok = false;
      Log.w(TAG, "restore brightness mode failed", t);
    }
    return ok;
  }

  private boolean reconcileSoundsLocked(boolean enabled, int percent) {
    boolean changed = false;
    if (!enabled) {
      if (!state.soundApplied.isEmpty() && restoreSoundsLocked()) {
        changed = true;
      }
      return changed;
    }
    if (audio == null) return false;

    List<StreamVolume> newSnapshots = new ArrayList<>();
    for (int stream : AUDIO_STREAMS) {
      int max;
      int current;
      try {
        max = audio.getStreamMaxVolume(stream);
        if (max <= 0) continue;
        current = audio.getStreamVolume(stream);
      } catch (Throwable t) {
        continue;
      }
      int target = streamTarget(percent, max);
      if (findSound(stream) == null && current != target) {
        newSnapshots.add(new StreamVolume(stream, current));
      }
    }
    if (!newSnapshots.isEmpty()) {
      state.soundApplied.addAll(newSnapshots);
      persistLocked(); // 先保存原始音量快照，再逐流应用
      changed = true;
    }

    List<StreamVolume> failedNew = new ArrayList<>();
    for (StreamVolume snapshot : new ArrayList<>(state.soundApplied)) {
      int max;
      try {
        max = audio.getStreamMaxVolume(snapshot.stream);
        if (max <= 0) throw new IllegalArgumentException("no stream");
        int target = streamTarget(percent, max);
        int current = audio.getStreamVolume(snapshot.stream);
        if (current == target) continue;
        audio.setStreamVolume(snapshot.stream, target, 0);
      } catch (Throwable t) {
        if (newSnapshots.contains(snapshot)) {
          failedNew.add(snapshot);
        }
      }
    }
    if (!failedNew.isEmpty()) {
      state.soundApplied.removeAll(failedNew);
      changed = true;
    }
    return changed;
  }

  private boolean restoreSoundsLocked() {
    if (audio == null) return false;
    boolean changed = false;
    Iterator<StreamVolume> iterator = state.soundApplied.iterator();
    while (iterator.hasNext()) {
      StreamVolume snapshot = iterator.next();
      try {
        audio.setStreamVolume(snapshot.stream, snapshot.index, 0);
        iterator.remove();
        changed = true;
      } catch (Throwable t) {
        Log.w(TAG, "restore stream " + snapshot.stream + " failed", t);
      }
    }
    return changed;
  }

  private StreamVolume findSound(int stream) {
    for (StreamVolume snapshot : state.soundApplied) {
      if (snapshot.stream == stream) return snapshot;
    }
    return null;
  }

  private static int streamTarget(int percent, int max) {
    int target = (int) Math.round(percent * (double) max / 100.0);
    return Math.max(0, Math.min(max, target));
  }

  private void persistOrDeleteLocked() {
    if (!state.active && !hasPendingRestore()) {
      state.brightnessSnapshotValid = false;
      //noinspection ResultOfMethodCallIgnored
      file.delete();
      return;
    }
    persistLocked();
  }

  private void persistLocked() {
    JSONObject obj = new JSONObject();
    try {
      obj.put("active", state.active);
      obj.put("expiresAtWallMs", state.expiresAtWallMs);
      obj.put("brightnessSnapshotValid", state.brightnessSnapshotValid);
      obj.put("originalBrightnessMode", state.originalBrightnessMode);
      obj.put("originalBrightness", state.originalBrightness);
      obj.put("brightnessApplied", state.brightnessApplied);
      JSONArray sounds = new JSONArray();
      for (StreamVolume snapshot : state.soundApplied) {
        JSONObject item = new JSONObject();
        item.put("stream", snapshot.stream);
        item.put("index", snapshot.index);
        sounds.put(item);
      }
      obj.put("soundApplied", sounds);
    } catch (Throwable t) {
      Log.e(TAG, "encode takeover state failed", t);
      return;
    }
    File parent = file.getParentFile();
    if (parent != null && !parent.exists()) {
      //noinspection ResultOfMethodCallIgnored
      parent.mkdirs();
    }
    File tmp = new File(parent, FILE_NAME + ".tmp");
    FileOutputStream out = null;
    try {
      out = new FileOutputStream(tmp, false);
      out.write(obj.toString().getBytes(StandardCharsets.UTF_8));
      out.flush();
      try {
        out.getFD().sync();
      } catch (Throwable ignored) {
      }
      out.close();
      out = null;
      boolean moved = false;
      try {
        Os.rename(tmp.getAbsolutePath(), file.getAbsolutePath());
        moved = true;
      } catch (Throwable ignored) {
      }
      if (!moved) {
        if (file.exists()) file.delete();
        moved = tmp.renameTo(file);
      }
      if (!moved) throw new java.io.IOException("无法替换接管状态文件");
    } catch (Throwable t) {
      if (out != null) {
        try { out.close(); } catch (Throwable ignored) {}
      }
      //noinspection ResultOfMethodCallIgnored
      tmp.delete();
      Log.e(TAG, "persist takeover state failed", t);
    }
  }

  private void loadStateLocked() {
    if (!file.isFile()) return;
    try {
      JSONObject obj = new JSONObject(readText(file));
      state.active = obj.optBoolean("active", false);
      state.expiresAtWallMs = obj.optLong("expiresAtWallMs", 0);
      state.brightnessSnapshotValid = obj.optBoolean("brightnessSnapshotValid", false);
      state.originalBrightnessMode = obj.optInt(
          "originalBrightnessMode",
          Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL);
      state.originalBrightness = obj.optInt("originalBrightness", 128);
      state.brightnessApplied = obj.optBoolean("brightnessApplied", false);
      state.soundApplied.clear();
      JSONArray sounds = obj.optJSONArray("soundApplied");
      if (sounds != null) {
        for (int i = 0; i < sounds.length(); i++) {
          JSONObject item = sounds.optJSONObject(i);
          if (item == null) continue;
          if (!item.has("stream") || !item.has("index")) continue;
          state.soundApplied.add(new StreamVolume(
              item.optInt("stream", -1),
              item.optInt("index", 0)));
        }
      }
    } catch (Throwable t) {
      Log.w(TAG, "load takeover state failed", t);
      state.active = false;
      state.expiresAtWallMs = 0;
      state.brightnessSnapshotValid = false;
      state.originalBrightnessMode = Settings.System.SCREEN_BRIGHTNESS_MODE_MANUAL;
      state.originalBrightness = 128;
      state.brightnessApplied = false;
      state.soundApplied.clear();
    }
  }

  private static String readText(File target) throws java.io.IOException {
    FileInputStream in = new FileInputStream(target);
    try {
      ByteArrayOutputStream out = new ByteArrayOutputStream();
      byte[] buffer = new byte[4096];
      int count;
      while ((count = in.read(buffer)) > 0) out.write(buffer, 0, count);
      return new String(out.toByteArray(), StandardCharsets.UTF_8);
    } finally {
      try { in.close(); } catch (Throwable ignored) {}
    }
  }
}
