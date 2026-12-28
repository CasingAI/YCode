package com.ycode.phonekeeper;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.Intent;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.PowerManager;
import android.util.Log;

public class KeepAwakeService extends Service {
  public static volatile boolean running = false;
  private Handler handler = new Handler();
  private PowerManager.WakeLock wakeLock;
  private PowerManager.WakeLock screenLock;
  private WifiManager.WifiLock wifiLock;
  private long lastWakeAttempt = 0;

  private final Runnable loop = new Runnable() {
    @Override public void run() {
      try {
        PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
        if (!pm.isInteractive()) {
          wakeScreen(pm);
        }
      } catch (Throwable t) {
        Log.e("YCodeKeepAwake", "wake loop error", t);
      }
      handler.postDelayed(this, 300);
    }
  };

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

  @Override public void onCreate() {
    super.onCreate();
    running = true;
    String channelId = "ycode_keep_awake";
    if (Build.VERSION.SDK_INT >= 26) {
      NotificationManager nm = (NotificationManager) getSystemService(NOTIFICATION_SERVICE);
      NotificationChannel ch = new NotificationChannel(channelId, "YCode 唤醒保活", NotificationManager.IMPORTANCE_LOW);
      ch.setDescription("保持手机可被互联服务发现和唤醒");
      nm.createNotificationChannel(ch);
    }
    Notification.Builder nb = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, channelId) : new Notification.Builder(this);
    nb.setContentTitle("YCode 唤醒保活运行中")
      .setContentText("手机可被互联服务发现和唤醒")
      .setSmallIcon(android.R.drawable.ic_lock_idle_alarm)
      .setOngoing(true);
    startForeground(1, nb.build());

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
    handler.removeCallbacks(loop);
    try { if (wifiLock != null && wifiLock.isHeld()) wifiLock.release(); } catch (Throwable ignored) {}
    try { if (screenLock != null && screenLock.isHeld()) screenLock.release(); } catch (Throwable ignored) {}
    try { if (wakeLock != null && wakeLock.isHeld()) wakeLock.release(); } catch (Throwable ignored) {}
    super.onDestroy();
  }
}
