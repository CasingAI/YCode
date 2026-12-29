package com.ycode.phonekeeper;

import android.app.Activity;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.Typeface;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * 插电闲置达到系统屏幕超时后显示的低亮度屏保。
 *
 * HyperOS 关闭了系统 DreamService 的自动触发，因此由配套软件在确认是闲置超时息屏
 * （而不是手动按电源键）时拉起本界面。纯黑底、低亮度、小字号时间与提示缓慢漂移，
 * 避免 OLED 长时间停留在静态画面造成烧屏。屏保不覆盖安全锁屏；按电源键立即息屏，
 * 轻触退出回到原界面。
 */
public class ScreensaverActivity extends Activity {
  private static final String TAG = "YCodeScreensaver";
  public static volatile boolean showing = false;
  private static volatile ScreensaverActivity current;

  private final Handler handler = new Handler(Looper.getMainLooper());
  private SaverView view;
  private long startUptimeMs = 0;

  private final Runnable tick = new Runnable() {
    @Override public void run() {
      if (view != null) view.update(System.currentTimeMillis(), SystemClock_elapsed());
      handler.postDelayed(this, 1000);
    }
  };

  private long SystemClock_elapsed() {
    return android.os.SystemClock.uptimeMillis();
  }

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
    view = new SaverView(this);
    setContentView(view);
    hideSystemBars();
    current = this;
    startUptimeMs = SystemClock_elapsed();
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
    handler.removeCallbacks(tick);
    handler.post(tick);
    Log.i(TAG, "onResume");
  }

  @Override protected void onPause() {
    handler.removeCallbacks(tick);
    super.onPause();
  }

  @Override protected void onStop() {
    showing = false;
    super.onStop();
  }

  @Override protected void onDestroy() {
    handler.removeCallbacks(tick);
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

  private static final class SaverView extends View {
    private final Paint clockPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint hintPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final SimpleDateFormat clockFormat = new SimpleDateFormat("HH:mm", Locale.getDefault());
    private long nowWallMs = System.currentTimeMillis();
    private long elapsedMs = 0;

    SaverView(ScreensaverActivity context) {
      super(context);
      setBackgroundColor(Color.BLACK);
      clockPaint.setColor(0xFFB8BEC8);
      clockPaint.setTextAlign(Paint.Align.CENTER);
      clockPaint.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.NORMAL));
      hintPaint.setColor(0xFF6B7078);
      hintPaint.setTextAlign(Paint.Align.CENTER);
      hintPaint.setTypeface(Typeface.create(Typeface.DEFAULT, Typeface.NORMAL));
    }

    void update(long wallMs, long elapsed) {
      nowWallMs = wallMs;
      elapsedMs = elapsed;
      invalidate();
    }

    @Override protected void onDraw(Canvas canvas) {
      super.onDraw(canvas);
      int w = getWidth();
      int h = getHeight();
      if (w <= 0 || h <= 0) return;
      canvas.drawColor(Color.BLACK);
      float min = Math.min(w, h);

      // 时间与提示在中央区域缓慢漂移（约两分钟一个周期），避免 OLED 像素长期受力。
      double t = (elapsedMs / 1000.0) * (Math.PI * 2.0 / 120.0);
      float cx = w * 0.5f + (float) (Math.cos(t) * min * 0.10);
      float cy = h * 0.46f + (float) (Math.sin(t * 1.3) * min * 0.10);

      clockPaint.setTextSize(min * 0.10f);
      hintPaint.setTextSize(min * 0.028f);
      String time = clockFormat.format(new Date(nowWallMs));
      canvas.drawText(time, cx, cy, clockPaint);
      canvas.drawText("YCode 屏保 · 轻触继续", cx,
          cy + clockPaint.getTextSize() * 0.95f + hintPaint.getTextSize(), hintPaint);
    }
  }
}
