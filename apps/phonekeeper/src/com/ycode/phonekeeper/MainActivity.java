package com.ycode.phonekeeper;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Typeface;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.provider.Settings;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import java.util.Locale;
import org.json.JSONObject;

/** 主页：运行状态与功能入口；权限、AI 接管、屏保、配对各为独立子页。 */
public class MainActivity extends Activity {
  private PhoneSettings settingsStore;
  private TextView serviceState;
  private TextView pairStateTop;
  private TextView takeoverState;
  private TextView permissionsSummary;
  private TextView screensaverSummary;
  private TextView pairingSummary;

  private final Handler handler = new Handler();
  private final Runnable refresher = new Runnable() {
    @Override public void run() {
      refresh();
      handler.postDelayed(this, 1500);
    }
  };

  @Override protected void onCreate(Bundle b) {
    super.onCreate(b);
    settingsStore = new PhoneSettings(this);
    setContentView(buildContent());
    handlePairIntent(getIntent());
    startKeepAlive();
  }

  private View buildContent() {
    ScrollView sv = new ScrollView(this);
    sv.setBackgroundColor(Ui.BG);
    sv.setFillViewport(true);
    LinearLayout root = new LinearLayout(this);
    root.setOrientation(LinearLayout.VERTICAL);
    root.setPadding(Ui.dp(this, 18), Ui.dp(this, 26), Ui.dp(this, 18), Ui.dp(this, 28));
    sv.addView(root);

    TextView title = new TextView(this);
    title.setText("YCode 互联");
    title.setTextColor(Ui.TEXT);
    title.setTextSize(28);
    title.setTypeface(Typeface.DEFAULT_BOLD);
    root.addView(title);

    TextView subtitle = new TextView(this);
    subtitle.setText("电脑互联 · 手机端控制");
    subtitle.setTextColor(Ui.MUTED);
    subtitle.setTextSize(14);
    subtitle.setPadding(0, Ui.dp(this, 4), 0, Ui.dp(this, 18));
    root.addView(subtitle);

    // 顶部状态卡片：服务、配对与当前 AI 接管状态。
    LinearLayout statusCard = Ui.card(this);
    statusCard.addView(Ui.cardTitle(this, "运行状态"));
    serviceState = Ui.statusLine(this);
    statusCard.addView(serviceState);
    pairStateTop = Ui.statusLine(this);
    statusCard.addView(pairStateTop);
    takeoverState = Ui.statusLine(this);
    statusCard.addView(takeoverState);
    root.addView(statusCard);

    // 功能入口：每行带实时摘要，点击进入对应子页。
    LinearLayout entries = new LinearLayout(this);
    entries.setOrientation(LinearLayout.VERTICAL);
    LinearLayout.LayoutParams entriesLp = new LinearLayout.LayoutParams(
        LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
    entriesLp.bottomMargin = Ui.dp(this, 8);
    entries.setLayoutParams(entriesLp);

    LinearLayout permRow = Ui.entryRow(this, "权限", "", new View.OnClickListener() {
      @Override public void onClick(View v) {
        startActivity(new Intent(MainActivity.this, PermissionsActivity.class));
      }
    });
    permissionsSummary = Ui.entrySummary(permRow);
    entries.addView(permRow);

    LinearLayout takeoverRow = Ui.entryRow(this, "AI 接管", "AI 接管时自动降亮度与静音", new View.OnClickListener() {
      @Override public void onClick(View v) {
        startActivity(new Intent(MainActivity.this, AiTakeoverActivity.class));
      }
    });
    entries.addView(takeoverRow);

    LinearLayout screensaverRow = Ui.entryRow(this, "屏保", "", new View.OnClickListener() {
      @Override public void onClick(View v) {
        startActivity(new Intent(MainActivity.this, ScreensaverSettingsActivity.class));
      }
    });
    screensaverSummary = Ui.entrySummary(screensaverRow);
    entries.addView(screensaverRow);

    LinearLayout pairingRow = Ui.entryRow(this, "配对", "", new View.OnClickListener() {
      @Override public void onClick(View v) {
        startActivity(new Intent(MainActivity.this, PairingActivity.class));
      }
    });
    pairingSummary = Ui.entrySummary(pairingRow);
    entries.addView(pairingRow);

    root.addView(entries);
    return sv;
  }

  @Override protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    setIntent(intent);
    handlePairIntent(intent);
    refresh();
  }

  /**
   * 配对密钥来源：首次安装时桌面端经 ADB 传入的 intent extra，或局域网安装页
   * 的深链 ycode-phonekeeper://pair?key=<64位hex>。只在格式合法时保存。
   */
  private void handlePairIntent(Intent intent) {
    if (intent == null) return;
    String key = intent.getStringExtra(CompanionServer.PAIR_KEY);
    Uri data = intent.getData();
    if (key == null && data != null) {
      key = data.getQueryParameter("key");
    }
    if (key == null) return;
    key = key.trim().toLowerCase(Locale.US);
    if (!key.matches("[0-9a-f]{64}")) return;
    boolean saved = getSharedPreferences(CompanionServer.PAIR_PREF, MODE_PRIVATE)
        .edit()
        .putString(CompanionServer.PAIR_KEY, key)
        .commit();
    if (saved) {
      startKeepAlive();
      Toast.makeText(this, "已与电脑配对", Toast.LENGTH_SHORT).show();
    }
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

  private boolean isPaired() {
    String pairKey = getSharedPreferences(CompanionServer.PAIR_PREF, MODE_PRIVATE)
        .getString(CompanionServer.PAIR_KEY, "");
    return pairKey != null && pairKey.matches("[0-9a-f]{64}");
  }

  private void refresh() {
    boolean serviceOn = KeepAwakeService.running;
    serviceState.setText(serviceOn ? "● 保活服务运行中" : "○ 保活服务未运行");
    serviceState.setTextColor(serviceOn ? Ui.OK : Ui.WARN);

    boolean paired = isPaired();
    pairStateTop.setText(paired ? "● 已与电脑配对" : "○ 尚未配对");
    pairStateTop.setTextColor(paired ? Ui.OK : Ui.WARN);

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
      takeoverState.setTextColor(Ui.ACCENT);
    } else if (snapshot.pendingRestore) {
      takeoverState.setText("◐ 正在恢复原亮度与声音…");
      takeoverState.setTextColor(Ui.WARN);
    } else {
      takeoverState.setText("○ 当前未处于 AI 接管");
      takeoverState.setTextColor(Ui.MUTED);
    }

    // 入口摘要随设置与状态实时变化。
    PermissionChecks.State perms = PermissionChecks.check(this);
    if (perms.all()) {
      permissionsSummary.setText("已全部开启（" + perms.total() + "/" + perms.total() + "）");
      permissionsSummary.setTextColor(Ui.OK);
    } else {
      permissionsSummary.setText("已开启 " + perms.enabledCount() + "/" + perms.total()
          + "，还有 " + (perms.total() - perms.enabledCount()) + " 项未开启");
      permissionsSummary.setTextColor(Ui.WARN);
    }

    boolean saverOn = settings.optBoolean(PhoneSettings.KEY_SCREENSAVER_ENABLED, true);
    if (saverOn) {
      int percent = settings.optInt(PhoneSettings.KEY_SCREENSAVER_BRIGHTNESS_PERCENT, 6);
      boolean hint = settings.optBoolean(PhoneSettings.KEY_SCREENSAVER_SHOW_HINT, true);
      screensaverSummary.setText("已开启 · 亮度 " + percent + "% · " + (hint ? "显示提示文字" : "纯黑无文字"));
      screensaverSummary.setTextColor(Ui.OK);
    } else {
      screensaverSummary.setText("已关闭（闲置按系统默认规则息屏）");
      screensaverSummary.setTextColor(Ui.MUTED);
    }

    pairingSummary.setText(paired ? "已与电脑配对" : "尚未配对");
    pairingSummary.setTextColor(paired ? Ui.OK : Ui.WARN);
  }
}
