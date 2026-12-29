package com.ycode.phonekeeper;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.pm.ServiceInfo;
import android.content.Intent;
import android.content.IntentFilter;
import android.net.wifi.WifiManager;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.PowerManager;
import android.provider.Settings;
import android.util.Log;

public class KeepAwakeService extends Service {
  public static volatile boolean running = false;
  private static volatile KeepAwakeService instance;
  private Handler handler = new Handler();
  private CompanionServer companion;
  private ScreenCaptureEngine captureEngine;
  private CaptureStreamServer captureServer;
  private RawCaptureServer rawServer;
  private PowerManager.WakeLock wakeLock;
  private PowerManager.WakeLock screenLock;
  private WifiManager.WifiLock wifiLock;
  private long lastWakeAttempt = 0;
  private long lastScreensaverAttempt = 0;
  private long lastCastCheck = 0;
  private boolean castCached = false;
  private boolean lastInteractive = true;

  private final Runnable loop = new Runnable() {
    @Override public void run() {
      try {
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        // 协同投屏会话切换会让系统移除已存在虚拟显示的镜像输出，需要通知采集引擎自检重建。
        if (captureEngine != null) captureEngine.refreshSynergyMode();
        boolean interactive = pm.isInteractive();
        if (interactive && !lastInteractive && captureEngine != null) {
          captureEngine.onScreenTurnedOn();
        }
        lastInteractive = interactive;
        boolean plugged = isPlugged();
        if (!pm.isInteractive()) {
          if (plugged && !isCasting()) {
            // 插着电源且未在投屏时用自带全屏屏保代替息屏/锁屏，保持设备可发现。
            showScreensaver();
          } else if (plugged) {
            // 投屏/协同模式期间小米会按投屏策略自动息屏（远程注入点击后约 5 秒进入挂起），
            // 此时只点亮屏幕、保留当前前台界面，不能拉起屏保覆盖 AI 正在操作的画面。
            wakeScreen(pm);
          } else {
            wakeScreen(pm);
          }
        } else if (ScreensaverActivity.showing && !plugged) {
          // 拔掉电源后自动退出屏保，避免一直亮屏耗电。
          ScreensaverActivity.finishIfShowing();
        }
      } catch (Throwable t) {
        Log.e("YCodeKeepAwake", "wake loop error", t);
      }
      handler.postDelayed(this, 300);
    }
  };

  private boolean isPlugged() {
    try {
      Intent battery = registerReceiver(null, new IntentFilter(Intent.ACTION_BATTERY_CHANGED));
      if (battery != null) {
        return battery.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0;
      }
    } catch (Throwable ignored) {}
    BatteryManager bm = (BatteryManager) getSystemService(BATTERY_SERVICE);
    return bm != null && bm.isCharging();
  }

  /** 小米投屏/协同模式标识（设置项 synergy_mode 仅在投屏会话存续期间为 1）。 */
  private boolean isCasting() {
    long now = System.currentTimeMillis();
    if (now - lastCastCheck < 500) return castCached;
    lastCastCheck = now;
    try {
      castCached = Settings.Secure.getInt(getContentResolver(), "synergy_mode", 0) == 1;
    } catch (Throwable ignored) {
      castCached = false;
    }
    return castCached;
  }

  private void showScreensaver() {
    long now = System.currentTimeMillis();
    if (now - lastScreensaverAttempt < 800) return;
    lastScreensaverAttempt = now;
    try {
      Intent intent = new Intent(this, ScreensaverActivity.class);
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
          | Intent.FLAG_ACTIVITY_SINGLE_TOP
          | Intent.FLAG_ACTIVITY_NO_USER_ACTION);
      startActivity(intent);
      Log.i("YCodeKeepAwake", "show screensaver");
    } catch (Throwable t) {
      Log.e("YCodeKeepAwake", "screensaver start error", t);
      PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
      wakeScreen(pm);
    }
  }

  private void wakeScreen(PowerManager pm) {
    long now = System.currentTimeMillis();
    if (now - lastWakeAttempt < 500) return;
    lastWakeAttempt = now;
    try {
      if (screenLock == null) {
        screenLock = pm.newWakeLock(PowerManager.FULL_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP | PowerManager.ON_AFTER_RELEASE, "ycode:screen");
        screenLock.setReferenceCounted(false);
      }
      screenLock.acquire(1500);
    } catch (Throwable t) {
      Log.e("YCodeKeepAwake", "wakeLock error", t);
    }
  }

  /** 启动应用等预期产生新画面的操作，交给采集引擎在无新帧时自检重建。 */
  void onExpectedScreenChange(String reason) {
    if (captureEngine != null) captureEngine.onExpectedScreenChange(reason);
  }

  /** 由伴生命令服务调用：点亮屏幕并通过系统启动入口把目标应用带到主画面。 */
  boolean startFromCompanion(Intent launch) {
    try {
      PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
      if (!pm.isInteractive()) wakeScreen(pm);
      startActivity(launch);
      Log.i("YCodeKeepAwake", "companion launch " + launch);
      return true;
    } catch (Throwable t) {
      Log.e("YCodeKeepAwake", "companion launch error", t);
      return false;
    }
  }

  /** 由采集引擎调用：拉起系统屏幕录制授权界面。 */
  void requestCaptureConsent() {
    handler.post(new Runnable() {
      @Override public void run() {
        try {
          Intent intent = new Intent(KeepAwakeService.this, CaptureConsentActivity.class);
          intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
          startActivity(intent);
        } catch (Throwable t) {
          Log.e("YCodeKeepAwake", "capture consent start error", t);
          deliverCaptureConsent(android.app.Activity.RESULT_CANCELED, null);
        }
      }
    });
  }

  static void deliverCaptureConsent(int resultCode, Intent data) {
    KeepAwakeService current = instance;
    if (current != null && current.captureEngine != null) {
      current.captureEngine.deliverConsent(resultCode, data);
    }
  }

  @Override public void onCreate() {
    super.onCreate();
    instance = this;
    running = true;
    String channelId = "ycode_keep_awake";
    if (Build.VERSION.SDK_INT >= 26) {
      NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
      NotificationChannel ch = new NotificationChannel(channelId, "YCode 唤醒保活", NotificationManager.IMPORTANCE_LOW);
      ch.setDescription("插电息屏时自动进入屏保，保持手机可被互联服务发现和唤醒");
      nm.createNotificationChannel(ch);
    }
    Notification.Builder nb = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, channelId) : new Notification.Builder(this);
    nb.setContentTitle("YCode 唤醒保活运行中")
      .setContentText("插电息屏自动进入屏保，轻触即可退出")
      .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
      .setOngoing(true);
    if (Build.VERSION.SDK_INT >= 29) {
      startForeground(1, nb.build(), ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION);
    } else {
      startForeground(1, nb.build());
    }

    PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
    wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "ycode:partial");
    wakeLock.setReferenceCounted(false);
    wakeLock.acquire();
    try {
      WifiManager wm = (WifiManager) getApplicationContext().getSystemService(WIFI_SERVICE);
      if (wm != null) {
        wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "ycode:wifi");
        wifiLock.setReferenceCounted(false);
        wifiLock.acquire();
      }
    } catch (Throwable t) { Log.e("YCodeKeepAwake", "wifi lock error", t); }
    companion = new CompanionServer(this);
    companion.start();
    captureEngine = new ScreenCaptureEngine(this);
    PowerManager power = (PowerManager) getSystemService(POWER_SERVICE);
    lastInteractive = power == null || power.isInteractive();
    rawServer = new RawCaptureServer(this, captureEngine);
    rawServer.start();
    captureServer = new CaptureStreamServer(this, captureEngine);
    captureServer.start();
    handler.post(loop);
  }

  @Override public int onStartCommand(Intent intent, int flags, int startId) {
    return START_STICKY;
  }

  @Override public void onTaskRemoved(Intent rootIntent) {
    Intent restart = new Intent(getApplicationContext(), KeepAwakeService.class);
    restart.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
    try { startForegroundService(restart); } catch (Throwable ignored) {}
    super.onTaskRemoved(rootIntent);
  }

  @Override public IBinder onBind(Intent intent) { return null; }

  @Override public void onDestroy() {
    running = false;
    instance = null;
    handler.removeCallbacks(loop);
    if (rawServer != null) {
      rawServer.stop();
      rawServer = null;
    }
    if (captureServer != null) {
      captureServer.stop();
      captureServer = null;
    }
    if (captureEngine != null) {
      captureEngine.shutdown();
      captureEngine = null;
    }
    if (companion != null) {
      companion.stop();
      companion = null;
    }
    ScreensaverActivity.finishIfShowing();
    try { if (wifiLock != null && wifiLock.isHeld()) wifiLock.release(); } catch (Throwable ignored) {}
    try { if (screenLock != null && screenLock.isHeld()) screenLock.release(); } catch (Throwable ignored) {}
    try { if (wakeLock != null && wakeLock.isHeld()) wakeLock.release(); } catch (Throwable ignored) {}
    super.onDestroy();
  }
}
