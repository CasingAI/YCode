package com.ycode.phonekeeper;

import android.app.Activity;
import android.content.Intent;
import android.graphics.Color;
import android.os.Bundle;
import android.os.Handler;
import android.view.View;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.SeekBar;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;
import org.json.JSONObject;

/** 屏保子页：总开关、亮度、提示文字与立即预览；恢复默认值只重置屏保三个键。 */
public class ScreensaverSettingsActivity extends Activity {
  private PhoneSettings settingsStore;
  private Switch enabledSwitch;
  private Switch hintSwitch;
  private SeekBar brightnessBar;
  private TextView brightnessPercentText;
  private boolean updatingControls = false;
  private boolean brightnessDragging = false;

  private final Handler handler = new Handler();
  private final Runnable refresher = new Runnable() {
    @Override public void run() {
      // 外部（AI）修改设置后，在用户没有拖动时刷新图形控件显示。
      applySettingsToControls(settingsStore.read());
      handler.postDelayed(this, 1500);
    }
  };

  @Override protected void onCreate(Bundle saved) {
    super.onCreate(saved);
    settingsStore = new PhoneSettings(this);
    LinearLayout root = Ui.pageContent(this, "屏保");
    LinearLayout card = Ui.card(this);
    card.addView(Ui.cardTitle(this, "屏保"));
    card.addView(Ui.body(this,
        "插电且无操作达到系统屏幕超时、未锁屏时进入低亮度屏保；屏保为纯黑底，轻触屏幕任意位置退出，"
            + "按电源键立即息屏。关闭总开关后闲置按系统默认规则息屏。", 8));

    enabledSwitch = Ui.styledSwitch(this, "启用屏保");
    card.addView(enabledSwitch);

    brightnessPercentText = Ui.percentLabel(this);
    card.addView(brightnessPercentText);
    brightnessBar = Ui.seekBar(this);
    card.addView(brightnessBar);
    card.addView(Ui.body(this, "屏保亮度 0～100%，默认 6%。", 2));

    card.addView(Ui.divider(this));

    hintSwitch = Ui.styledSwitch(this, "显示提示文字");
    card.addView(hintSwitch);
    card.addView(Ui.body(this,
        "开启时在纯黑底上以浅灰显示一句「现在处在屏保模式」，每 5 秒在屏幕上随机换一个位置，"
            + "方便远程截图识别屏保状态，也避免同一位置长期静止；关闭后完全纯黑。", 2));

    Button preview = Ui.actionButton(this, "立即预览", Color.rgb(48, 82, 144));
    preview.setOnClickListener(new View.OnClickListener() {
      @Override public void onClick(View v) {
        startActivity(new Intent(ScreensaverSettingsActivity.this, ScreensaverActivity.class));
      }
    });
    card.addView(preview);

    Button reset = Ui.actionButton(this, "恢复默认值", Color.rgb(43, 58, 84));
    reset.setOnClickListener(new View.OnClickListener() {
      @Override public void onClick(View v) { resetDefaults(); }
    });
    card.addView(reset);
    root.addView(card);

    applySettingsToControls(settingsStore.read());
    attachControlListeners();
  }

  @Override protected void onResume() {
    super.onResume();
    handler.post(refresher);
  }

  @Override protected void onPause() {
    handler.removeCallbacks(refresher);
    super.onPause();
  }

  private void attachControlListeners() {
    enabledSwitch.setOnCheckedChangeListener(new android.widget.CompoundButton.OnCheckedChangeListener() {
      @Override public void onCheckedChanged(android.widget.CompoundButton buttonView, boolean isChecked) {
        if (updatingControls) return;
        saveSettings();
      }
    });
    hintSwitch.setOnCheckedChangeListener(new android.widget.CompoundButton.OnCheckedChangeListener() {
      @Override public void onCheckedChanged(android.widget.CompoundButton buttonView, boolean isChecked) {
        if (updatingControls) return;
        saveSettings();
      }
    });
    brightnessBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
      @Override public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
        if (brightnessDragging || fromUser) brightnessPercentText.setText(progress + "%");
      }
      @Override public void onStartTrackingTouch(SeekBar seekBar) {
        brightnessDragging = true;
      }
      @Override public void onStopTrackingTouch(SeekBar seekBar) {
        brightnessDragging = false;
        saveSettings();
      }
    });
  }

  private void applySettingsToControls(JSONObject settings) {
    updatingControls = true;
    try {
      if (!brightnessDragging) {
        int percent = settings.optInt(PhoneSettings.KEY_SCREENSAVER_BRIGHTNESS_PERCENT, 6);
        enabledSwitch.setChecked(settings.optBoolean(PhoneSettings.KEY_SCREENSAVER_ENABLED, true));
        hintSwitch.setChecked(settings.optBoolean(PhoneSettings.KEY_SCREENSAVER_SHOW_HINT, true));
        brightnessBar.setProgress(percent);
        brightnessPercentText.setText(percent + "%");
      }
    } finally {
      updatingControls = false;
    }
  }

  private void saveSettings() {
    JSONObject next = new JSONObject();
    try {
      next.put(PhoneSettings.KEY_SCREENSAVER_ENABLED, enabledSwitch.isChecked());
      next.put(PhoneSettings.KEY_SCREENSAVER_BRIGHTNESS_PERCENT, brightnessBar.getProgress());
      next.put(PhoneSettings.KEY_SCREENSAVER_SHOW_HINT, hintSwitch.isChecked());
      settingsStore.update(next);
      brightnessPercentText.setText(brightnessBar.getProgress() + "%");
    } catch (Throwable t) {
      Toast.makeText(this, t.getMessage() == null ? "保存设置失败" : t.getMessage(), Toast.LENGTH_SHORT).show();
      applySettingsToControls(settingsStore.read());
    }
  }

  /** 恢复默认值只重置屏保本组的三个键，AI 接管设置保持不变。 */
  private void resetDefaults() {
    try {
      JSONObject patch = new JSONObject();
      patch.put(PhoneSettings.KEY_SCREENSAVER_ENABLED, true);
      patch.put(PhoneSettings.KEY_SCREENSAVER_BRIGHTNESS_PERCENT, 6);
      patch.put(PhoneSettings.KEY_SCREENSAVER_SHOW_HINT, true);
      brightnessDragging = false;
      applySettingsToControls(settingsStore.update(patch));
    } catch (Throwable t) {
      Toast.makeText(this, t.getMessage() == null ? "恢复默认值失败" : t.getMessage(), Toast.LENGTH_SHORT).show();
    }
  }
}
