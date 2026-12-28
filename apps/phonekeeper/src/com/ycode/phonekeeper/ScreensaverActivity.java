package com.ycode.phonekeeper;

import android.app.Activity;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.LinearGradient;
import android.graphics.Paint;
import android.graphics.Shader;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;

/**
 * 充电时替代系统息屏显示的全屏屏保。
 *
 * HyperOS 的系统资源把 config_dreamsSupported 设为 false，系统设置里的「充电时启动屏保」
 * 在息屏超时后不会进入 DreamService，而是直接落到 Doze/AOD。因此由配套软件在插电息屏时
 * 自己拉起这个界面并保持屏幕常亮：设备持续可被互联服务发现，轻触一下即退出回到原界面，
 * 不出现锁屏/解锁页。
 */
public class ScreensaverActivity extends Activity {
  private static final String TAG = "YCodeScreensaver";
  public static volatile boolean showing = false;
  private static volatile ScreensaverActivity current;

  private final Handler handler = new Handler(Looper.getMainLooper());
  private SaverView view;
  private float phase = 0f;

  private final Runnable tick = new Runnable() {
    @Override public void run() {
      phase += 0.025f;
      if (view != null) {
        view.setPhase(phase);
      }
      handler.postDelayed(this, 16);
    }
  };

  @Override protected void onCreate(Bundle saved) {
    super.onCreate(saved);
    Window window = getWindow();
    window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON
        | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON
        | WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED);
    if (Build.VERSION.SDK_INT >= 27) {
      setShowWhenLocked(true);
      setTurnScreenOn(true);
    }
    view = new SaverView(this);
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

  /** 拔掉电源后由保活服务调用，关闭正在显示的屏保。 */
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
    private final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint textPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private final Paint subPaint = new Paint(Paint.ANTI_ALIAS_FLAG);
    private float phase = 0f;

    SaverView(ScreensaverActivity context) {
      super(context);
      textPaint.setColor(Color.WHITE);
      textPaint.setTextAlign(Paint.Align.CENTER);
      textPaint.setTypeface(android.graphics.Typeface.DEFAULT_BOLD);
      subPaint.setColor(0xFFB8C4FF);
      subPaint.setTextAlign(Paint.Align.CENTER);
    }

    void setPhase(float value) {
      phase = value;
      invalidate();
    }

    @Override protected void onDraw(Canvas canvas) {
      super.onDraw(canvas);
      int w = getWidth();
      int h = getHeight();
      float t = phase;

      int top = Color.rgb(
          10 + (int) (18 * (0.5f + 0.5f * Math.sin(t))),
          14 + (int) (22 * (0.5f + 0.5f * Math.sin(t + 1.7f))),
          36 + (int) (38 * (0.5f + 0.5f * Math.cos(t * 0.7f))));
      int bottom = Color.rgb(
          36 + (int) (28 * (0.5f + 0.5f * Math.cos(t * 0.8f))),
          10 + (int) (10 * (0.5f + 0.5f * Math.sin(t * 0.6f))),
          58 + (int) (34 * (0.5f + 0.5f * Math.sin(t))));
      paint.setShader(new LinearGradient(0, 0, w, h, top, bottom, Shader.TileMode.CLAMP));
      canvas.drawRect(0, 0, w, h, paint);
      paint.setShader(null);

      float min = Math.min(w, h);
      drawGlow(canvas, w * (0.5f + 0.32f * (float) Math.cos(t)),
          h * (0.45f + 0.22f * (float) Math.sin(t * 1.3f)), min * 0.22f,
          0x66FF4FD8);
      drawGlow(canvas, w * (0.5f + 0.28f * (float) Math.cos(t * 0.8f + 2.1f)),
          h * (0.5f + 0.24f * (float) Math.sin(t * 0.9f + 1.2f)), min * 0.18f,
          0x663B82F6);
      drawGlow(canvas, w * (0.5f + 0.26f * (float) Math.cos(t * 0.6f + 4.1f)),
          h * (0.55f + 0.2f * (float) Math.sin(t * 1.1f + 3.4f)), min * 0.16f,
          0x6622D3EE);

      textPaint.setTextSize(min * 0.075f);
      subPaint.setTextSize(min * 0.038f);
      float cy = h * 0.5f;
      canvas.drawText("YCode 屏保", w * 0.5f, cy, textPaint);
      canvas.drawText("轻触屏幕继续", w * 0.5f, cy + min * 0.075f, subPaint);
    }

    private void drawGlow(Canvas canvas, float x, float y, float radius, int color) {
      paint.setColor(color);
      paint.setMaskFilter(new android.graphics.BlurMaskFilter(radius * 0.55f,
          android.graphics.BlurMaskFilter.Blur.NORMAL));
      canvas.drawCircle(x, y, radius, paint);
      paint.setMaskFilter(null);
    }
  }
}
