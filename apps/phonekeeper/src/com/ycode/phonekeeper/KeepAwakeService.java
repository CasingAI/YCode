package com.ycode.phonekeeper;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.Service;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.pm.ServiceInfo;
import android.graphics.PixelFormat;
import android.hardware.display.DisplayManager;
import android.net.wifi.WifiManager;
import android.os.BatteryManager;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.PowerManager;
import android.os.SystemClock;
import android.provider.Settings;
import android.util.Log;
import android.view.Display;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import java.util.concurrent.atomic.AtomicLong;

public class KeepAwakeService extends Service {
  private static final String TAG = "YCodeKeepAwake";
  private static final long LOOP_INTERVAL_MS = 500;
  // 系统按屏幕超时自动息屏时，息屏时刻与最后一次触控之间应接近系统屏幕超时值；
  // 留出触控手势收尾和广播投递的误差，电源键在正常使用时段不会落进这个窗口。
  private static final long IDLE_TIMEOUT_EARLY_MS = 500;
  private static final long IDLE_TIMEOUT_LATE_MS = 2500;

  public static volatile boolean running = false;
  private static volatile KeepAwakeService instance;
  private Handler handler = new Handler();
  private CompanionServer companion;
  private PhoneSettings settingsStore;
  private AiTakeoverController takeover;
  private ScreenCaptureEngine captureEngine;
  private CaptureStreamServer captureServer;
  private RawCaptureServer rawServer;
  private NotificationServer notifServer;
  private PowerManager.WakeLock wakeLock;
  private PowerManager.WakeLock screenLock;
  private WifiManager.WifiLock wifiLock;
  private final AtomicLong lastUserActivityAt = new AtomicLong(SystemClock.uptimeMillis());
  private volatile boolean touchWatcherReady = false;
  private volatile boolean sawOutsideTouch = false;
  private View touchWatcher;
  private long nextWatcherAttemptAt = 0;
  private long lastScreensaverRequestAt = 0;
  private boolean watcherFailureLogged = false;

  private final Runnable loop = new Runnable() {
    @Override public void run() {
      try {
        // 协同投屏会话切换会让系统移除已存在虚拟显示的镜像输出，需要通知采集引擎自检重建。
        if (captureEngine != null) captureEngine.refreshSynergyMode();
        if (takeover != null) takeover.reconcile();
        ensureTouchWatcher();
        // HyperOS 协同/挂起状态下 isInteractive() 可能为 false 但屏幕仍点亮，按显示状态判断。
        if (isScreenOn()) maybeShowScreensaverWhileAwake();
      } catch (Throwable t) {
        Log.e(TAG, "keep alive loop error", t);
      }
      handler.postDelayed(this, LOOP_INTERVAL_MS);
    }
  };

  private final BroadcastReceiver screenReceiver = new BroadcastReceiver() {
    @Override public void onReceive(Context context, Intent intent) {
      String action = intent == null ? null : intent.getAction();
      if (Intent.ACTION_SCREEN_ON.equals(action)) {
        noteUserActivity();
        if (captureEngine != null) captureEngine.onScreenTurnedOn();
        Log.i(TAG, "screen on");
      } else if (Intent.ACTION_SCREEN_OFF.equals(action)) {
        // 屏幕熄灭时 Activity 可能已经先 onStop 把 showing 置为 false，必须按界面实例是否仍存在判断。
        if (ScreensaverActivity.hasInstance()) {
          // 屏保期间按电源键或其他原因息屏：立即关闭屏保并保持熄屏，绝不重新拉起。
          noteUserActivity();
          ScreensaverActivity.finishIfShowing();
          Log.i(TAG, "screen off while screensaver active");
        } else {
          maybeShowScreensaverAfterIdle();
        }
      } else if (Intent.ACTION_USER_PRESENT.equals(action)) {
        noteUserActivity();
      } else if (Intent.ACTION_POWER_CONNECTED.equals(action)) {
        noteUserActivity();
      } else if (Intent.ACTION_POWER_DISCONNECTED.equals(action)) {
        if (ScreensaverActivity.hasInstance()) {
          ScreensaverActivity.finishIfShowing();
          Log.i(TAG, "power disconnected, dismiss screensaver");
        }
      }
    }
  };

  void noteUserActivity() {
    lastUserActivityAt.set(SystemClock.uptimeMillis());
  }

  static void notifyUserActivity() {
    KeepAwakeService current = instance;
    if (current != null) current.noteUserActivity();
  }

  PhoneSettings settingsStore() {
    return settingsStore;
  }

  AiTakeoverController takeoverController() {
    return takeover;
  }

  /** 设置修改后让保活线程立即重算当前接管效果。 */
  void notifySettingsChanged() {
    handler.post(new Runnable() {
      @Override public void run() {
        if (takeover != null) takeover.reconcile();
      }
    });
  }

  static void requestSettingsReconcile() {
    KeepAwakeService current = instance;
    if (current != null) current.notifySettingsChanged();
  }

  static AiTakeoverController.Snapshot takeoverSnapshot() {
    KeepAwakeService current = instance;
    if (current == null || current.takeover == null) return AiTakeoverController.Snapshot.INACTIVE;
    return current.takeover.snapshot();
  }

  private boolean isScreenOn() {
    try {
      DisplayManager dm = (DisplayManager) getSystemService(DISPLAY_SERVICE);
      Display display = dm == null ? null : dm.getDisplay(Display.DEFAULT_DISPLAY);
      return display != null && display.getState() == Display.STATE_ON;
    } catch (Throwable ignored) {
      PowerManager pm = (PowerManager) getSystemService(POWER_SERVICE);
      return pm != null && pm.isInteractive();
    }
  }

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

  private boolean isDeviceLocked() {
    try {
      android.app.KeyguardManager km =
          (android.app.KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
      return km != null && km.isDeviceLocked();
    } catch (Throwable ignored) {
      return false;
    }
  }

  private long screenOffTimeoutMs() {
    try {
      return Settings.System.getLong(getContentResolver(), Settings.System.SCREEN_OFF_TIMEOUT);
    } catch (Throwable ignored) {
      return 0;
    }
  }

  /**
   * 真正的闲置超时才允许拉起屏保：插电、未锁屏、全局触控观察生效且距离最后一次
   * 用户活动恰好接近系统屏幕超时。手动按电源键息屏时闲置时间不满足，屏幕保持熄灭。
   */
  private void maybeShowScreensaverAfterIdle() {
    if (!touchWatcherReady || !sawOutsideTouch) {
      Log.i(TAG, "screen off ignored: touch watcher not ready");
      return;
    }
    if (!isPlugged()) {
      Log.i(TAG, "screen off ignored: not plugged");
      return;
    }
    if (isDeviceLocked()) {
      Log.i(TAG, "screen off ignored: device locked");
      return;
    }
    long timeout = screenOffTimeoutMs();
    if (timeout <= 0 || timeout > 24L * 60L * 60L * 1000L) {
      Log.i(TAG, "screen off ignored: invalid timeout " + timeout);
      return;
    }
    long idle = SystemClock.uptimeMillis() - lastUserActivityAt.get();
    if (idle < timeout - IDLE_TIMEOUT_EARLY_MS || idle > timeout + IDLE_TIMEOUT_LATE_MS) {
      Log.i(TAG, "screen off ignored: idle " + idle + "ms vs timeout " + timeout + "ms");
      return;
    }
    showScreensaver();
  }

  /**
   * HyperOS 协同/挂起状态可能阻止系统按屏幕超时自动息屏，此时屏幕仍亮着但已经
   * 闲置超过系统超时设置，同样由配套软件拉起低亮度屏保，避免 OLED 长期停在静态画面。
   */
  private void maybeShowScreensaverWhileAwake() {
    if (ScreensaverActivity.hasInstance()) return;
    if (!touchWatcherReady || !sawOutsideTouch) return;
    if (!isPlugged() || isDeviceLocked()) return;
    long timeout = screenOffTimeoutMs();
    if (timeout <= 0 || timeout > 24L * 60L * 60L * 1000L) return;
    long idle = SystemClock.uptimeMillis() - lastUserActivityAt.get();
    if (idle < timeout) return;
    Log.i(TAG, "idle " + idle + "ms reached timeout " + timeout + "ms while awake");
    showScreensaver();
  }

  /** 屏保总开关（screensaver.enabled）；关闭后闲置不再拉起屏保，按系统默认规则息屏。 */
  private boolean screensaverEnabled() {
    PhoneSettings store = settingsStore;
    if (store == null) return true;
    return store.read().optBoolean(PhoneSettings.KEY_SCREENSAVER_ENABLED, true);
  }

  private void showScreensaver() {
    if (ScreensaverActivity.hasInstance()) return;
    if (!isPlugged() || isDeviceLocked()) return;
    if (!screensaverEnabled()) return;
    long now = SystemClock.uptimeMillis();
    if (now - lastScreensaverRequestAt < 3000) return;
    lastScreensaverRequestAt = now;
    try {
      Intent intent = new Intent(this, ScreensaverActivity.class);
      intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK
          | Intent.FLAG_ACTIVITY_SINGLE_TOP
          | Intent.FLAG_ACTIVITY_NO_USER_ACTION);
      startActivity(intent);
      Log.i(TAG, "show screensaver");
    } catch (Throwable t) {
      // 拉起失败只记录日志，不点亮屏幕，避免干扰电源键息屏。
      Log.e(TAG, "screensaver start error", t);
    }
  }

  /** 全局触控观察：1x1 透明悬浮窗监听其他窗口上的触控，用来区分闲置超时与电源键。 */
  private void ensureTouchWatcher() {
    if (touchWatcher != null) return;
    if (!Settings.canDrawOverlays(this)) {
      touchWatcherReady = false;
      if (!watcherFailureLogged) {
        watcherFailureLogged = true;
        Log.i(TAG, "overlay permission missing, touch watcher disabled");
      }
      return;
    }
    long now = SystemClock.uptimeMillis();
    if (now < nextWatcherAttemptAt) return;
    nextWatcherAttemptAt = now + 2000;
    try {
      View view = new View(this) {
        @Override public boolean onTouchEvent(MotionEvent event) {
          noteUserActivity();
          if (event.getActionMasked() == MotionEvent.ACTION_OUTSIDE) {
            if (!sawOutsideTouch) {
              sawOutsideTouch = true;
              Log.i(TAG, "touch watcher observed outside touch");
            }
          }
          return true;
        }
      };
      view.setBackgroundColor(0x00000000);
      WindowManager wm = (WindowManager) getSystemService(WINDOW_SERVICE);
      if (wm == null) return;
      int type = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
          ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
          : WindowManager.LayoutParams.TYPE_PHONE;
      WindowManager.LayoutParams params = new WindowManager.LayoutParams(
          1, 1, type,
          WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE
              | WindowManager.LayoutParams.FLAG_NOT_TOUCH_MODAL
              | WindowManager.LayoutParams.FLAG_WATCH_OUTSIDE_TOUCH
              | WindowManager.LayoutParams.FLAG_LAYOUT_IN_SCREEN,
          PixelFormat.TRANSLUCENT);
      params.gravity = Gravity.TOP | Gravity.START;
      params.x = 1;
      params.y = 1;
      wm.addView(view, params);
      view.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
        @Override public void onViewAttachedToWindow(View v) {}
        @Override public void onViewDetachedFromWindow(View v) {
          if (touchWatcher == v) {
            touchWatcher = null;
            touchWatcherReady = false;
          }
        }
      });
      touchWatcher = view;
      touchWatcherReady = true;
      watcherFailureLogged = false;
      Log.i(TAG, "touch watcher ready");
    } catch (Throwable t) {
      touchWatcher = null;
      touchWatcherReady = false;
      if (!watcherFailureLogged) {
        watcherFailureLogged = true;
        Log.e(TAG, "touch watcher add error", t);
      }
    }
  }

  private void removeTouchWatcher() {
    View view = touchWatcher;
    touchWatcher = null;
    touchWatcherReady = false;
    if (view == null) return;
    try {
      WindowManager wm = (WindowManager) getSystemService(WINDOW_SERVICE);
      if (wm != null) wm.removeViewImmediate(view);
    } catch (Throwable ignored) {}
  }

  private void wakeScreen(PowerManager pm) {
    if (pm == null) return;
    try {
      if (screenLock == null) {
        screenLock = pm.newWakeLock(PowerManager.FULL_WAKE_LOCK | PowerManager.ACQUIRE_CAUSES_WAKEUP | PowerManager.ON_AFTER_RELEASE, "ycode:screen");
        screenLock.setReferenceCounted(false);
      }
      screenLock.acquire(1500);
    } catch (Throwable t) {
      Log.e(TAG, "wakeLock error", t);
    }
  }

  /** 远程查看原始画面或建立预览前调用：退出屏保并重置闲置计时，避免把屏保当成当前界面。 */
  void dismissScreensaverForRemote(long waitMs) {
    noteUserActivity();
    if (!ScreensaverActivity.hasInstance()) return;
    ScreensaverActivity.finishIfShowing();
    long deadline = SystemClock.uptimeMillis() + waitMs;
    while (ScreensaverActivity.hasInstance() && SystemClock.uptimeMillis() < deadline) {
      try { Thread.sleep(20); } catch (InterruptedException e) {
        Thread.currentThread().interrupt();
        break;
      }
    }
    try { Thread.sleep(80); } catch (InterruptedException e) {
      Thread.currentThread().interrupt();
    }
    noteUserActivity();
  }

  /** 启动应用等预期产生新画面的操作，交给采集引擎在无新帧时自检重建。 */
  void onExpectedScreenChange(String reason) {
    if (captureEngine != null) captureEngine.onExpectedScreenChange(reason);
  }

  /** 由伴生命令服务调用：只退出屏保、刷新活动并仅熄屏时显式亮屏，不启动或切换应用。 */
  boolean wakeFromCompanion() {
    try {
      noteUserActivity();
      if (ScreensaverActivity.hasInstance()) ScreensaverActivity.finishIfShowing();
      if (!isScreenOn()) wakeScreen((PowerManager) getSystemService(POWER_SERVICE));
      onExpectedScreenChange("wake");
      Log.i(TAG, "companion wake");
      return true;
    } catch (Throwable t) {
      Log.e(TAG, "companion wake error", t);
      return false;
    }
  }

  /** 由伴生命令服务调用：显式唤醒屏幕、退出屏保并通过系统启动入口把目标应用带到主画面。 */
  boolean startFromCompanion(Intent launch) {
    try {
      noteUserActivity();
      if (ScreensaverActivity.hasInstance()) ScreensaverActivity.finishIfShowing();
      if (!isScreenOn()) wakeScreen((PowerManager) getSystemService(POWER_SERVICE));
      startActivity(launch);
      Log.i(TAG, "companion launch " + launch);
      return true;
    } catch (Throwable t) {
      Log.e(TAG, "companion launch error", t);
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
          Log.e(TAG, "capture consent start error", t);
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
      NotificationChannel ch = new NotificationChannel(channelId, "YCode 互联保活", NotificationManager.IMPORTANCE_LOW);
      ch.setDescription("保持手机可被互联服务发现；插电闲置超时进入低亮度屏保，AI 接管时按设置调整亮度与音量");
      nm.createNotificationChannel(ch);
    }
    Notification.Builder nb = Build.VERSION.SDK_INT >= 26 ? new Notification.Builder(this, channelId) : new Notification.Builder(this);
    nb.setContentTitle("YCode 互联运行中")
      .setContentText("电源键正常息屏；插电闲置超时进入低亮度屏保")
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
    } catch (Throwable t) { Log.e(TAG, "wifi lock error", t); }

    IntentFilter filter = new IntentFilter();
    filter.addAction(Intent.ACTION_SCREEN_ON);
    filter.addAction(Intent.ACTION_SCREEN_OFF);
    filter.addAction(Intent.ACTION_USER_PRESENT);
    filter.addAction(Intent.ACTION_POWER_CONNECTED);
    filter.addAction(Intent.ACTION_POWER_DISCONNECTED);
    if (Build.VERSION.SDK_INT >= 33) {
      registerReceiver(screenReceiver, filter, Context.RECEIVER_NOT_EXPORTED);
    } else {
      registerReceiver(screenReceiver, filter);
    }
    noteUserActivity();

    settingsStore = new PhoneSettings(this);
    takeover = new AiTakeoverController(this, settingsStore);
    takeover.reconcile(); // 恢复过期接管或续上服务重启前仍有效的接管状态
    companion = new CompanionServer(this);
    companion.start();
    captureEngine = new ScreenCaptureEngine(this);
    rawServer = new RawCaptureServer(this, captureEngine);
    rawServer.start();
    captureServer = new CaptureStreamServer(this, captureEngine);
    captureServer.start();
    notifServer = new NotificationServer(this);
    notifServer.start();
    ensureTouchWatcher();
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
    try { unregisterReceiver(screenReceiver); } catch (Throwable ignored) {}
    removeTouchWatcher();
    if (companion != null) {
      companion.stop(); // 先停止接收新的 AI 接管指令，再恢复原亮度与音量
      companion = null;
    }
    if (takeover != null) {
      takeover.shutdown();
      takeover = null;
    }
    settingsStore = null;
    if (rawServer != null) {
      rawServer.stop();
      rawServer = null;
    }
    if (captureServer != null) {
      captureServer.stop();
      captureServer = null;
    }
    if (notifServer != null) {
      notifServer.stop();
      notifServer = null;
    }
    if (captureEngine != null) {
      captureEngine.shutdown();
      captureEngine = null;
    }
    ScreensaverActivity.finishIfShowing();
    try { if (wifiLock != null && wifiLock.isHeld()) wifiLock.release(); } catch (Throwable ignored) {}
    try { if (screenLock != null && screenLock.isHeld()) screenLock.release(); } catch (Throwable ignored) {}
    try { if (wakeLock != null && wakeLock.isHeld()) wakeLock.release(); } catch (Throwable ignored) {}
    super.onDestroy();
  }
}
