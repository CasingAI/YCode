package com.ycode.phonekeeper;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.Point;
import android.graphics.SurfaceTexture;
import android.hardware.display.DisplayManager;
import android.hardware.display.VirtualDisplay;
import android.media.MediaCodec;
import android.media.MediaCodecInfo;
import android.media.MediaFormat;
import android.media.projection.MediaProjection;
import android.media.projection.MediaProjectionManager;
import android.opengl.EGL14;
import android.opengl.EGLConfig;
import android.opengl.EGLContext;
import android.opengl.EGLDisplay;
import android.opengl.EGLExt;
import android.opengl.EGLSurface;
import android.opengl.GLES11Ext;
import android.opengl.GLES20;
import android.opengl.Matrix;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.util.Log;
import android.view.Display;
import android.view.Surface;
import android.view.WindowManager;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.ArrayDeque;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * 配套软件的共享屏幕采集核心与可替换编码器。
 *
 * 采集核心只持有一次 MediaProjection 和一个按手机原生显示分辨率创建的
 * VirtualDisplay，持续把最新画面更新到 SurfaceTexture。视频编码器是可创建、
 * 替换、拆除的消费者；原始画面服务直接读取同一纹理，因此切换串流参数、
 * 编码器重连、预览隐藏都不会影响 AI 的原始截图。
 */
final class ScreenCaptureEngine {
  static final String TAG = "YCodeCapture";

  static final class Config {
    final int width;
    final int height;
    final int bitrateBps;
    final int fps;
    final String codec; // h264 / hevc

    Config(int width, int height, int bitrateBps, int fps, String codec) {
      this.width = width;
      this.height = height;
      this.bitrateBps = bitrateBps;
      this.fps = fps;
      this.codec = codec;
    }
  }

  static final class Meta {
    final int width;
    final int height;
    final String codec;
    final int fps;
    final int bitrateBps;
    Meta(int width, int height, String codec, int fps, int bitrateBps) {
      this.width = width;
      this.height = height;
      this.codec = codec;
      this.fps = fps;
      this.bitrateBps = bitrateBps;
    }
  }

  static final class RawFrame {
    final int width;
    final int height;
    final byte[] rgba;
    final long tsUs;
    final boolean fresh;

    RawFrame(int width, int height, byte[] rgba, long tsUs, boolean fresh) {
      this.width = width;
      this.height = height;
      this.rgba = rgba;
      this.tsUs = tsUs;
      this.fresh = fresh;
    }
  }

  interface Listener {
    void onReady(Meta meta);
    void onFrame(boolean keyframe, long ptsUs, byte[] annexB);
    void onError(String message);
  }

  private final KeepAwakeService service;
  private final MediaProjectionManager projectionManager;
  private final Object lock = new Object();

  private MediaProjection projection;
  private Core core;
  private Session active;
  private boolean consentPending = false;
  private int consentResultCode = 0;
  private Intent consentResultData = null;
  private boolean consentDone = false;
  private int lastSynergyMode = -1;

  ScreenCaptureEngine(KeepAwakeService service) {
    this.service = service;
    this.projectionManager =
        (MediaProjectionManager) service.getSystemService(Context.MEDIA_PROJECTION_SERVICE);
    this.lastSynergyMode = readSynergyMode();
  }

  private int readSynergyMode() {
    try {
      return Settings.Secure.getInt(service.getContentResolver(), "synergy_mode", 0);
    } catch (Throwable ignored) {
      return 0;
    }
  }

  /**
   * 小米互联/协同会话开始或结束时，系统会重建虚拟显示的镜像层；
   * 已存在的采集显示可能收不到新帧，且不会收到 MediaProjection.onStop。
   * 检测到切换后主动重建采集显示，不要求用户重新授权。
   */
  void refreshSynergyMode() {
    int current = readSynergyMode();
    Core target;
    synchronized (lock) {
      if (current == lastSynergyMode) return;
      int previous = lastSynergyMode;
      lastSynergyMode = current;
      target = core;
      // 小米互联开始投屏时已有采集显示仍能继续出帧，主动重建反而会在授权令牌
      // 切换瞬间破坏可用显示；只有投屏结束会移除镜像输出，需要延时等系统拆除完成。
      if (target != null && previous == 1 && current == 0) {
        target.requestHealthRebuild("synergy_mode 1->0", 500);
      }
    }
  }

  /** 屏幕由灭变亮时预期会产生新画面；迟迟收不到则重建采集显示。 */
  void onScreenTurnedOn() {
    Core target;
    synchronized (lock) { target = core; }
    if (target != null) target.expectFrameSoon("screen_on");
  }

  /** 启动应用等明确会改变屏幕的操作，确保随后的截图拿到操作后的真实画面。 */
  void onExpectedScreenChange(String reason) {
    Core target;
    synchronized (lock) { target = core; }
    if (target != null) target.expectFrameSoon(reason);
  }

  /** 由授权 Activity 回调。 */
  void deliverConsent(int resultCode, Intent data) {
    synchronized (lock) {
      consentResultCode = resultCode;
      consentResultData = data;
      consentDone = true;
      consentPending = false;
      lock.notifyAll();
    }
  }

  private void requestConsentLocked() {
    if (consentPending || consentDone) return;
    consentPending = true;
    service.requestCaptureConsent();
  }

  private MediaProjection obtainProjectionLocked() throws Exception {
    if (projection != null) return projection;
    if (!consentDone) {
      requestConsentLocked();
      long deadline = System.currentTimeMillis() + 60_000L;
      while (!consentDone) {
        long left = deadline - System.currentTimeMillis();
        if (left <= 0) throw new IllegalStateException("等待手机确认屏幕录制授权超时");
        lock.wait(Math.min(left, 500));
      }
    }
    Intent data = consentResultData;
    int result = consentResultCode;
    // 结果消费一次：后续若重新需要授权必须再次由用户确认。
    consentDone = false;
    consentResultData = null;
    consentResultCode = 0;
    if (result != Activity.RESULT_OK || data == null) {
      throw new IllegalStateException("手机拒绝了屏幕录制授权");
    }
    final MediaProjection created = projectionManager.getMediaProjection(result, data);
    if (created == null) throw new IllegalStateException("无法创建屏幕录制会话");
    created.registerCallback(new MediaProjection.Callback() {
      @Override public void onStop() {
        onProjectionStopped(created);
      }
    }, new Handler(Looper.getMainLooper()));
    projection = created;
    return projection;
  }

  private void onProjectionStopped(MediaProjection stopped) {
    Core oldCore;
    Session oldSession;
    synchronized (lock) {
      if (projection != stopped) return;
      projection = null;
      oldCore = core;
      core = null;
      oldSession = active;
      active = null;
      if (oldSession != null) oldSession.fail("系统已停止屏幕录制");
      if (oldCore != null) oldCore.signalFailure("系统已停止屏幕录制");
    }
    if (oldSession != null) oldSession.stop();
    if (oldCore != null) oldCore.stopIfSignaled();
  }

  /** 手机原生显示分辨率，不依赖投屏或预览是否启动。 */
  int[] screenSize() {
    try {
      WindowManager wm = (WindowManager) service.getSystemService(Context.WINDOW_SERVICE);
      Display display = wm == null ? null : wm.getDefaultDisplay();
      if (display != null) {
        Point size = new Point();
        display.getRealSize(size);
        if (size.x > 0 && size.y > 0) return new int[] {size.x, size.y};
      }
    } catch (Throwable t) {
      Log.w(TAG, "window size fallback", t);
    }
    android.util.DisplayMetrics metrics = service.getResources().getDisplayMetrics();
    return new int[] {metrics.widthPixels, metrics.heightPixels};
  }

  private Core ensureCoreLocked() throws Exception {
    if (core != null && core.isRunning()) return core;
    if (core != null) {
      core.stop();
      core = null;
    }
    int[] size = screenSize();
    int dpi = service.getResources().getDisplayMetrics().densityDpi;
    for (int attempt = 0; attempt < 2; attempt++) {
      MediaProjection p = obtainProjectionLocked();
      try {
        Core created = new Core(p, size[0], size[1], dpi);
        core = created;
        created.start();
        return created;
      } catch (SecurityException | IllegalStateException first) {
        if (attempt == 0 && projection == p) {
          // Android 14+ 授权令牌可能只能创建一次 VirtualDisplay，换一份新授权重试。
          Log.w(TAG, "projection core failed, request fresh consent", first);
          try { p.stop(); } catch (Throwable ignored) {}
          projection = null;
          continue;
        }
        throw first;
      }
    }
    throw new IllegalStateException("无法启动屏幕采集");
  }

  /** 开始编码配置指定的画面；只替换编码器，采集核心保持存活。 */
  Session start(Config config, Listener listener) throws Exception {
    refreshSynergyMode();
    synchronized (lock) {
      if (active != null) stopSessionLocked(active);
      Core c = ensureCoreLocked();
      Session session = new Session(c, config, listener);
      session.start();
      active = session;
      return session;
    }
  }

  void stopSession(Session session) {
    synchronized (lock) {
      if (session == null) return;
      if (active == session) {
        active = null;
        session.stop();
      }
    }
  }

  private void stopSessionLocked(Session session) {
    if (active == session) active = null;
    session.stop();
  }

  void requestKeyframe(Session session) {
    if (session != null) session.requestKeyframe();
  }

  /** 从共享采集核心取一帧原始 RGBA 画面，与编码连接/参数完全无关。 */
  RawFrame captureRaw(long barrierUs, int timeoutMs) throws Exception {
    refreshSynergyMode();
    Core c;
    synchronized (lock) {
      c = ensureCoreLocked();
    }
    return c.requestRaw(barrierUs, timeoutMs);
  }

  void shutdown() {
    Session oldSession;
    Core oldCore;
    MediaProjection oldProjection;
    synchronized (lock) {
      oldSession = active;
      active = null;
      oldCore = core;
      core = null;
      oldProjection = projection;
      projection = null;
      if (oldSession != null) oldSession.fail("采集服务已停止");
      if (oldSession != null) oldSession.stop();
      if (oldCore != null) oldCore.stop();
    }
    if (oldProjection != null) {
      try { oldProjection.stop(); } catch (Throwable ignored) {}
    }
    synchronized (lock) {
      if (consentPending) lock.notifyAll();
    }
  }

  private static void joinQuietly(Thread t, long timeoutMs) {
    if (t == null || t == Thread.currentThread()) return;
    try { t.join(timeoutMs); } catch (InterruptedException ignored) {}
  }

  /** 持久采集核心：原生分辨率虚拟显示 + SurfaceTexture + EGL 渲染线程。 */
  static final class Core {
    private final MediaProjection projection;
    private final int width;
    private final int height;
    private final int dpi;
    private final Object monitor = new Object();
    private final AtomicBoolean running = new AtomicBoolean(false);
    private final AtomicBoolean frameAvailable = new AtomicBoolean(false);
    private final ArrayDeque<RawRequest> rawQueue = new ArrayDeque<RawRequest>();

    private final FloatBuffer quadPos;
    private final FloatBuffer quadTex;
    private final float[] texMatrix = new float[16];

    private EGLDisplay eglDisplay = EGL14.EGL_NO_DISPLAY;
    private EGLConfig eglConfig;
    private EGLContext eglContext = EGL14.EGL_NO_CONTEXT;
    private EGLSurface eglPbuffer = EGL14.EGL_NO_SURFACE;
    private int program = 0;
    private int aPos = -1;
    private int aTex = -1;
    private int uTexMatrix = -1;
    private int uTex = -1;
    private int textureId = 0;
    private SurfaceTexture surfaceTexture;
    private Surface virtualSurface;
    private VirtualDisplay virtualDisplay;
    private int fbo = 0;
    private int fboTexture = 0;

    private Session encoder;
    private EGLSurface currentWindow = EGL14.EGL_NO_SURFACE;
    private Thread renderThread;

    private boolean hasTexture = false;
    private long latestTsUs = 0;
    private long frameSeq = 0;

    // 采集管线健康状态：系统（如小米互联会话切换）会移除已存在虚拟显示的镜像输出，
    // 此时 VirtualDisplay 对象仍在、MediaProjection 也不会回调 onStop，但纹理不再更新。
    // 通过重建 VirtualDisplay 让系统重新建立镜像输出，不要求用户重新授权。
    private static final int PIPELINE_LIVE = 0;
    private static final int PIPELINE_REBUILD_PENDING = 1;
    private static final int PIPELINE_REBUILD_WAIT = 2;
    private static final int PIPELINE_RECOVERY_FAILED = 3;
    private static final int MAX_REBUILD_ATTEMPTS = 3;
    private volatile int pipelineState = PIPELINE_LIVE;
    private int rebuildAttempts = 0;
    private long rebuildDueNs = 0;
    private String rebuildReason = "";
    private long rebuildBaselineSeq = 0;
    private long rebuildStartUs = 0;
    private long rebuildDeadlineNs = 0;
    private long lastRebuildNs = 0;
    private long lastDisplayCheckNs = 0;
    private final String recoveryError = "手机画面采集未恢复，请点亮手机后重试";

    // 预期会产生新画面的活动（亮屏、启动应用）：到点仍没有新帧就重建采集显示。
    private boolean expectingFrame = false;
    private long expectBaselineSeq = 0;
    private long expectDeadlineNs = 0;
    private String expectReason = "";

    void requestHealthRebuild(String reason, long delayMs) {
      synchronized (monitor) {
        if (!running.get()) return;
        if (pipelineState == PIPELINE_REBUILD_WAIT) return;
        long due = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(Math.max(0L, delayMs));
        if (pipelineState == PIPELINE_REBUILD_PENDING) {
          if (rebuildDueNs == 0 || due < rebuildDueNs) rebuildDueNs = due;
          rebuildReason = reason;
        } else {
          rebuildAttempts = 0;
          rebuildDueNs = due;
          rebuildReason = reason;
          pipelineState = PIPELINE_REBUILD_PENDING;
        }
        monitor.notifyAll();
      }
    }

    void expectFrameSoon(String reason) {
      synchronized (monitor) {
        if (!running.get()) return;
        if (pipelineState == PIPELINE_REBUILD_PENDING || pipelineState == PIPELINE_REBUILD_WAIT) return;
        expectBaselineSeq = frameSeq;
        expectDeadlineNs = System.nanoTime() + TimeUnit.MILLISECONDS.toNanos(500);
        expectReason = reason;
        expectingFrame = true;
        monitor.notifyAll();
      }
    }

    private void performRebuildLocked(String reason) {
      rebuildDueNs = 0;
      if (!running.get()) return;
      rebuildAttempts++;
      try {
        // 先清掉可能排队的旧帧信号，再释放旧显示并重建；重建后只接受重建时刻之后的新帧，
        // 避免旧纹理被当成当前画面。
        frameAvailable.set(false);
        VirtualDisplay old = virtualDisplay;
        virtualDisplay = null;
        if (old != null) {
          try { old.setSurface(null); } catch (Throwable ignored) {}
          try { old.release(); } catch (Throwable ignored) {}
        }
        virtualDisplay = projection.createVirtualDisplay(
            "YCodeCapture", width, height, dpi,
            DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
            virtualSurface, null, new Handler(Looper.getMainLooper()));
        if (virtualDisplay == null) throw new IllegalStateException("createVirtualDisplay returned null");
        long now = System.nanoTime();
        rebuildBaselineSeq = frameSeq;
        rebuildStartUs = now / 1000L;
        rebuildDeadlineNs = now + TimeUnit.MILLISECONDS.toNanos(1000);
        lastRebuildNs = now;
        pipelineState = PIPELINE_REBUILD_WAIT;
        Log.i(TAG, "capture display rebuilt (" + reason + ")");
      } catch (Throwable t) {
        Log.e(TAG, "capture display rebuild failed (" + reason + ")", t);
        pipelineState = PIPELINE_RECOVERY_FAILED;
        rebuildDeadlineNs = 0;
        lastRebuildNs = System.nanoTime();
      }
    }

    /** 系统移除虚拟显示后 Display 会失效，但旧纹理仍留在 GL 中，必须据此排除陈旧帧。 */
    private boolean isDisplayAlive() {
      try {
        VirtualDisplay vd = virtualDisplay;
        if (vd == null) return false;
        Display display = vd.getDisplay();
        return display != null && display.isValid();
      } catch (Throwable ignored) {
        return false;
      }
    }

    private void updatePipeline(long nowNs) {
      synchronized (monitor) {
        if (pipelineState == PIPELINE_LIVE && hasTexture
            && nowNs - lastDisplayCheckNs >= TimeUnit.MILLISECONDS.toNanos(250)) {
          lastDisplayCheckNs = nowNs;
          if (!isDisplayAlive()) {
            // 小米互联切换等场景会直接移除系统侧的镜像显示；此时对象还在但已无输出，
            // 主动重建采集显示，避免后续无屏障取帧把冻结纹理误报成实时画面。
            rebuildAttempts = 0;
            rebuildDueNs = nowNs;
            rebuildReason = "display_lost";
            pipelineState = PIPELINE_REBUILD_PENDING;
            Log.i(TAG, "capture display lost, rebuilding");
          }
        }
        if (expectingFrame) {
          if (frameSeq > expectBaselineSeq) {
            expectingFrame = false;
          } else if (pipelineState == PIPELINE_REBUILD_PENDING || pipelineState == PIPELINE_REBUILD_WAIT) {
            // 已有重建在推进，由重建后的首帧满足预期。
            expectingFrame = false;
          } else if (nowNs >= expectDeadlineNs) {
            expectingFrame = false;
            rebuildDueNs = nowNs;
            rebuildReason = expectReason + "_no_frame";
            pipelineState = PIPELINE_REBUILD_PENDING;
          }
        }
        if (pipelineState == PIPELINE_REBUILD_PENDING && rebuildDueNs != 0 && nowNs >= rebuildDueNs) {
          performRebuildLocked(rebuildReason);
        } else if (pipelineState == PIPELINE_REBUILD_WAIT && nowNs >= rebuildDeadlineNs) {
          pipelineState = PIPELINE_RECOVERY_FAILED;
          lastRebuildNs = nowNs;
          Log.w(TAG, "capture display rebuild produced no frame (" + rebuildReason + ")");
        } else if (pipelineState == PIPELINE_RECOVERY_FAILED
            && rebuildAttempts < MAX_REBUILD_ATTEMPTS
            && nowNs - lastRebuildNs >= TimeUnit.MILLISECONDS.toNanos(300)) {
          // 系统拆除旧镜像输出有延迟，刚重建的显示可能仍收不到帧；自动重试几次，
          // 仍然没有新帧才对外报告采集未恢复。
          rebuildDueNs = nowNs;
          rebuildReason = "retry_after_no_frame";
          pipelineState = PIPELINE_REBUILD_PENDING;
        }
      }
    }

    Core(MediaProjection projection, int width, int height, int dpi) throws Exception {
      this.projection = projection;
      this.width = width;
      this.height = height;
      this.dpi = dpi;
      Matrix.setIdentityM(texMatrix, 0);
      quadPos = ByteBuffer.allocateDirect(8 * 4).order(ByteOrder.nativeOrder()).asFloatBuffer();
      quadPos.put(new float[] {-1f, -1f, 1f, -1f, -1f, 1f, 1f, 1f}).position(0);
      quadTex = ByteBuffer.allocateDirect(8 * 4).order(ByteOrder.nativeOrder()).asFloatBuffer();
      quadTex.put(new float[] {0f, 0f, 1f, 0f, 0f, 1f, 1f, 1f}).position(0);
      try {
        setup(projection, dpi);
      } catch (Exception t) {
        cleanupSetup();
        throw t;
      }
    }

    private void setup(MediaProjection p, int dpi) throws Exception {
      eglDisplay = EGL14.eglGetDisplay(EGL14.EGL_DEFAULT_DISPLAY);
      if (eglDisplay == EGL14.EGL_NO_DISPLAY) throw new IllegalStateException("EGL display unavailable");
      int[] version = new int[2];
      if (!EGL14.eglInitialize(eglDisplay, version, 0, version, 1)) {
        throw new IllegalStateException("EGL init failed");
      }
      eglConfig = chooseConfig();
      eglContext = EGL14.eglCreateContext(eglDisplay, eglConfig, EGL14.EGL_NO_CONTEXT,
          new int[] {EGL14.EGL_CONTEXT_CLIENT_VERSION, 2, EGL14.EGL_NONE}, 0);
      if (eglContext == EGL14.EGL_NO_CONTEXT) throw new IllegalStateException("EGL context failed");
      eglPbuffer = EGL14.eglCreatePbufferSurface(eglDisplay, eglConfig,
          new int[] {EGL14.EGL_WIDTH, 1, EGL14.EGL_HEIGHT, 1, EGL14.EGL_NONE}, 0);
      if (!EGL14.eglMakeCurrent(eglDisplay, eglPbuffer, eglPbuffer, eglContext)) {
        throw new IllegalStateException("EGL makeCurrent failed");
      }
      int[] textures = new int[1];
      GLES20.glGenTextures(1, textures, 0);
      textureId = textures[0];
      GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, textureId);
      GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_LINEAR);
      GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_LINEAR);
      GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_S, GLES20.GL_CLAMP_TO_EDGE);
      GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, GLES20.GL_TEXTURE_WRAP_T, GLES20.GL_CLAMP_TO_EDGE);
      compileProgram();

      surfaceTexture = new SurfaceTexture(textureId);
      surfaceTexture.setDefaultBufferSize(width, height);
      // 采集核心运行在没有 Looper 的线程上，单参数监听会让首帧后不再收到帧回调，画面冻结在初始帧；
      // 显式绑定主线程 Looper 才能持续收到新帧回调，让原始截图和视频编码共享同一份实时画面。
      surfaceTexture.setOnFrameAvailableListener(new SurfaceTexture.OnFrameAvailableListener() {
        @Override public void onFrameAvailable(SurfaceTexture st) {
          synchronized (monitor) {
            frameAvailable.set(true);
            monitor.notifyAll();
          }
        }
      }, new Handler(Looper.getMainLooper()));
      virtualSurface = new Surface(surfaceTexture);
      virtualDisplay = p.createVirtualDisplay(
          "YCodeCapture", width, height, dpi,
          DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
          virtualSurface, null, new Handler(Looper.getMainLooper()));
      if (virtualDisplay == null) throw new IllegalStateException("无法创建屏幕采集显示");
      EGL14.eglMakeCurrent(eglDisplay, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT);
    }

    private EGLConfig chooseConfig() throws Exception {
      int[] attrs = new int[] {
        EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
        EGL14.EGL_RED_SIZE, 8,
        EGL14.EGL_GREEN_SIZE, 8,
        EGL14.EGL_BLUE_SIZE, 8,
        EGL14.EGL_ALPHA_SIZE, 8,
        EGL14.EGL_NONE
      };
      EGLConfig[] configs = new EGLConfig[1];
      int[] count = new int[1];
      if (!EGL14.eglChooseConfig(eglDisplay, attrs, 0, configs, 0, 1, count, 0) || count[0] == 0) {
        int[] fallback = new int[] {
          EGL14.EGL_RENDERABLE_TYPE, EGL14.EGL_OPENGL_ES2_BIT,
          EGL14.EGL_RED_SIZE, 8,
          EGL14.EGL_GREEN_SIZE, 8,
          EGL14.EGL_BLUE_SIZE, 8,
          EGL14.EGL_NONE
        };
        if (!EGL14.eglChooseConfig(eglDisplay, fallback, 0, configs, 0, 1, count, 0) || count[0] == 0) {
          throw new IllegalStateException("EGL config unavailable");
        }
      }
      return configs[0];
    }

    private void compileProgram() throws Exception {
      String vertex = "attribute vec4 aPos; attribute vec4 aTex; uniform mat4 uTexMatrix; varying vec2 vTex;"
          + "void main(){ gl_Position = aPos; vTex = (uTexMatrix * aTex).xy; }";
      String fragment = "#extension GL_OES_EGL_image_external : require\n"
          + "precision mediump float; varying vec2 vTex; uniform samplerExternalOES sTex;"
          + "void main(){ gl_FragColor = texture2D(sTex, vTex); }";
      int vs = compileShader(GLES20.GL_VERTEX_SHADER, vertex);
      int fs = compileShader(GLES20.GL_FRAGMENT_SHADER, fragment);
      program = GLES20.glCreateProgram();
      GLES20.glAttachShader(program, vs);
      GLES20.glAttachShader(program, fs);
      GLES20.glLinkProgram(program);
      int[] linked = new int[1];
      GLES20.glGetProgramiv(program, GLES20.GL_LINK_STATUS, linked, 0);
      if (linked[0] == 0) throw new IllegalStateException("shader link failed: " + GLES20.glGetProgramInfoLog(program));
      aPos = GLES20.glGetAttribLocation(program, "aPos");
      aTex = GLES20.glGetAttribLocation(program, "aTex");
      uTexMatrix = GLES20.glGetUniformLocation(program, "uTexMatrix");
      uTex = GLES20.glGetUniformLocation(program, "sTex");
    }

    private static int compileShader(int type, String source) {
      int shader = GLES20.glCreateShader(type);
      GLES20.glShaderSource(shader, source);
      GLES20.glCompileShader(shader);
      int[] ok = new int[1];
      GLES20.glGetShaderiv(shader, GLES20.GL_COMPILE_STATUS, ok, 0);
      if (ok[0] == 0) throw new IllegalStateException("shader compile failed: " + GLES20.glGetShaderInfoLog(shader));
      return shader;
    }

    void start() {
      running.set(true);
      renderThread = new Thread(new Runnable() {
        @Override public void run() { renderLoop(); }
      }, "ycode-capture-render");
      renderThread.start();
    }

    boolean isRunning() {
      return running.get();
    }

    /** 编码线程调用：为当前编码器的输入 Surface 创建 EGL 窗口并登记。 */
    EGLSurface attachEncoder(Surface inputSurface) throws Exception {
      EGLSurface window = EGL14.eglCreateWindowSurface(eglDisplay, eglConfig, inputSurface,
          new int[] {EGL14.EGL_NONE}, 0);
      if (window == EGL14.EGL_NO_SURFACE) throw new IllegalStateException("EGL encoder surface failed");
      return window;
    }

    void setEncoder(Session session, EGLSurface window) {
      synchronized (monitor) {
        encoder = session;
        monitor.notifyAll();
      }
    }

    RawFrame requestRaw(long barrierUs, int timeoutMs) throws Exception {
      RawRequest request = new RawRequest(barrierUs, timeoutMs);
      synchronized (monitor) {
        if (!running.get()) throw new IllegalStateException("屏幕采集尚未就绪");
        rawQueue.add(request);
        monitor.notifyAll();
      }
      synchronized (request) {
        long waitMs = Math.max(100L, timeoutMs) + 2500L;
        long deadline = System.currentTimeMillis() + waitMs;
        while (!request.done) {
          long left = deadline - System.currentTimeMillis();
          if (left <= 0) break;
          try { request.wait(left); } catch (InterruptedException e) {
            Thread.currentThread().interrupt();
            break;
          }
        }
        if (!request.done) throw new IllegalStateException("等待手机原始画面超时");
        if (request.error != null) throw new IllegalStateException(request.error);
        return request.frame;
      }
    }

    private static final class RawRequest {
      final long barrierUs;
      final long timeoutMs;
      final long createdNs;
      final long deadlineNs;
      boolean rebuildTriggered;
      RawFrame frame;
      String error;
      boolean done;
      RawRequest(long barrierUs, int timeoutMs) {
        this.barrierUs = barrierUs;
        this.timeoutMs = timeoutMs;
        this.createdNs = System.nanoTime();
        this.deadlineNs = this.createdNs + TimeUnit.MILLISECONDS.toNanos(Math.max(50, timeoutMs));
      }
      void complete(RawFrame frame) {
        this.frame = frame;
        this.done = true;
        synchronized (this) { notifyAll(); }
      }
      void fail(String error) {
        this.error = error;
        this.done = true;
        synchronized (this) { notifyAll(); }
      }
    }

    private void renderLoop() {
      try {
        if (!EGL14.eglMakeCurrent(eglDisplay, eglPbuffer, eglPbuffer, eglContext)) {
          throw new IllegalStateException("render EGL makeCurrent failed");
        }
        long nextEncodeNs = System.nanoTime();
        while (running.get()) {
          Session enc;
          synchronized (monitor) { enc = encoder; }
          if (enc != null && !enc.isRunning()) {
            detachEncoder(enc);
            enc = null;
          }
          if (frameAvailable.getAndSet(false)) {
            try {
              surfaceTexture.updateTexImage();
              surfaceTexture.getTransformMatrix(texMatrix);
              long ts = surfaceTexture.getTimestamp();
              long tsUs = ts > 0 ? ts / 1000L : System.nanoTime() / 1000L;
              synchronized (monitor) {
                // 重建前已排队的旧帧时间戳早于重建时刻，不算新画面。
                boolean stale = pipelineState == PIPELINE_REBUILD_WAIT && tsUs < rebuildStartUs - 100_000L;
                if (!stale) {
                  latestTsUs = tsUs;
                  hasTexture = true;
                  frameSeq++;
                  if (pipelineState == PIPELINE_REBUILD_WAIT && frameSeq > rebuildBaselineSeq) {
                    pipelineState = PIPELINE_LIVE;
                    rebuildDeadlineNs = 0;
                    rebuildAttempts = 0;
                  }
                  if (expectingFrame && frameSeq > expectBaselineSeq) expectingFrame = false;
                }
              }
            } catch (Throwable t) {
              Log.w(TAG, "updateTexImage failed", t);
            }
          }
          updatePipeline(System.nanoTime());
          RawRequest[] pending;
          synchronized (monitor) { pending = rawQueue.toArray(new RawRequest[0]); }
          processRawRequests(pending);
          if (enc != null && enc.isRunning()) {
            long now = System.nanoTime();
            if (now >= nextEncodeNs) {
              drawEncoder(enc);
              long intervalNs = 1_000_000_000L / Math.max(1, enc.config.fps);
              nextEncodeNs += intervalNs;
              if (nextEncodeNs < now - intervalNs * 4) nextEncodeNs = now + intervalNs;
            }
          }
          long waitMs = 50L;
          synchronized (monitor) {
            if (!rawQueue.isEmpty() || expectingFrame || pipelineState != PIPELINE_LIVE) waitMs = 20L;
          }
          if (enc != null && enc.isRunning()) {
            long leftNs = nextEncodeNs - System.nanoTime();
            long leftMs = Math.max(1L, TimeUnit.NANOSECONDS.toMillis(leftNs));
            waitMs = Math.min(waitMs, leftMs);
          }
          synchronized (monitor) {
            if (!running.get()) break;
            if (frameAvailable.get()) continue;
            if (encoder != null && !encoder.isRunning()) continue;
            try { monitor.wait(Math.max(1L, waitMs)); } catch (InterruptedException ignored) {}
          }
        }
      } catch (Throwable t) {
        if (running.get()) {
          Log.e(TAG, "render loop failed", t);
          failPending("原始画面获取失败: " + t.getMessage());
        }
      } finally {
        Session enc;
        synchronized (monitor) { enc = encoder; }
        if (enc != null) {
          Session current = enc;
          detachEncoderOnRenderThread(current);
        }
        failPending("屏幕采集已停止");
        cleanupRender();
        running.set(false);
      }
    }

    private void detachEncoder(Session session) {
      detachEncoderOnRenderThread(session);
    }

    private void detachEncoderOnRenderThread(Session session) {
      synchronized (monitor) {
        if (encoder == session) encoder = null;
      }
      // 当前窗口可能已经切回共享 pbuffer；无论当前窗口是什么，都必须解绑并销毁这个编码器自己的窗口。
      if (currentWindow != EGL14.EGL_NO_SURFACE) {
        try {
          EGL14.eglMakeCurrent(eglDisplay, eglPbuffer, eglPbuffer, eglContext);
        } catch (Throwable ignored) {}
        currentWindow = EGL14.EGL_NO_SURFACE;
      }
      if (session.eglWindow != EGL14.EGL_NO_SURFACE) {
        try { EGL14.eglDestroySurface(eglDisplay, session.eglWindow); } catch (Throwable ignored) {}
        session.eglWindow = EGL14.EGL_NO_SURFACE;
      }
      session.detached.countDown();
      synchronized (monitor) { monitor.notifyAll(); }
    }

    private void drawTexture(float[] matrix) {
      GLES20.glUseProgram(program);
      GLES20.glActiveTexture(GLES20.GL_TEXTURE0);
      GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, textureId);
      GLES20.glUniform1i(uTex, 0);
      GLES20.glUniformMatrix4fv(uTexMatrix, 1, false, matrix, 0);
      GLES20.glEnableVertexAttribArray(aPos);
      GLES20.glEnableVertexAttribArray(aTex);
      quadPos.position(0);
      quadTex.position(0);
      GLES20.glVertexAttribPointer(aPos, 2, GLES20.GL_FLOAT, false, 0, quadPos);
      GLES20.glVertexAttribPointer(aTex, 2, GLES20.GL_FLOAT, false, 0, quadTex);
      GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4);
      GLES20.glDisableVertexAttribArray(aPos);
      GLES20.glDisableVertexAttribArray(aTex);
    }

    private void drawEncoder(Session session) {
      try {
        if (currentWindow != session.eglWindow) {
          if (!EGL14.eglMakeCurrent(eglDisplay, session.eglWindow, session.eglWindow, eglContext)) {
            throw new IllegalStateException("render EGL makeCurrent failed");
          }
          currentWindow = session.eglWindow;
        }
        GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, 0);
        GLES20.glViewport(0, 0, session.config.width, session.config.height);
        GLES20.glClearColor(0f, 0f, 0f, 1f);
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT);
        if (hasTexture) drawTexture(texMatrix);
        EGLExt.eglPresentationTimeANDROID(eglDisplay, session.eglWindow, System.nanoTime());
        if (!EGL14.eglSwapBuffers(eglDisplay, session.eglWindow)) {
          throw new IllegalStateException("eglSwapBuffers failed");
        }
      } catch (Throwable t) {
        if (running.get()) {
          Log.e(TAG, "encoder render failed", t);
          session.fail("采集渲染失败: " + t.getMessage());
        }
      }
    }

    private void deliverRaw(RawRequest req, boolean fresh) {
      try {
        RawFrame frame = grabRawFrame(fresh);
        synchronized (monitor) { rawQueue.remove(req); }
        req.complete(frame);
      } catch (Throwable t) {
        synchronized (monitor) { rawQueue.remove(req); }
        req.fail("读取原始画面失败: " + t.getMessage());
      }
    }

    private void processRawRequests(RawRequest[] pending) {
      if (pending.length == 0) return;
      long now = System.nanoTime();
      boolean displayChecked = false;
      boolean displayAlive = true;
      for (RawRequest req : pending) {
        if (req.done) {
          synchronized (monitor) { rawQueue.remove(req); }
          continue;
        }
        boolean expired = now >= req.deadlineNs;
        int state = pipelineState;
        if (!hasTexture) {
          if (expired) {
            synchronized (monitor) { rawQueue.remove(req); }
            req.fail("手机尚未产生可用的画面，请点亮手机后重试");
          }
          continue;
        }
        if (state == PIPELINE_LIVE) {
          if (!displayChecked) {
            displayChecked = true;
            displayAlive = isDisplayAlive();
            if (!displayAlive) {
              synchronized (monitor) {
                if (pipelineState == PIPELINE_LIVE) {
                  rebuildAttempts = 0;
                  rebuildDueNs = now;
                  rebuildReason = "display_lost";
                  pipelineState = PIPELINE_REBUILD_PENDING;
                  monitor.notifyAll();
                }
              }
              state = pipelineState;
            }
          }
          if (!displayAlive) continue;
        }
        boolean hasBarrier = req.barrierUs > 0;
        boolean met = hasBarrier && latestTsUs >= req.barrierUs;
        if (met) {
          deliverRaw(req, state == PIPELINE_LIVE);
          continue;
        }
        if (state == PIPELINE_RECOVERY_FAILED) {
          // 重建后仍没有新帧：无屏障请求明确报错；带屏障请求等超时后以 fresh=false
          // 返回最后一帧，不能把旧帧冒充当前画面。冷却期过后由新请求再次触发重建。
          boolean canRetry = now - lastRebuildNs >= TimeUnit.MILLISECONDS.toNanos(500);
          if (!hasBarrier) {
            if (canRetry) {
              synchronized (monitor) {
                rebuildAttempts = 0;
                rebuildDueNs = now;
                rebuildReason = "request_retry";
                pipelineState = PIPELINE_REBUILD_PENDING;
              }
            } else {
              synchronized (monitor) { rawQueue.remove(req); }
              req.fail(recoveryError);
            }
          } else if (expired) {
            deliverRaw(req, false);
          } else if (canRetry) {
            synchronized (monitor) {
              rebuildAttempts = 0;
              rebuildDueNs = now;
              rebuildReason = "request_retry";
              pipelineState = PIPELINE_REBUILD_PENDING;
            }
          }
          continue;
        }
        if (state == PIPELINE_REBUILD_PENDING || state == PIPELINE_REBUILD_WAIT) {
          // 重建尚未得到首帧，旧纹理不能当作当前画面返回。
          if (expired) {
            if (hasBarrier) {
              deliverRaw(req, false);
            } else {
              synchronized (monitor) { rawQueue.remove(req); }
              req.fail(recoveryError);
            }
          }
          continue;
        }
        // 管线正常：无屏障请求直接返回已确认实时的最新帧。
        if (!hasBarrier) {
          deliverRaw(req, true);
          continue;
        }
        // 带屏障请求在静屏等待新帧时也可能遇到系统冻结：超时前主动重建，让系统
        // 重新输出当前画面，避免一直等到超时拿到旧帧。
        long stallNs = now - req.createdNs;
        long thresholdNs = TimeUnit.MILLISECONDS.toNanos(
            Math.min(400L, Math.max(120L, (req.timeoutMs * 2L) / 5L)));
        if (!req.rebuildTriggered && stallNs >= thresholdNs) {
          req.rebuildTriggered = true;
          synchronized (monitor) { performRebuildLocked("barrier_stall"); }
          continue;
        }
        if (expired) deliverRaw(req, false);
      }
    }

    private RawFrame grabRawFrame(boolean fresh) throws Exception {
      if (fbo == 0) {
        int[] textures = new int[1];
        GLES20.glGenTextures(1, textures, 0);
        fboTexture = textures[0];
        GLES20.glBindTexture(GLES20.GL_TEXTURE_2D, fboTexture);
        GLES20.glTexImage2D(GLES20.GL_TEXTURE_2D, 0, GLES20.GL_RGBA, width, height, 0,
            GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, null);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MIN_FILTER, GLES20.GL_NEAREST);
        GLES20.glTexParameteri(GLES20.GL_TEXTURE_2D, GLES20.GL_TEXTURE_MAG_FILTER, GLES20.GL_NEAREST);
        int[] framebuffers = new int[1];
        GLES20.glGenFramebuffers(1, framebuffers, 0);
        fbo = framebuffers[0];
        GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, fbo);
        GLES20.glFramebufferTexture2D(GLES20.GL_FRAMEBUFFER, GLES20.GL_COLOR_ATTACHMENT0,
            GLES20.GL_TEXTURE_2D, fboTexture, 0);
        int status = GLES20.glCheckFramebufferStatus(GLES20.GL_FRAMEBUFFER);
        if (status != GLES20.GL_FRAMEBUFFER_COMPLETE) {
          throw new IllegalStateException("FBO incomplete: " + status);
        }
      }
      GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, fbo);
      GLES20.glViewport(0, 0, width, height);
      GLES20.glClearColor(0f, 0f, 0f, 1f);
      GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT);
      drawTexture(texMatrix);
      int size = width * height * 4;
      ByteBuffer pixels = ByteBuffer.allocateDirect(size).order(ByteOrder.nativeOrder());
      GLES20.glPixelStorei(GLES20.GL_PACK_ALIGNMENT, 4);
      GLES20.glReadPixels(0, 0, width, height, GLES20.GL_RGBA, GLES20.GL_UNSIGNED_BYTE, pixels);
      pixels.position(0);
      byte[] raw = new byte[size];
      pixels.get(raw);
      GLES20.glBindFramebuffer(GLES20.GL_FRAMEBUFFER, 0);
      // GL 的行序自下而上，PNG 与截图坐标都使用自上而下，这里按行翻正。
      byte[] flipped = new byte[size];
      int rowBytes = width * 4;
      for (int y = 0; y < height; y++) {
        System.arraycopy(raw, y * rowBytes, flipped, (height - 1 - y) * rowBytes, rowBytes);
      }
      return new RawFrame(width, height, flipped, latestTsUs, fresh);
    }

    private void failPending(String message) {
      RawRequest[] pending;
      synchronized (monitor) {
        pending = rawQueue.toArray(new RawRequest[0]);
        rawQueue.clear();
      }
      for (RawRequest req : pending) {
        if (!req.done) req.fail(message);
      }
    }

    void signalFailure(String message) {
      running.set(false);
      failPending(message);
      synchronized (monitor) { monitor.notifyAll(); }
    }

    void stopIfSignaled() {
      joinQuietly(renderThread, 2000);
    }

    void stop() {
      if (!running.get()) {
        // 可能还没 start 或已经由失败路径退出；确保资源仍被回收。
        if (renderThread != null && renderThread.isAlive()) joinQuietly(renderThread, 2000);
        else cleanupSetup();
        return;
      }
      running.set(false);
      synchronized (monitor) { monitor.notifyAll(); }
      joinQuietly(renderThread, 2500);
    }

    private void cleanupRender() {
      try {
        if (eglDisplay != EGL14.EGL_NO_DISPLAY) {
          EGL14.eglMakeCurrent(eglDisplay, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT);
        }
      } catch (Throwable ignored) {}
      try { if (fbo != 0) GLES20.glDeleteFramebuffers(1, new int[] {fbo}, 0); } catch (Throwable ignored) {}
      try { if (fboTexture != 0) GLES20.glDeleteTextures(1, new int[] {fboTexture}, 0); } catch (Throwable ignored) {}
      try { if (textureId != 0) GLES20.glDeleteTextures(1, new int[] {textureId}, 0); } catch (Throwable ignored) {}
      cleanupSetup();
    }

    private void cleanupSetup() {
      try { if (virtualDisplay != null) { virtualDisplay.setSurface(null); virtualDisplay.release(); } } catch (Throwable ignored) {}
      virtualDisplay = null;
      try { if (surfaceTexture != null) surfaceTexture.release(); } catch (Throwable ignored) {}
      surfaceTexture = null;
      try { if (virtualSurface != null) virtualSurface.release(); } catch (Throwable ignored) {}
      virtualSurface = null;
      try {
        if (eglDisplay != EGL14.EGL_NO_DISPLAY) {
          if (eglPbuffer != EGL14.EGL_NO_SURFACE) {
            EGL14.eglDestroySurface(eglDisplay, eglPbuffer);
            eglPbuffer = EGL14.EGL_NO_SURFACE;
          }
          if (eglContext != EGL14.EGL_NO_CONTEXT) {
            EGL14.eglDestroyContext(eglDisplay, eglContext);
            eglContext = EGL14.EGL_NO_CONTEXT;
          }
          EGL14.eglTerminate(eglDisplay);
          eglDisplay = EGL14.EGL_NO_DISPLAY;
        }
      } catch (Throwable ignored) {}
    }
  }

  /** 单个视频编码会话：只持有 MediaCodec 和输出线程，不拥有采集核心。 */
  static final class Session {
    final Config config;
    private final Core core;
    private final Listener listener;
    private final AtomicBoolean running = new AtomicBoolean(true);
    final CountDownLatch detached = new CountDownLatch(1);

    private MediaCodec codec;
    private Surface inputSurface;
    volatile EGLSurface eglWindow = EGL14.EGL_NO_SURFACE;
    private Thread drainThread;
    private final Object csdLock = new Object();
    private final ByteArrayOutputStream csd = new ByteArrayOutputStream();
    private volatile int actualWidth;
    private volatile int actualHeight;
    private volatile boolean readySent = false;
    private final String mime;

    Session(Core core, Config config, Listener listener) throws Exception {
      this.core = core;
      this.config = config;
      this.listener = listener;
      this.actualWidth = config.width;
      this.actualHeight = config.height;
      this.mime = "hevc".equals(config.codec) ? MediaFormat.MIMETYPE_VIDEO_HEVC : MediaFormat.MIMETYPE_VIDEO_AVC;
      try {
        setup();
      } catch (Exception t) {
        cleanupCodec();
        throw t;
      }
    }

    private void setup() throws Exception {
      codec = MediaCodec.createEncoderByType(mime);
      MediaFormat format = MediaFormat.createVideoFormat(mime, config.width, config.height);
      format.setInteger(MediaFormat.KEY_COLOR_FORMAT,
          MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface);
      format.setInteger(MediaFormat.KEY_BIT_RATE, config.bitrateBps);
      format.setInteger(MediaFormat.KEY_FRAME_RATE, config.fps);
      format.setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2);
      try {
        MediaCodecInfo.CodecCapabilities caps = codec.getCodecInfo().getCapabilitiesForType(mime);
        if (caps.getEncoderCapabilities().isBitrateModeSupported(
            MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR)) {
          format.setInteger(MediaFormat.KEY_BITRATE_MODE,
              MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_CBR);
        }
      } catch (Throwable ignored) {}
      try {
        codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
      } catch (IllegalArgumentException e) {
        // 某些编码器不支持显式码率模式，退回默认 VBR。
        format.setInteger(MediaFormat.KEY_BITRATE_MODE,
            MediaCodecInfo.EncoderCapabilities.BITRATE_MODE_VBR);
        codec.configure(format, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE);
      }
      inputSurface = codec.createInputSurface();
      codec.start();
    }

    void start() throws Exception {
      eglWindow = core.attachEncoder(inputSurface);
      core.setEncoder(this, eglWindow);
      drainThread = new Thread(new Runnable() {
        @Override public void run() { drainLoop(); }
      }, "ycode-capture-drain");
      drainThread.start();
    }

    boolean isRunning() {
      return running.get();
    }

    void requestKeyframe() {
      MediaCodec current = codec;
      if (current == null) return;
      try {
        Bundle params = new Bundle();
        params.putInt(MediaCodec.PARAMETER_KEY_REQUEST_SYNC_FRAME, 0);
        current.setParameters(params);
      } catch (Throwable t) {
        Log.w(TAG, "request sync frame failed", t);
      }
    }

    private void drainLoop() {
      MediaCodec.BufferInfo info = new MediaCodec.BufferInfo();
      try {
        while (running.get()) {
          int index;
          try {
            index = codec.dequeueOutputBuffer(info, 10_000);
          } catch (IllegalStateException e) {
            if (!running.get()) break;
            throw e;
          }
          if (index == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
            MediaFormat fmt = codec.getOutputFormat();
            if (fmt.containsKey(MediaFormat.KEY_WIDTH)) actualWidth = fmt.getInteger(MediaFormat.KEY_WIDTH);
            if (fmt.containsKey(MediaFormat.KEY_HEIGHT)) actualHeight = fmt.getInteger(MediaFormat.KEY_HEIGHT);
            collectCsd(fmt);
            sendReadyOnce();
          } else if (index >= 0) {
            ByteBuffer buffer = codec.getOutputBuffer(index);
            if (buffer != null && info.size > 0) {
              byte[] data = new byte[info.size];
              buffer.position(info.offset);
              buffer.limit(info.offset + info.size);
              buffer.get(data);
              boolean key = (info.flags & MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0;
              boolean configFlag = (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0;
              if (configFlag) {
                appendCsd(normalizeAnnexB(data));
              } else {
                byte[] annexB = normalizeAnnexB(data);
                sendReadyOnce();
                if (key) {
                  byte[] headers = currentCsd();
                  if (headers.length > 0) {
                    byte[] joined = new byte[headers.length + annexB.length];
                    System.arraycopy(headers, 0, joined, 0, headers.length);
                    System.arraycopy(annexB, 0, joined, headers.length, annexB.length);
                    annexB = joined;
                  }
                }
                if (running.get()) listener.onFrame(key, info.presentationTimeUs, annexB);
              }
            }
            codec.releaseOutputBuffer(index, false);
          }
        }
      } catch (Throwable t) {
        if (running.get()) {
          Log.e(TAG, "encoder drain failed", t);
          fail("编码输出失败: " + t.getMessage());
        }
      }
    }

    private void sendReadyOnce() {
      if (readySent) return;
      readySent = true;
      if (running.get()) {
        listener.onReady(new Meta(actualWidth, actualHeight, config.codec, config.fps, config.bitrateBps));
      }
    }

    private void collectCsd(MediaFormat fmt) {
      for (int i = 0; i < 4; i++) {
        String key = "csd-" + i;
        if (!fmt.containsKey(key)) continue;
        ByteBuffer buffer = fmt.getByteBuffer(key);
        if (buffer == null) continue;
        ByteBuffer dup = buffer.duplicate();
        dup.position(0);
        byte[] data = new byte[dup.remaining()];
        dup.get(data);
        appendCsd(normalizeAnnexB(data));
      }
    }

    private void appendCsd(byte[] data) {
      if (data == null || data.length == 0) return;
      synchronized (csdLock) {
        try { csd.write(data); } catch (Throwable ignored) {}
      }
    }

    private byte[] currentCsd() {
      synchronized (csdLock) { return csd.toByteArray(); }
    }

    private static boolean startsWithStartCode(byte[] data) {
      if (data.length >= 4 && data[0] == 0 && data[1] == 0 && data[2] == 0 && data[3] == 1) return true;
      return data.length >= 3 && data[0] == 0 && data[1] == 0 && data[2] == 1;
    }

    /** 编码器输出若是长度前缀格式则转成 Annex-B；已是 Annex-B 则原样返回。 */
    static byte[] normalizeAnnexB(byte[] data) {
      if (data == null || data.length == 0) return new byte[0];
      if (startsWithStartCode(data)) return data;
      ByteArrayOutputStream out = new ByteArrayOutputStream(data.length + 16);
      int offset = 0;
      while (offset + 4 <= data.length) {
        long length = ((long) (data[offset] & 0xff) << 24)
            | ((data[offset + 1] & 0xff) << 16)
            | ((data[offset + 2] & 0xff) << 8)
            | (data[offset + 3] & 0xff);
        offset += 4;
        if (length <= 0 || offset + length > data.length) return data;
        out.write(0); out.write(0); out.write(0); out.write(1);
        out.write(data, offset, (int) length);
        offset += (int) length;
      }
      if (offset != data.length) return data;
      return out.toByteArray();
    }

    void fail(String message) {
      if (running.compareAndSet(true, false)) {
        try { listener.onError(message); } catch (Throwable ignored) {}
      }
      synchronized (core.monitor) { core.monitor.notifyAll(); }
    }

    void stop() {
      running.set(false);
      synchronized (core.monitor) { core.monitor.notifyAll(); }
      try { detached.await(2000, TimeUnit.MILLISECONDS); } catch (InterruptedException ignored) {}
      joinQuietly(drainThread, 1500);
      cleanupCodec();
    }

    private void cleanupCodec() {
      try { if (inputSurface != null) inputSurface.release(); } catch (Throwable ignored) {}
      inputSurface = null;
      try {
        if (codec != null) {
          try { codec.stop(); } catch (Throwable ignored) {}
          codec.release();
          codec = null;
        }
      } catch (Throwable ignored) {}
    }
  }
}
