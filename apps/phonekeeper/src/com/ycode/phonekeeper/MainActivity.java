package com.ycode.phonekeeper;
import android.Manifest;
import android.app.Activity;
import android.app.AppOpsManager;
import android.app.NotificationManager;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.PowerManager;
import android.os.Process;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.lang.reflect.Method;

public class MainActivity extends Activity {
  private LinearLayout rows;
  private TextView summary;
  private TextView serviceState;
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
    getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON | WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
    ScrollView sv = new ScrollView(this);
    sv.setBackgroundColor(Color.rgb(18, 20, 24));
    LinearLayout root = new LinearLayout(this);
    root.setOrientation(LinearLayout.VERTICAL);
    root.setPadding(dp(20), dp(28), dp(20), dp(24));
    sv.addView(root);

    TextView title = new TextView(this);
    title.setText("YCode 手机唤醒助手");
    title.setTextColor(Color.WHITE);
    title.setTextSize(26);
    title.setGravity(Gravity.CENTER_HORIZONTAL);
    root.addView(title);

    serviceState = new TextView(this);
    serviceState.setTextColor(Color.rgb(120, 220, 160));
    serviceState.setTextSize(14);
    serviceState.setGravity(Gravity.CENTER_HORIZONTAL);
    serviceState.setPadding(0, dp(8), 0, dp(10));
    root.addView(serviceState);

    summary = new TextView(this);
    summary.setTextColor(Color.rgb(220, 220, 220));
    summary.setTextSize(15);
    summary.setGravity(Gravity.CENTER_HORIZONTAL);
    summary.setPadding(0, 0, 0, dp(16));
    root.addView(summary);

    rows = new LinearLayout(this);
    rows.setOrientation(LinearLayout.VERTICAL);
    root.addView(rows);

    TextView note = new TextView(this);
    note.setText("所有权限都可以在这里自动检测；未开启的项点右侧按钮去开启，返回后状态自动刷新。全部开启后，装好这个软件就不需要电脑再用 ADB 唤醒手机：插电息屏会自动进入屏保，轻触一下即可退出（无需解锁）；未插电息屏仍会自动点亮。");
    note.setTextColor(Color.rgb(170, 175, 185));
    note.setTextSize(13);
    note.setPadding(0, dp(18), 0, 0);
    root.addView(note);

    setContentView(sv);

    handlePairIntent(getIntent());
    startKeepAlive();
    if (Build.VERSION.SDK_INT >= 33 && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 10);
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
    key = key.trim().toLowerCase(java.util.Locale.US);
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

  private void addRow(String title, String status, boolean ok, String action, final Runnable onClick) {
    LinearLayout row = new LinearLayout(this);
    row.setOrientation(LinearLayout.HORIZONTAL);
    row.setGravity(Gravity.CENTER_VERTICAL);
    row.setPadding(dp(14), dp(12), dp(10), dp(12));
    LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
    rlp.bottomMargin = dp(8);
    row.setLayoutParams(rlp);
    row.setBackgroundColor(Color.rgb(32, 35, 42));

    LinearLayout left = new LinearLayout(this);
    left.setOrientation(LinearLayout.VERTICAL);
    left.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
    TextView t = new TextView(this);
    t.setText(title);
    t.setTextColor(Color.WHITE);
    t.setTextSize(16);
    left.addView(t);
    TextView s = new TextView(this);
    s.setText(status);
    s.setTextColor(ok ? Color.rgb(110, 220, 150) : Color.rgb(255, 180, 90));
    s.setTextSize(13);
    s.setPadding(0, dp(2), 0, 0);
    left.addView(s);
    row.addView(left);

    if (action != null) {
      Button btn = new Button(this);
      btn.setText(action);
      btn.setTextSize(13);
      btn.setAllCaps(false);
      btn.setTextColor(Color.WHITE);
      btn.setBackgroundColor(ok ? Color.rgb(55, 80, 65) : Color.rgb(55, 95, 175));
      btn.setPadding(dp(12), 0, dp(12), 0);
      btn.setOnClickListener(new View.OnClickListener() {
        @Override public void onClick(View v) { onClick.run(); }
      });
      row.addView(btn);
    }
    rows.addView(row);
  }

  private void refresh() {
    rows.removeAllViews();
    boolean serviceOn = KeepAwakeService.running;
    serviceState.setText(serviceOn ? "● 保活服务运行中" : "○ 保活服务未运行");
    serviceState.setTextColor(serviceOn ? Color.rgb(120, 220, 160) : Color.rgb(255, 170, 80));

    final NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
    boolean notif = nm != null && nm.areNotificationsEnabled();
    addRow("通知权限", notif ? "已开启" : "未开启", notif, notif ? null : "去开启", new Runnable() {
      @Override public void run() {
        if (Build.VERSION.SDK_INT >= 33) {
          requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, 10);
        } else {
          Intent i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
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
          Intent i = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
          startActivity(i);
        }
      }
    });

    int auto = checkMiuiOp(10008);
    boolean autoOk = auto == 0;
    addRow("小米自启动", auto < 0 ? "请到自启动管理里打开" : (autoOk ? "已开启" : "未开启"), autoOk, autoOk ? null : "去开启", new Runnable() {
      @Override public void run() {
        try {
          ComponentName cn = new ComponentName("com.miui.securitycenter", "com.miui.permcenter.autostart.AutoStartManagementActivity");
          Intent i = new Intent();
          i.setComponent(cn);
          startActivity(i);
        } catch (Throwable t) {
          Intent i = new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()));
          startActivity(i);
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

    String pairKey = getSharedPreferences(CompanionServer.PAIR_PREF, MODE_PRIVATE)
        .getString(CompanionServer.PAIR_KEY, "");
    boolean paired = pairKey != null && pairKey.matches("[0-9a-f]{64}");
    addRow("受控启动应用", paired ? "已由电脑配对" : "未配对（安装时由电脑写入密钥）", paired, null, null);

    boolean all = notif && overlay && battery && autoOk && bgOk && lockShowOk;
    summary.setText(all ? "权限已齐全，手机可由软件自动唤醒" : "还有权限未开启，请逐项开启");
    summary.setTextColor(all ? Color.rgb(120, 220, 160) : Color.rgb(255, 180, 90));
  }

  private void openMiuiOtherPermissions() {
    Intent i = new Intent("miui.intent.action.APP_PERM_EDITOR");
    i.setClassName("com.miui.securitycenter", "com.miui.permcenter.permissions.PermissionsEditorActivity");
    i.putExtra("extra_pkgname", getPackageName());
    try { startActivity(i); } catch (Throwable t) {
      startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName())));
    }
  }

  @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
    super.onRequestPermissionsResult(requestCode, permissions, results);
    refresh();
  }
}
