package com.ycode.phonekeeper;

import android.content.Context;
import android.system.Os;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Set;
import org.json.JSONException;
import org.json.JSONObject;
import org.json.JSONTokener;

/**
 * 手机端设置文件唯一读写入口。
 *
 * 七项固定配置以扁平键名保存在应用私有目录的 JSON 文件中；写入先写临时文件再原子替换。
 * 读取时缺失、损坏、未知键或缺项/类型/范围非法都回退到完整默认配置；外部提交的部分修改
 * 只有全部键与值合法时才整体落盘并返回合并后的完整配置。
 */
final class PhoneSettings {
  static final String FILE_NAME = "phonekeeper-settings.json";
  static final String KEY_DIM_SCREEN = "aiTakeover.dimScreen";
  static final String KEY_BRIGHTNESS_PERCENT = "aiTakeover.screenBrightnessPercent";
  static final String KEY_SILENCE_SOUNDS = "aiTakeover.silenceAllSounds";
  static final String KEY_SOUND_VOLUME_PERCENT = "aiTakeover.soundVolumePercent";
  static final String KEY_SCREENSAVER_ENABLED = "screensaver.enabled";
  static final String KEY_SCREENSAVER_BRIGHTNESS_PERCENT = "screensaver.brightnessPercent";
  static final String KEY_SCREENSAVER_SHOW_HINT = "screensaver.showHint";

  private static final String[] KEYS = {
      KEY_DIM_SCREEN,
      KEY_BRIGHTNESS_PERCENT,
      KEY_SILENCE_SOUNDS,
      KEY_SOUND_VOLUME_PERCENT,
      KEY_SCREENSAVER_ENABLED,
      KEY_SCREENSAVER_BRIGHTNESS_PERCENT,
      KEY_SCREENSAVER_SHOW_HINT
  };
  // 同一进程内 Activity 与 Service 各持一个实例，使用共享锁避免互相覆盖写入。
  private static final Object FILE_LOCK = new Object();

  private final File file;

  PhoneSettings(Context context) {
    this.file = new File(context.getApplicationContext().getFilesDir(), FILE_NAME);
  }

  static final class SettingsException extends Exception {
    SettingsException(String message) {
      super(message);
    }
  }

  static JSONObject defaults() {
    JSONObject obj = new JSONObject();
    try {
      obj.put(KEY_DIM_SCREEN, true);
      obj.put(KEY_BRIGHTNESS_PERCENT, 0);
      obj.put(KEY_SILENCE_SOUNDS, true);
      obj.put(KEY_SOUND_VOLUME_PERCENT, 0);
      obj.put(KEY_SCREENSAVER_ENABLED, true);
      obj.put(KEY_SCREENSAVER_BRIGHTNESS_PERCENT, 6);
      obj.put(KEY_SCREENSAVER_SHOW_HINT, true);
    } catch (JSONException e) {
      throw new IllegalStateException(e);
    }
    return obj;
  }

  JSONObject read() {
    synchronized (FILE_LOCK) {
      return readLocked();
    }
  }

  private JSONObject readLocked() {
    if (!file.isFile()) return defaults();
    try {
      JSONObject parsed = new JSONObject(readText(file));
      validateLocked(parsed, true);
      return copyFull(parsed);
    } catch (Throwable t) {
      return defaults();
    }
  }

  /** 提交部分修改，校验通过后整体写入并返回合并后的完整配置；任何错误都不修改文件。 */
  JSONObject update(JSONObject patch) throws SettingsException {
    synchronized (FILE_LOCK) {
      if (patch == null) throw new SettingsException("设置必须是 JSON 对象");
      validateLocked(patch, false);
      JSONObject merged = copyFull(readLocked());
      try {
        for (String key : KEYS) {
          if (patch.has(key)) merged.put(key, patch.opt(key));
        }
      } catch (JSONException e) {
        throw new SettingsException("设置格式无效：" + e.getMessage());
      }
      validateLocked(merged, true);
      writeLocked(merged);
      return merged;
    }
  }

  /** 解析外部提交的 JSON 文本并提交部分修改；文本必须是 JSON 对象。 */
  JSONObject applyPatchJson(String json) throws SettingsException {
    if (json == null) throw new SettingsException("设置必须是 JSON 对象");
    JSONObject patch;
    try {
      JSONTokener tokener = new JSONTokener(json);
      Object parsed = tokener.nextValue();
      if (!(parsed instanceof JSONObject)) {
        throw new SettingsException("设置必须是 JSON 对象");
      }
      if (tokener.nextClean() != 0) {
        throw new SettingsException("设置不是有效的 JSON 对象：存在多余内容");
      }
      patch = (JSONObject) parsed;
    } catch (SettingsException e) {
      throw e;
    } catch (Throwable t) {
      throw new SettingsException("设置不是有效的 JSON 对象：" + t.getMessage());
    }
    return update(patch);
  }

  private static void validateLocked(JSONObject obj, boolean requireAll) throws SettingsException {
    List<String> errors = new ArrayList<>();
    Set<String> allowed = new LinkedHashSet<>(Arrays.asList(KEYS));
    Iterator<String> keys = obj.keys();
    while (keys.hasNext()) {
      String key = keys.next();
      if (!allowed.contains(key)) {
        errors.add("不支持的设置项：" + key);
      }
    }
    for (String key : KEYS) {
      if (!obj.has(key)) {
        if (requireAll) errors.add("缺少设置项：" + key);
        continue;
      }
      Object value = obj.opt(key);
      if (isBooleanKey(key)) {
        if (!(value instanceof Boolean)) {
          errors.add("设置项 " + key + " 必须是布尔值（true 或 false）");
        }
      } else if (value instanceof Boolean || !(value instanceof Number)
          || value instanceof Double || value instanceof Float) {
        errors.add("设置项 " + key + " 必须是 0 到 100 的整数");
      } else {
        long number = ((Number) value).longValue();
        if (number < 0 || number > 100) {
          errors.add("设置项 " + key + " 必须在 0 到 100 之间（当前 " + number + "）");
        } else if (!(value instanceof Integer || value instanceof Long
            || value instanceof Short || value instanceof Byte)) {
          errors.add("设置项 " + key + " 必须是 0 到 100 的整数");
        }
      }
    }
    if (!errors.isEmpty()) {
      throw new SettingsException(join(errors, "；"));
    }
  }

  private static boolean isBooleanKey(String key) {
    return KEY_DIM_SCREEN.equals(key) || KEY_SILENCE_SOUNDS.equals(key)
        || KEY_SCREENSAVER_ENABLED.equals(key) || KEY_SCREENSAVER_SHOW_HINT.equals(key);
  }

  private static JSONObject copyFull(JSONObject source) {
    JSONObject out = new JSONObject();
    try {
      for (String key : KEYS) {
        out.put(key, source.opt(key));
      }
    } catch (JSONException e) {
      throw new IllegalStateException(e);
    }
    return out;
  }

  private void writeLocked(JSONObject settings) throws SettingsException {
    File parent = file.getParentFile();
    if (parent != null && !parent.exists() && !parent.mkdirs()) {
      throw new SettingsException("无法创建设置目录");
    }
    File tmp = new File(parent, FILE_NAME + ".tmp");
    FileOutputStream out = null;
    try {
      out = new FileOutputStream(tmp, false);
      out.write(settings.toString().getBytes(StandardCharsets.UTF_8));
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
      if (!moved) throw new java.io.IOException("无法替换设置文件");
    } catch (Throwable t) {
      if (out != null) {
        try { out.close(); } catch (Throwable ignored) {}
      }
      //noinspection ResultOfMethodCallIgnored
      tmp.delete();
      throw new SettingsException("保存手机设置失败：" + t.getMessage());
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

  private static String join(List<String> parts, String separator) {
    StringBuilder out = new StringBuilder();
    for (int i = 0; i < parts.size(); i++) {
      if (i > 0) out.append(separator);
      out.append(parts.get(i));
    }
    return out.toString();
  }
}
