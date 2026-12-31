package com.ycode.phonekeeper;

import android.app.Activity;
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

/** AI 接管子页：接管时自动降亮度、静音的声音控件；恢复默认值只重置本组四个键。 */
public class AiTakeoverActivity extends Activity {
  private PhoneSettings settingsStore;
  private TextView brightnessPercentText;
  private TextView soundPercentText;
  private Switch dimSwitch;
  private Switch silenceSwitch;
  private SeekBar brightnessBar;
  private SeekBar soundBar;
  private boolean updatingControls = false;
  private boolean dimDragging = false;
  private boolean soundDragging = false;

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
    LinearLayout root = Ui.pageContent(this, "AI 接管");
    LinearLayout card = Ui.card(this);
    card.addView(Ui.cardTitle(this, "AI 接管时"));
    card.addView(Ui.body(this,
        "AI 会话控制手机期间自动调整以下项目，接管结束、超时或服务停止后恢复原样；不影响画面采集和声音采集。", 8));

    dimSwitch = Ui.styledSwitch(this, "降低屏幕亮度");
    card.addView(dimSwitch);
    brightnessPercentText = Ui.percentLabel(this);
    card.addView(brightnessPercentText);
    brightnessBar = Ui.seekBar(this);
    card.addView(brightnessBar);
    card.addView(Ui.body(this, "0% 为最低亮度；需开启「修改系统设置」权限，未开启时只跳过亮度调整，静音仍生效。", 2));

    card.addView(Ui.divider(this));

    silenceSwitch = Ui.styledSwitch(this, "静音全部声音");
    card.addView(silenceSwitch);
    soundPercentText = Ui.percentLabel(this);
    card.addView(soundPercentText);
    soundBar = Ui.seekBar(this);
    card.addView(soundBar);
    card.addView(Ui.body(this,
        "0% 为静音，包含闹钟；覆盖媒体、铃声、通知、系统与闹钟等所有可控声音通道。静音只改输出音量，不影响画面和声音采集。", 2));

    Button reset = Ui.actionButton(this, "恢复默认值", android.graphics.Color.rgb(43, 58, 84));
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
    dimSwitch.setOnCheckedChangeListener(new android.widget.CompoundButton.OnCheckedChangeListener() {
      @Override public void onCheckedChanged(android.widget.CompoundButton buttonView, boolean isChecked) {
        if (updatingControls) return;
        saveSettings();
      }
    });
    silenceSwitch.setOnCheckedChangeListener(new android.widget.CompoundButton.OnCheckedChangeListener() {
      @Override public void onCheckedChanged(android.widget.CompoundButton buttonView, boolean isChecked) {
        if (updatingControls) return;
        saveSettings();
      }
    });
    brightnessBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
      @Override public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
        if (dimDragging || fromUser) brightnessPercentText.setText(progress + "%");
      }
      @Override public void onStartTrackingTouch(SeekBar seekBar) {
        dimDragging = true;
      }
      @Override public void onStopTrackingTouch(SeekBar seekBar) {
        dimDragging = false;
        saveSettings();
      }
    });
    soundBar.setOnSeekBarChangeListener(new SeekBar.OnSeekBarChangeListener() {
      @Override public void onProgressChanged(SeekBar seekBar, int progress, boolean fromUser) {
        if (soundDragging || fromUser) soundPercentText.setText(progress + "%");
      }
      @Override public void onStartTrackingTouch(SeekBar seekBar) {
        soundDragging = true;
      }
      @Override public void onStopTrackingTouch(SeekBar seekBar) {
        soundDragging = false;
        saveSettings();
      }
    });
  }

  private void applySettingsToControls(JSONObject settings) {
    updatingControls = true;
    try {
      if (!dimDragging) {
        int percent = settings.optInt(PhoneSettings.KEY_BRIGHTNESS_PERCENT, 0);
        dimSwitch.setChecked(settings.optBoolean(PhoneSettings.KEY_DIM_SCREEN, true));
        brightnessBar.setProgress(percent);
        brightnessPercentText.setText(percent + "%");
      }
      if (!soundDragging) {
        int percent = settings.optInt(PhoneSettings.KEY_SOUND_VOLUME_PERCENT, 0);
        silenceSwitch.setChecked(settings.optBoolean(PhoneSettings.KEY_SILENCE_SOUNDS, true));
        soundBar.setProgress(percent);
        soundPercentText.setText(percent + "%");
      }
    } finally {
      updatingControls = false;
    }
  }

  private void saveSettings() {
    JSONObject next = new JSONObject();
    try {
      next.put(PhoneSettings.KEY_DIM_SCREEN, dimSwitch.isChecked());
      next.put(PhoneSettings.KEY_BRIGHTNESS_PERCENT, brightnessBar.getProgress());
      next.put(PhoneSettings.KEY_SILENCE_SOUNDS, silenceSwitch.isChecked());
      next.put(PhoneSettings.KEY_SOUND_VOLUME_PERCENT, soundBar.getProgress());
      settingsStore.update(next);
      brightnessPercentText.setText(brightnessBar.getProgress() + "%");
      soundPercentText.setText(soundBar.getProgress() + "%");
      KeepAwakeService.requestSettingsReconcile();
    } catch (Throwable t) {
      Toast.makeText(this, t.getMessage() == null ? "保存设置失败" : t.getMessage(), Toast.LENGTH_SHORT).show();
      applySettingsToControls(settingsStore.read());
    }
  }

  /** 恢复默认值只重置 AI 接管本组的四个键，屏保设置保持不变。 */
  private void resetDefaults() {
    try {
      JSONObject patch = new JSONObject();
      patch.put(PhoneSettings.KEY_DIM_SCREEN, true);
      patch.put(PhoneSettings.KEY_BRIGHTNESS_PERCENT, 0);
      patch.put(PhoneSettings.KEY_SILENCE_SOUNDS, true);
      patch.put(PhoneSettings.KEY_SOUND_VOLUME_PERCENT, 0);
      dimDragging = false;
      soundDragging = false;
      applySettingsToControls(settingsStore.update(patch));
      KeepAwakeService.requestSettingsReconcile();
    } catch (Throwable t) {
      Toast.makeText(this, t.getMessage() == null ? "恢复默认值失败" : t.getMessage(), Toast.LENGTH_SHORT).show();
    }
  }
}
