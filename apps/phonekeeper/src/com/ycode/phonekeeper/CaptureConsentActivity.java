package com.ycode.phonekeeper;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.media.projection.MediaProjectionManager;
import android.os.Bundle;

/** 透明授权入口：拉起系统屏幕录制确认框并把结果回传给保活服务。 */
public class CaptureConsentActivity extends Activity {
  private static final int REQUEST_CAPTURE = 3001;
  private boolean launched = false;

  @Override protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    if (savedInstanceState == null) {
      launchConsent();
    }
  }

  private void launchConsent() {
    if (launched) return;
    launched = true;
    try {
      MediaProjectionManager manager =
          (MediaProjectionManager) getSystemService(Context.MEDIA_PROJECTION_SERVICE);
      if (manager == null) {
        deliver(RESULT_CANCELED, null);
        return;
      }
      startActivityForResult(manager.createScreenCaptureIntent(), REQUEST_CAPTURE);
    } catch (Throwable t) {
      deliver(RESULT_CANCELED, null);
    }
  }

  @Override protected void onActivityResult(int requestCode, int resultCode, Intent data) {
    super.onActivityResult(requestCode, resultCode, data);
    if (requestCode == REQUEST_CAPTURE) {
      deliver(resultCode, data);
    }
  }

  private void deliver(int resultCode, Intent data) {
    KeepAwakeService.deliverCaptureConsent(resultCode, data);
    finish();
    overridePendingTransition(0, 0);
  }
}
