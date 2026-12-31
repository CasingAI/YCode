package com.ycode.phonekeeper;

import android.app.Activity;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.Window;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.TextView;
import java.util.Random;
import org.json.JSONObject;

/**
 * 插电闲置达到系统屏幕超时后显示的低亮度屏保。
 *
 * HyperOS 关闭了系统 DreamService 的自动触发（真机复核：系统屏保只能手动预览，闲置超时
 * 不会自动进入），因此由配套软件在确认是闲置超时息屏（而不是手动按电源键）时拉起本界面。
 * 屏保为纯黑底、低亮度；按屏保设置（screensaver.showHint，默认开启）在浅灰显示一句
 * 「现在处在屏保模式」，文字位置每 5 秒随机换一次，便于远程截图识别屏保状态并避免
 * 小区域长期静止；关闭提示文字时完全纯黑。屏保不覆盖安全锁屏；按电源键立即息屏，
 * 轻触任意位置退出回到原界面。
 */
public class ScreensaverActivity extends Activity {
  private static final String TAG = "YCodeScreensaver";
  private static final long HINT_MOVE_INTERVAL_MS = 5000;
  private static final int HINT_COLOR = 0xFF9AA0AA;
  private static final String HINT_TEXT = "现在处在屏保模式";
  public static volatile boolean showing = false;
  private static volatile ScreensaverActivity current;

  private final Handler handler = new Handler(Looper.getMainLooper());
  private final Random random = new Random();
  private TextView hintText;

  private final Runnable moveHint = new Runnable() {
    @Override public void run() {
      placeHintRandomly();
      handler.postDelayed(this, HINT_MOVE_INTERVAL_MS);
    }
  };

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
    // 亮度取屏保设置（0～100%，默认 6%）；设置非法时 read() 已回退默认，这里再做一次钳制。
    JSONObject settings = new PhoneSettings(this).read();
    int percent = settings.optInt(PhoneSettings.KEY_SCREENSAVER_BRIGHTNESS_PERCENT, 6);
    if (percent < 0) percent = 0;
    if (percent > 100) percent = 100;
    WindowManager.LayoutParams attrs = window.getAttributes();
    attrs.screenBrightness = percent / 100f;
    window.setAttributes(attrs);

    FrameLayout frame = new FrameLayout(this);
    frame.setBackgroundColor(Color.BLACK);
    if (settings.optBoolean(PhoneSettings.KEY_SCREENSAVER_SHOW_HINT, true)) {
      hintText = new TextView(this);
      hintText.setText(HINT_TEXT);
      hintText.setTextColor(HINT_COLOR);
      hintText.setTextSize(TypedValue.COMPLEX_UNIT_SP, 15);
      FrameLayout.LayoutParams lp = new FrameLayout.LayoutParams(
          FrameLayout.LayoutParams.WRAP_CONTENT, FrameLayout.LayoutParams.WRAP_CONTENT);
      hintText.setLayoutParams(lp);
      frame.addView(hintText);
    }
    setContentView(frame);
    hideSystemBars();
    current = this;
  }

  /** 把提示文字放到屏幕内的随机位置（留出边距，保证整句完整可见）。 */
  private void placeHintRandomly() {
    TextView text = hintText;
    if (text == null) return;
    View parent = (View) text.getParent();
    if (parent == null) return;
    int w = parent.getWidth();
    int h = parent.getHeight();
    if (w <= 0 || h <= 0) return;
    int margin = dp(28);
    int textW = text.getWidth();
    int textH = text.getHeight();
    if (textW <= 0 || textH <= 0) {
      text.measure(android.view.View.MeasureSpec.UNSPECIFIED, android.view.View.MeasureSpec.UNSPECIFIED);
      textW = text.getMeasuredWidth();
      textH = text.getMeasuredHeight();
    }
    int maxX = Math.max(0, w - margin * 2 - textW);
    int maxY = Math.max(0, h - margin * 2 - textH);
    int x = margin + (maxX == 0 ? 0 : random.nextInt(maxX + 1));
    int y = margin + (maxY == 0 ? 0 : random.nextInt(maxY + 1));
    text.setX(x);
    text.setY(y);
  }

  private int dp(int v) {
    return (int) (v * getResources().getDisplayMetrics().density + 0.5f);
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
    if (hintText != null) {
      // 首帧布局完成后先放一次，随后每 5 秒换一个随机位置。
      hintText.post(new Runnable() {
        @Override public void run() {
          placeHintRandomly();
        }
      });
      handler.removeCallbacks(moveHint);
      handler.postDelayed(moveHint, HINT_MOVE_INTERVAL_MS);
    }
    Log.i(TAG, "onResume");
  }

  @Override protected void onPause() {
    handler.removeCallbacks(moveHint);
    super.onPause();
  }

  @Override protected void onStop() {
    showing = false;
    super.onStop();
  }

  @Override protected void onDestroy() {
    handler.removeCallbacks(moveHint);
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
