package com.ycode.phonekeeper;

import android.Manifest;
import android.app.Activity;
import android.content.ComponentName;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;

/** 权限子页：逐项检测与系统/MIUI 跳转，返回本页后状态自动刷新。 */
public class PermissionsActivity extends Activity {
  private static final int REQUEST_NOTIFICATION = 10;

  private final Handler handler = new Handler();
  private final Runnable refresher = new Runnable() {
    @Override public void run() {
      refresh();
      handler.postDelayed(this, 1500);
    }
  };

  private LinearLayout rows;
  private TextView summary;

  @Override protected void onCreate(Bundle saved) {
    super.onCreate(saved);
    LinearLayout root = Ui.pageContent(this, "权限");
    LinearLayout card = Ui.card(this);
    card.addView(Ui.cardTitle(this, "权限"));
    summary = Ui.body(this, "", 6);
    summary.setTextSize(14);
    card.addView(summary);
    rows = new LinearLayout(this);
    rows.setOrientation(LinearLayout.VERTICAL);
    LinearLayout.LayoutParams rowsLp = new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
    rowsLp.topMargin = Ui.dp(this, 10);
    rows.setLayoutParams(rowsLp);
    card.addView(rows);
    card.addView(Ui.body(this,
        "未开启的项点右侧按钮前往开启，返回后状态自动刷新。按电源键息屏后保持熄灭，不会被自动点亮；"
            + "插电且无操作达到系统屏幕超时后进入低亮度屏保（轻触退出，避免 OLED 烧屏）；"
            + "未插电息屏正常休眠；远程打开投屏或启动应用时才显式唤醒。", 12));
    root.addView(card);
    if (Build.VERSION.SDK_INT >= 33
        && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQUEST_NOTIFICATION);
    }
  }

  @Override protected void onResume() {
    super.onResume();
    handler.post(refresher);
  }

  @Override protected void onPause() {
    handler.removeCallbacks(refresher);
    super.onPause();
  }

  @Override public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
    super.onRequestPermissionsResult(requestCode, permissions, results);
    refresh();
  }

  private void refresh() {
    rows.removeAllViews();
    PermissionChecks.State s = PermissionChecks.check(this);

    addRow("通知权限", s.notif ? "已开启" : "未开启", s.notif, s.notif ? null : "去开启", new Runnable() {
      @Override public void run() {
        if (Build.VERSION.SDK_INT >= 33) {
          requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQUEST_NOTIFICATION);
        } else {
          Intent i = new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
              .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
          startActivity(i);
        }
      }
    });

    addRow("通知使用权", s.notifAccess ? "已开启（AI 可查询并清除通知）" : "未开启（AI 无法读取通知）", s.notifAccess,
        s.notifAccess ? null : "去开启", new Runnable() {
      @Override public void run() {
        try {
          startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS));
        } catch (Throwable t) {
          startActivity(new Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName())));
        }
      }
    });

    addRow("悬浮窗 / 后台亮屏", s.overlay ? "已开启" : "未开启", s.overlay, s.overlay ? null : "去开启", new Runnable() {
      @Override public void run() {
        Intent i = new Intent(Settings.ACTION_MANAGE_OVERLAY_PERMISSION, Uri.parse("package:" + getPackageName()));
        startActivity(i);
      }
    });

    addRow("电池优化白名单", s.battery ? "已开启（不受限制）" : "未开启", s.battery, s.battery ? null : "去开启", new Runnable() {
      @Override public void run() {
        try {
          Intent i = new Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:" + getPackageName()));
          startActivity(i);
        } catch (Throwable t) {
          startActivity(new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS));
        }
      }
    });

    boolean autoOk = s.autoStartOk();
    addRow("小米自启动", s.autoStartOp < 0 ? "请到自启动管理里打开" : (autoOk ? "已开启" : "未开启"), autoOk,
        autoOk ? null : "去开启", new Runnable() {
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

    boolean bgOk = s.backgroundStartOk();
    addRow("后台弹出界面", s.backgroundStartOp < 0 ? "请到其他权限里打开" : (bgOk ? "已开启" : "未开启"), bgOk,
        bgOk ? null : "去开启", new Runnable() {
      @Override public void run() { openMiuiOtherPermissions(); }
    });

    boolean lockShowOk = s.lockShowOk();
    addRow("锁屏显示", s.lockShowOp < 0 ? "请到其他权限里打开" : (lockShowOk ? "已开启" : "未开启"), lockShowOk,
        lockShowOk ? null : "去开启", new Runnable() {
      @Override public void run() { openMiuiOtherPermissions(); }
    });

    addRow(
        "修改系统设置",
        s.canWrite ? "已开启（AI 接管时可调整亮度）" : "未开启（AI 接管时只跳过亮度，静音仍生效）",
        s.canWrite,
        s.canWrite ? null : "去开启",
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

    boolean all = s.all();
    summary.setText(all
        ? "权限已齐全，电源键正常息屏，插电闲置超时显示屏保"
        : "还有 " + (s.total() - s.enabledCount()) + " 项权限未开启，请逐项开启");
    summary.setTextColor(all ? Ui.OK : Ui.WARN);
  }

  private void addRow(String title, String status, boolean ok, String action, final Runnable onClick) {
    LinearLayout row = new LinearLayout(this);
    row.setOrientation(LinearLayout.HORIZONTAL);
    row.setGravity(Gravity.CENTER_VERTICAL);
    row.setPadding(Ui.dp(this, 12), Ui.dp(this, 11), Ui.dp(this, 8), Ui.dp(this, 11));
    LinearLayout.LayoutParams rlp = new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
    rlp.bottomMargin = Ui.dp(this, 8);
    row.setLayoutParams(rlp);
    row.setBackground(Ui.rounded(this, Ui.ROW_BG, 10));

    LinearLayout left = new LinearLayout(this);
    left.setOrientation(LinearLayout.VERTICAL);
    left.setLayoutParams(new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f));
    TextView t = new TextView(this);
    t.setText(title);
    t.setTextColor(Ui.TEXT);
    t.setTextSize(15);
    left.addView(t);
    TextView s = new TextView(this);
    s.setText(status);
    s.setTextColor(ok ? Ui.OK : Ui.WARN);
    s.setTextSize(12);
    s.setPadding(0, Ui.dp(this, 2), 0, 0);
    left.addView(s);
    row.addView(left);

    if (action != null) {
      Button btn = new Button(this);
      btn.setText(action);
      btn.setTextSize(12);
      btn.setAllCaps(false);
      btn.setTextColor(Ui.TEXT);
      btn.setBackground(Ui.rounded(this, ok ? Color.rgb(48, 78, 63) : Color.rgb(48, 82, 144), 8));
      btn.setPadding(Ui.dp(this, 10), 0, Ui.dp(this, 10), 0);
      btn.setOnClickListener(new View.OnClickListener() {
        @Override public void onClick(View v) { onClick.run(); }
      });
      row.addView(btn);
    }
    rows.addView(row);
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
}
