package com.ycode.phonekeeper;

import android.app.Activity;
import android.os.Bundle;
import android.os.Handler;
import android.widget.LinearLayout;
import android.widget.TextView;

/** 配对子页：配对状态与密钥说明。 */
public class PairingActivity extends Activity {
  private TextView pairingDetail;

  private final Handler handler = new Handler();
  private final Runnable refresher = new Runnable() {
    @Override public void run() {
      refresh();
      handler.postDelayed(this, 1500);
    }
  };

  @Override protected void onCreate(Bundle saved) {
    super.onCreate(saved);
    LinearLayout root = Ui.pageContent(this, "配对");
    LinearLayout card = Ui.card(this);
    card.addView(Ui.cardTitle(this, "配对"));
    pairingDetail = Ui.body(this, "", 8);
    card.addView(pairingDetail);
    card.addView(Ui.body(this,
        "远程唤醒、启动应用、读写设置与 AI 接管通知都使用配对密钥签名认证；不提供 shell 或任意命令执行，"
            + "不申请设备管理员，不解除锁屏。", 8));
    root.addView(card);
  }

  @Override protected void onResume() {
    super.onResume();
    handler.post(refresher);
  }

  @Override protected void onPause() {
    handler.removeCallbacks(refresher);
    super.onPause();
  }

  private boolean isPaired() {
    String pairKey = getSharedPreferences(CompanionServer.PAIR_PREF, MODE_PRIVATE)
        .getString(CompanionServer.PAIR_KEY, "");
    return pairKey != null && pairKey.matches("[0-9a-f]{64}");
  }

  private void refresh() {
    boolean paired = isPaired();
    pairingDetail.setText(paired
        ? "受控启动应用：已由电脑配对\n配对密钥保存在应用私有空间，升级安装会保留。"
        : "受控启动应用：未配对\n请在电脑端执行安装说明中的配对命令写入 64 位配对密钥。");
    pairingDetail.setTextColor(paired ? Ui.OK : Ui.WARN);
  }
}
