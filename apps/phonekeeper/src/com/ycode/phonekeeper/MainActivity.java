package com.ycode.phonekeeper;
import android.Manifest;
import android.app.Activity;
import android.app.AppOpsManager;
import android.app.NotificationManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.PowerManager;
import android.os.Process;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.SeekBar;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;
import java.lang.reflect.Method;
import java.util.Locale;
import org.json.JSONObject;

public class MainActivity extends Activity {
  private static final int BG = Color.rgb(16, 18, 23);
  private static final int CARD = Color.rgb(27, 31, 39);
  private static final int CARD_STROKE = Color.rgb(42, 48, 60);
  private static final int TEXT = Color.rgb(238, 241, 247);
  private static final int MUTED = Color.rgb(143, 152, 166);
  private static final int ACCENT = Color.rgb(92, 156, 255);
  private static final int OK = Color.rgb(112, 219, 160);
  private static final int WARN = Color.rgb(255, 179, 92);

  private PhoneSettings settingsStore;
  private LinearLayout rows;
  private TextView summary;
  private TextView serviceState;
  private TextView pairStateTop;
  private TextView takeoverState;
  private TextView pairingDetail;
  private TextView brightnessPercentText;
  private TextView soundPercentText;
  private Switch dimSwitch;
  private Switch silenceSwitch;
  private SeekBar brightnessBar;
  private SeekBar soundBar;
  private boolean updatingControls = false;
  private boolean dimDragging = false;
  private boolean soundDragging = false;

  private Handler handler = new Handler();
  private Runnable refresher = new Runnable() {
    @Override public void run() {
      refresh();
      handler.postDelayed(this, 1500);
    }
  };

  private int dp(int v) {
    return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
  }

  @Override protected void onCreate(Bundle b) {
    super.onCreate(b);
    settingsStore = new PhoneSettings(this);
    setContentView(buildContent());
    applySettingsToControls(settingsStore.read());
    handlePairIntent(getIntent());
    startKeepAlive();
    if (Build.VERSION.SDK_INT >= 33
        && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 10);
    }
  }

  private View buildContent() {
    ScrollView sv = new ScrollView(this);
    sv.setBackgroundColor(BG);
    sv.setFillViewport(true);
    LinearLayout root = new LinearLayout(this);
    root.setOrientation(LinearLayout.VERTICAL);
    root.setPadding(dp(18), dp(26), dp(18), dp(28));
    sv.addView(root);

    TextView title = new TextView(this);
    title.setText("YCode 互联");
    title.setTextColor(TEXT);
    title.setTextSize(28);
    title.setTypeface(Typeface.DEFAULT_BOLD);
    root.addView(title);

    TextView subtitle = new TextView(this);
    subtitle.setText("电脑互联 · AI 接管设置");
    subtitle.setTextColor(MUTED);
    subtitle.setTextSize(14);
    subtitle.setPadding(0, dp(4), 0, dp(18));
    root.addView(subtitle);

    // 顶部状态卡片：服务、配对与当前 AI 接管状态。
    LinearLayout statusCard = addCard(root);
    statusCard.addView(cardTitle("运行状态"));
    serviceState = statusLine();
    statusCard.addView(serviceState);
    pairStateTop = statusLine();
    statusCard.addView(pairStateTop);
    takeoverState = statusLine();
    statusCard.addView(takeoverState);

    // AI 接管时的行为设置：开关 + 百分比滑块，用户只用图形控件操作。
    LinearLayout settingsCard = addCard(root);
    settingsCard.addView(cardTitle("AI 接管时"));
    settingsCard.addView(body("AI 会话控制手机期间自动调整以下项目，接管结束、超时或服务停止后恢复原样；不影响画面采集和声音采集。", dp(8)));

    dimSwitch = new Switch(this);
    dimSwitch.setText("降低屏幕亮度");
    dimSwitch.setTextColor(TEXT);
    dimSwitch.setTextSize(16);
    dimSwitch.setPadding(0, dp(14), 0, dp(4));
    dimSwitch.setThumbTintList(ColorStateList.valueOf(ACCENT));
    dimSwitch.setTrackTintList(ColorStateList.valueOf(Color.rgb(62, 76, 98)));
    settingsCard.addView(dimSwitch);

    brightnessPercentText = new TextView(this);
    brightnessPercentText.setTextColor(ACCENT);
    brightnessPercentText.setTextSize(14);
    brightnessPercentText.setGravity(Gravity.END);
    settingsCard.addView(brightnessPercentText);

    brightnessBar = seekBar();
    settingsCard.addView(brightnessBar);
    settingsCard.addView(body("0% 为最低亮度；需开启「修改系统设置」权限，未开启时只跳过亮度调整，静音仍生效。", dp(2)));

    View divider = new View(this);
    divider.setBackgroundColor(Color.rgb(46, 52, 64));
    LinearLayout.LayoutParams dividerLp = new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, dp(1));
    dividerLp.topMargin = dp(14);
    dividerLp.bottomMargin = dp(6);
    divider.setLayoutParams(dividerLp);
    settingsCard.addView(divider);

    silenceSwitch = new Switch(this);
    silenceSwitch.setText("静音全部声音");
    silenceSwitch.setTextColor(TEXT);
    silenceSwitch.setTextSize(16);
    silenceSwitch.setPadding(0, dp(8), 0, dp(4));
    silenceSwitch.setThumbTintList(ColorStateList.valueOf(ACCENT));
    silenceSwitch.setTrackTintList(ColorStateList.valueOf(Color.rgb(62, 76, 98)));
    settingsCard.addView(silenceSwitch);

    soundPercentText = new TextView(this);
    soundPercentText.setTextColor(ACCENT);
    soundPercentText.setTextSize(14);
    soundPercentText.setGravity(Gravity.END);
    settingsCard.addView(soundPercentText);

    soundBar = seekBar();
    settingsCard.addView(soundBar);
    settingsCard.addView(body("0% 为静音，包含闹钟；覆盖媒体、铃声、通知、系统与闹钟等所有可控声音通道。静音只改输出音量，不影响画面和声音采集。", dp(2)));

    Button reset = new Button(this);
    reset.setText("恢复默认值");
    reset.setAllCaps(false);
    reset.setTextColor(TEXT);
    reset.setTextSize(14);
    reset.setBackground(rounded(Color.rgb(43, 58, 84), dp(10)));
    LinearLayout.LayoutParams resetLp = new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
    resetLp.topMargin = dp(12);
    reset.setLayoutParams(resetLp);
    reset.setOnClickListener(new View.OnClickListener() {
      @Override public void onClick(View v) { resetDefaults(); }
    });
    settingsCard.addView(reset);

    // 权限清单。
    LinearLayout permissionsCard = addCard(root);
    permissionsCard.addView(cardTitle("权限"));
    summary = body("", dp(6));
    summary.setTextSize(14);
    permissionsCard.addView(summary);
    rows = new LinearLayout(this);
    rows.setOrientation(LinearLayout.VERTICAL);
    LinearLayout.LayoutParams rowsLp = new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
    rowsLp.topMargin = dp(10);
    rows.setLayoutParams(rowsLp);
    permissionsCard.addView(rows);
    permissionsCard.addView(body("未开启的项点右侧按钮前往开启，返回后状态自动刷新。按电源键息屏后保持熄灭，不会被自动点亮；插电且无操作达到系统屏幕超时后进入低亮度屏保（轻触退出，避免 OLED 烧屏）；未插电息屏正常休眠；远程打开投屏或启动应用时才显式唤醒。", dp(12)));

    // 配对信息。
    LinearLayout pairingCard = addCard(root);
    pairingCard.addView(cardTitle("配对"));
    pairingDetail = body("", dp(8));
    pairingCard.addView(pairingDetail);
    pairingCard.addView(body("远程唤醒、启动应用、读写设置与 AI 接管通知都使用配对密钥签名认证；不提供 shell 或任意命令执行，不申请设备管理员，不解除锁屏。", dp(8)));

    return sv;
  }

  private LinearLayout addCard(LinearLayout root) {
    LinearLayout card = new LinearLayout(this);
    card.setOrientation(LinearLayout.VERTICAL);
    card.setPadding(dp(16), dp(15), dp(16), dp(15));
    GradientDrawable bg = new GradientDrawable();
    bg.setColor(CARD);
    bg.setCornerRadius(dp(16));
    bg.setStroke(dp(1), CARD_STROKE);
    card.setBackground(bg);
    LinearLayout.LayoutParams lp = new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
    lp.bottomMargin = dp(14);
    card.setLayoutParams(lp);
    root.addView(card);
    return card;
  }

  private TextView cardTitle(String text) {
    TextView view = new TextView(this);
    view.setText(text);
    view.setTextColor(TEXT);
    view.setTextSize(17);
    view.setTypeface(Typeface.DEFAULT_BOLD);
    return view;
  }

  private TextView statusLine() {
    TextView view = new TextView(this);
    view.setTextSize(14);
    view.setPadding(0, dp(6), 0, 0);
    return view;
  }

  private TextView body(String text, int topPadding) {
    TextView view = new TextView(this);
    view.setText(text);
    view.setTextColor(MUTED);
    view.setTextSize(13);
    view.setLineSpacing(dp(2), 1f);
    view.setPadding(0, topPadding, 0, 0);
    return view;
  }

  private SeekBar seekBar() {
    SeekBar bar = new SeekBar(this);
    bar.setMax(100);
    bar.setProgressTintList(ColorStateList.valueOf(ACCENT));
    bar.setThumbTintList(ColorStateList.valueOf(ACCENT));
    bar.setPadding(0, dp(4), 0, dp(4));
    return bar;
  }

  private GradientDrawable rounded(int color, int radius) {
    GradientDrawable bg = new GradientDrawable();
    bg.setColor(color);
    bg.setCornerRadius(radius);
    return bg;
  }

  private void attachControlListeners() {
    dimSwitch.setOnCheckedChangeListener(new android.widget.CompoundButton.OnCheckedChangeListener() {
      @Override public void onCheckedChanged(android.widget.CompoundButton buttonView, boolean isChecked) {
        if (updatingControls) return;
        saveFullSettings();
      }
    });
    silenceSwitch.setOnCheckedChangeListener(new android.widget.CompoundButton.OnCheckedChangeListener() {
      @Override public void onCheckedChanged(android.widget.CompoundButton buttonView, boolean isChecked) {
        if (updatingControls) return;
        saveFullSettings();
      }
    });
    brightnessBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
      @Override public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
        if (dimDragging || fromUser) brightnessPercentText.setText(progress + "%");
      }
      @Override public void onStartTrackingTouch(SeekBar seekBar) {
        dimDragging = true;
      }
      @Override public void onStopTrackingTouch(SeekBar seekBar) {
        dimDragging = false;
        saveFullSettings();
      }
    });
    soundBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
      @Override public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
        if (soundDragging || fromUser) soundPercentText.setText(progress + "%");
      }
      @Override public void onStartTrackingTouch(SeekBar seekBar) {
        soundDragging = true;
      }
      @Override public void onStopTrackingTouch(SeekBar seekBar) {
        soundDragging = false;
        saveFullSettings();
      }
    });
  }

  private void applySettingsToControls(JSONObject settings) {
    updatingControls = true;
    try {
      if (!dimDragging) {
        int percent = settings.optInt(PhoneSettings.KEY_BRIGHTNESS_PERCENT, 0);
        dimSwitch.setChecked(settings.optBoolean(PhoneSettings.KEY_DIM_SCREEN, true));
        brightnessBar.setProgress(percent);
        brightnessPercentText.setText(percent + "%");
      }
      if (!soundDragging) {
        int percent = settings.optInt(PhoneSettings.KEY_SOUND_VOLUME_PERCENT, 0);
        silenceSwitch.setChecked(settings.optBoolean(PhoneSettings.KEY_SILENCE_SOUNDS, true));
        soundBar.setProgress(percent);
        soundPercentText.setText(percent + "%");
      }
    } finally {
      updatingControls = false;
    }
    if (!dimDragging && !soundDragging) attachControlListeners();
  }

  private void saveFullSettings() {
    JSONObject next = new JSONObject();
    try {
      next.put(PhoneSettings.KEY_DIM_SCREEN, dimSwitch.isChecked());
      next.put(PhoneSettings.KEY_BRIGHTNESS_PERCENT, brightnessBar.getProgress());
      next.put(PhoneSettings.KEY_SILENCE_SOUNDS, silenceSwitch.isChecked());
      next.put(PhoneSettings.KEY_SOUND_VOLUME_PERCENT, soundBar.getProgress());
      settingsStore.update(next);
      brightnessPercentText.setText(brightnessBar.getProgress() + "%");
      soundPercentText.setText(soundBar.getProgress() + "%");
      KeepAwakeService.requestSettingsReconcile();
    } catch (Throwable t) {
      Toast.makeText(this, t.getMessage() == null ? "保存设置失败" : t.getMessage(), Toast.LENGTH_SHORT).show();
      applySettingsToControls(settingsStore.read());
    }
  }

  private void resetDefaults() {
    try {
      JSONObject defaults = settingsStore.resetDefaults();
      dimDragging = false;
      soundDragging = false;
      applySettingsToControls(defaults);
      KeepAwakeService.requestSettingsReconcile();
    } catch (Throwable t) {
      Toast.makeText(this, t.getMessage() == null ? "恢复默认值失败" : t.getMessage(), Toast.LENGTH_SHORT).show();
    }
  }

  @Override protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    setIntent(intent);
    handlePairIntent(intent);
    refresh();
  }

  /** 首次安装时由桌面端经 ADB 传入 64 位十六进制配对密钥；只在格式合法时保存。 */
  private void handlePairIntent(Intent intent) {
    if (intent == null) return;
    String key = intent.getStringExtra(CompanionServer.PAIR_KEY);
    if (key == null) return;
    key = key.trim().toLowerCase(Locale.US);
    if (!key.matches("[0-9a-f]{64}")) return;
    getSharedPreferences(CompanionServer.PAIR_PREF, MODE_PRIVATE)
        .edit()
        .putString(CompanionServer.PAIR_KEY, key)
        .commit();
  }

  private void startKeepAlive() {
    try {
      Intent svc = new Intent(this, KeepAwakeService.class);
      if (Build.VERSION.SDK_INT >= 26) startForegroundService(svc); else startService(svc);
    } catch (Throwable ignored) {}
  }

  @Override protected void onResume() {
    super.onResume();
    handler.post(refresher);
  }

  @Override protected void onPause() {
    handler.removeCallbacks(refresher);
    super.onPause();
  }

  private int checkMiuiOp(int op) {
    try {
      AppOpsManager aom = (AppOpsManager) getSystemService(Context.APP_OPS_SERVICE);
      Method m = AppOpsManager.class.getMethod("checkOpNoThrow", int.class, int.class, String.class);
      Object r = m.invoke(aom, op, Process.myUid(), getPackageName());
      if (r instanceof Integer) return (Integer) r;
    } catch (Throwable ignored) {}
    return -1;
  }

  private boolean isPaired() {
    String pairKey = getSharedPreferences(CompanionServer.PAIR_PREF, MODE_PRIVATE)
        .getString(CompanionServer.PAIR_KEY, "");
    return pairKey != null && pairKey.matches("[0-9a-f]{64}");
  }

  private void addRow(String title, String status, boolean ok, String action, final Runnable onClick) {
    LinearLayout row = new LinearLayout(this);
    row.setOrientation(LinearLayout.HORIZONTAL);
    row.setGravity(Gravity.CENTER_VERTICAL);
    row.setPadding(dp(12), dp(11), dp(8), dp(11));
    LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
    rlp.bottomMargin = dp(8);
    row.setLayoutParams(rlp);
    row.setBackground(rounded(Color.rgb(34, 39, 49), dp(10)));

    LinearLayout left = new LinearLayout(this);
    left.setOrientation(LinearLayout.VERTICAL);
    left.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
    TextView t = new TextView(this);
    t.setText(title);
    t.setTextColor(TEXT);
    t.setTextSize(15);
    left.addView(t);
    TextView s = new TextView(this);
    s.setText(status);
    s.setTextColor(ok ? OK : WARN);
    s.setTextSize(12);
    s.setPadding(0, dp(2), 0, 0);
    left.addView(s);
    row.addView(left);

    if (action != null) {
      Button btn = new Button(this);
      btn.setText(action);
      btn.setTextSize(12);
      btn.setAllCaps(false);
      btn.setTextColor(TEXT);
      btn.setBackground(rounded(ok ? Color.rgb(48, 78, 63) : Color.rgb(48, 82, 144), dp(8)));
      btn.setPadding(dp(10), 0, dp(10), 0);
      btn.setOnClickListener(new View.OnClickListener() {
        @Override public void onClick(View v) { onClick.run(); }
      });
      row.addView(btn);
    }
    rows.addView(row);
  }

  private void refresh() {
    // 外部（AI）修改设置后，在用户没有拖动时刷新图形控件显示。
    applySettingsToControls(settingsStore.read());

    rows.removeAllViews();
    boolean serviceOn = KeepAwakeService.running;
    serviceState.setText(serviceOn ? "● 保活服务运行中" : "○ 保活服务未运行");
    serviceState.setTextColor(serviceOn ? OK : WARN);

    boolean paired = isPaired();
    pairStateTop.setText(paired ? "● 已与电脑配对" : "○ 尚未配对");
    pairStateTop.setTextColor(paired ? OK : WARN);
    pairingDetail.setText(paired
        ? "受控启动应用：已由电脑配对\n配对密钥保存在应用私有空间，升级安装会保留。"
        : "受控启动应用：未配对\n请在电脑端执行安装说明中的配对命令写入 64 位配对密钥。");

    JSONObject settings = settingsStore.read();
    AiTakeoverController.Snapshot snapshot = KeepAwakeService.takeoverSnapshot();
    if (snapshot.active) {
      StringBuilder text = new StringBuilder("● AI 接管中");
      boolean dim = settings.optBoolean(PhoneSettings.KEY_DIM_SCREEN, true);
      boolean silence = settings.optBoolean(PhoneSettings.KEY_SILENCE_SOUNDS, true);
      boolean any = false;
      if (dim) {
        if (!Settings.System.canWrite(this)) {
          text.append(" · 亮度跳过（未开启修改系统设置）");
        } else if (snapshot.brightnessApplied) {
          text.append(" · 亮度 ").append(settings.optInt(PhoneSettings.KEY_BRIGHTNESS_PERCENT, 0)).append("%");
        } else {
          text.append(" · 亮度调整未生效");
        }
        any = true;
      }
      if (silence) {
        if (snapshot.soundApplied) {
          text.append(" · 声音 ").append(settings.optInt(PhoneSettings.KEY_SOUND_VOLUME_PERCENT, 0)).append("%");
        } else {
          text.append(" · 声音调整未生效");
        }
        any = true;
      }
      if (!any) text.append(" · 已关闭自动调整");
      takeoverState.setText(text.toString());
      takeoverState.setTextColor(ACCENT);
    } else if (snapshot.pendingRestore) {
      takeoverState.setText("◐ 正在恢复原亮度与声音…");
      takeoverState.setTextColor(WARN);
    } else {
      takeoverState.setText("○ 当前未处于 AI 接管");
      takeoverState.setTextColor(MUTED);
    }

    final NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
    boolean notif = nm != null && nm.areNotificationsEnabled();
    addRow("通知权限", notif ? "已开启" : "未开启", notif, notif ? null : "去开启", new Runnable() {
      @Override public void run() {
        if (Build.VERSION.SDK_INT >= 33) {
          requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 10);
        } else {
          Intent i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
              .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
          startActivity(i);
        }
      }
    });

    boolean overlay = Settings.canDrawOverlays(this);
    addRow("悬浮窗 / 后台亮屏", overlay ? "已开启" : "未开启", overlay, overlay ? null : "去开启", new Runnable() {
      @Override public void run() {
        Intent i = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getPackageName()));
        startActivity(i);
      }
    });

    PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
    boolean battery = pm.isIgnoringBatteryOptimizations(getPackageName());
    addRow("电池优化白名单", battery ? "已开启（不受限制）" : "未开启", battery, battery ? null : "去开启", new Runnable() {
      @Override public void run() {
        try {
          Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()));
          startActivity(i);
        } catch (Throwable t) {
          startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
        }
      }
    });

    int auto = checkMiuiOp(10008);
    boolean autoOk = auto == 0;
    addRow("小米自启动", auto < 0 ? "请到自启动管理里打开" : (autoOk ? "已开启" : "未开启"), autoOk, autoOk ? null : "去开启", new Runnable() {
      @Override public void run() {
        try {
          ComponentName cn = new ComponentName(
              "com.miui.securitycenter",
              "com.miui.permcenter.autostart.AutoStartManagementActivity");
          Intent i = new Intent();
          i.setComponent(cn);
          startActivity(i);
        } catch (Throwable t) {
          startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName())));
        }
      }
    });

    int bgStart = checkMiuiOp(10021);
    boolean bgOk = bgStart == 0;
    addRow("后台弹出界面", bgStart < 0 ? "请到其他权限里打开" : (bgOk ? "已开启" : "未开启"), bgOk, bgOk ? null : "去开启", new Runnable() {
      @Override public void run() { openMiuiOtherPermissions(); }
    });

    int lockShow = checkMiuiOp(10020);
    boolean lockShowOk = lockShow == 0;
    addRow("锁屏显示", lockShow < 0 ? "请到其他权限里打开" : (lockShowOk ? "已开启" : "未开启"), lockShowOk, lockShowOk ? null : "去开启", new Runnable() {
      @Override public void run() { openMiuiOtherPermissions(); }
    });

    boolean canWrite = Settings.System.canWrite(this);
    addRow(
        "修改系统设置",
        canWrite ? "已开启（AI 接管时可调整亮度）" : "未开启（AI 接管时只跳过亮度，静音仍生效）",
        canWrite,
        canWrite ? null : "去开启",
        new Runnable() {
          @Override public void run() {
            try {
              Intent i = new Intent(Settings.ACTION_MANAGE_WRITE_SETTINGS, Uri.parse("package:" + getPackageName()));
              i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
              startActivity(i);
            } catch (Throwable t) {
              try {
                startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName())));
              } catch (Throwable ignored) {}
            }
          }
        });

    boolean all = notif && overlay && battery && autoOk && bgOk && lockShowOk && canWrite;
    summary.setText(all ? "权限已齐全，电源键正常息屏，插电闲置超时显示屏保" : "还有权限未开启，请逐项开启");
    summary.setTextColor(all ? OK : WARN);
  }

  private void openMiuiOtherPermissions() {
    Intent i = new Intent("miui.intent.action.APP_PERM_EDITOR");
    i.setClassName("com.miui.securitycenter", "com.miui.permcenter.permissions.PermissionsEditorActivity");
    i.putExtra("extra_pkgname", getPackageName());
    try {
      startActivity(i);
    } catch (Throwable t) {
      startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName())));
    }
  }

  @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
    super.onRequestPermissionsResult(requestCode, permissions, results);
    refresh();
  }
}
