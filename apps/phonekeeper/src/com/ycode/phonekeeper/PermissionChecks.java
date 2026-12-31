package com.ycode.phonekeeper;

import android.app.AppOpsManager;
import android.app.NotificationManager;
import android.content.Context;
import android.os.PowerManager;
import android.os.Process;
import android.provider.Settings;
import java.lang.reflect.Method;

/** 八项权限的检测逻辑：主页入口摘要与权限子页共用同一份判断。 */
final class PermissionChecks {
  private static final int OP_AUTO_START = 10008;
  private static final int OP_BACKGROUND_START = 10021;
  private static final int OP_LOCK_SHOW = 10020;

  static final class State {
    final boolean notif;
    final boolean notifAccess;
    final boolean overlay;
    final boolean battery;
    /** 小米特权操作检测结果：0 为开启，1 为关闭，-1 为系统不支持检测。 */
    final int autoStartOp;
    final int backgroundStartOp;
    final int lockShowOp;
    final boolean canWrite;

    State(boolean notif, boolean notifAccess, boolean overlay, boolean battery,
        int autoStartOp, int backgroundStartOp, int lockShowOp, boolean canWrite) {
      this.notif = notif;
      this.notifAccess = notifAccess;
      this.overlay = overlay;
      this.battery = battery;
      this.autoStartOp = autoStartOp;
      this.backgroundStartOp = backgroundStartOp;
      this.lockShowOp = lockShowOp;
      this.canWrite = canWrite;
    }

    boolean autoStartOk() { return autoStartOp == 0; }
    boolean backgroundStartOk() { return backgroundStartOp == 0; }
    boolean lockShowOk() { return lockShowOp == 0; }

    int total() { return 8; }

    int enabledCount() {
      int done = 0;
      if (notif) done++;
      if (notifAccess) done++;
      if (overlay) done++;
      if (battery) done++;
      if (autoStartOk()) done++;
      if (backgroundStartOk()) done++;
      if (lockShowOk()) done++;
      if (canWrite) done++;
      return done;
    }

    boolean all() { return enabledCount() == total(); }
  }

  private PermissionChecks() {}

  static State check(Context context) {
    NotificationManager nm = (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);
    boolean notif = nm != null && nm.areNotificationsEnabled();
    // 通知使用权（读取并清除系统通知）：与"通知权限"（应用自己发通知）是两回事，
    // AI 按需查询/清除通知依赖这一项。
    String enabledListeners = Settings.Secure.getString(
        context.getContentResolver(), "enabled_notification_listeners");
    boolean notifAccess = enabledListeners != null && enabledListeners.contains(context.getPackageName());
    boolean overlay = Settings.canDrawOverlays(context);
    PowerManager pm = (PowerManager) context.getSystemService(Context.POWER_SERVICE);
    boolean battery = pm.isIgnoringBatteryOptimizations(context.getPackageName());
    boolean canWrite = Settings.System.canWrite(context);
    return new State(
        notif,
        notifAccess,
        overlay,
        battery,
        checkMiuiOp(context, OP_AUTO_START),
        checkMiuiOp(context, OP_BACKGROUND_START),
        checkMiuiOp(context, OP_LOCK_SHOW),
        canWrite);
  }

  private static int checkMiuiOp(Context context, int op) {
    try {
      AppOpsManager aom = (AppOpsManager) context.getSystemService(Context.APP_OPS_SERVICE);
      Method m = AppOpsManager.class.getMethod("checkOpNoThrow", int.class, int.class, String.class);
      Object r = m.invoke(aom, op, Process.myUid(), context.getPackageName());
      if (r instanceof Integer) return (Integer) r;
    } catch (Throwable ignored) {}
    return -1;
  }
}
