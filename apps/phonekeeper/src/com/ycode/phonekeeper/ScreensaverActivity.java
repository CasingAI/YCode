package com.ycode.phonekeeper;

import android.app.Activity;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.util.Log;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;

/**
 * 插电闲置达到系统屏幕超时后显示的低亮度屏保。
 *
 * HyperOS 关闭了系统 DreamService 的自动触发，因此由配套软件在确认是闲置超时息屏
 * （而不是手动按电源键）时拉起本界面。屏保为纯黑且不显示任何内容：OLED 黑色像素
 * 不发光，纯黑本身就不会烧屏，耗电也最低（此前绘制的时间与提示文字按用户要求移除）。
 * 屏保不覆盖安全锁屏；按电源键立即息屏，轻触退出回到原界面。
 */
public class ScreensaverActivity extends Activity {
  private static final String TAG = "YCodeScreensaver";
  public static volatile boolean showing = false;
  private static volatile ScreensaverActivity current;

  @Override protected void onCreate(Bundle saved) {
    super.onCreate(saved);
    Window window = getWindow();
    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
    if (Build.VERSION.SDK_INT >= 27) {
      setTurnScreenOn(true);
    }
    if (Build.VERSION.SDK_INT < 27) {
      window.addFlags(WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
    }
    WindowManager.LayoutParams attrs = window.getAttributes();
    attrs.screenBrightness = 0.06f;
    window.setAttributes(attrs);
    View view = new View(this);
    view.setBackgroundColor(Color.BLACK);
    setContentView(view);
    hideSystemBars();
    current = this;
  }

  private void hideSystemBars() {
    View decor = getWindow().getDecorView();
    decor.setSystemUiVisibility(View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
        | View.SYSTEM_UI_FLAG_FULLSCREEN
        | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
        | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
        | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
        | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
  }

  @Override public void onWindowFocusChanged(boolean hasFocus) {
    super.onWindowFocusChanged(hasFocus);
    if (hasFocus) hideSystemBars();
  }

  @Override protected void onResume() {
    super.onResume();
    showing = true;
    current = this;
    hideSystemBars();
    Log.i(TAG, "onResume");
  }

  @Override protected void onStop() {
    showing = false;
    super.onStop();
  }

  @Override protected void onDestroy() {
    showing = false;
    if (current == this) current = null;
    Log.i(TAG, "onDestroy");
    super.onDestroy();
  }

  @Override public boolean dispatchTouchEvent(MotionEvent ev) {
    KeepAwakeService.notifyUserActivity();
    // 抬起手指即退出屏保；吞掉全部触摸，避免误点到屏保下面的界面。
    if (ev.getActionMasked() == MotionEvent.ACTION_UP) {
      Log.i(TAG, "touch dismiss");
      finish();
    }
    return true;
  }

  @Override public void onBackPressed() {
    finish();
  }

  /** 屏保界面是否仍存在（包含息屏后已 onStop 但尚未 finish 的情况）。 */
  public static boolean hasInstance() {
    return current != null;
  }

  /** 息屏、拔电或远程操作前关闭正在显示的屏保。 */
  public static void finishIfShowing() {
    final ScreensaverActivity activity = current;
    if (activity == null) return;
    activity.runOnUiThread(new Runnable() {
      @Override public void run() {
        try {
          activity.finish();
        } catch (Throwable ignored) {}
      }
    });
  }
}
