package com.ycode.phonekeeper;
import android.app.Activity;
import android.content.Context;
import android.content.Intent;
import android.graphics.PixelFormat;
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
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.view.Surface;
import java.io.ByteArrayOutputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.FloatBuffer;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.locks.LockSupport;

/**
 * 配套软件的屏幕采集与编码引擎：MediaProjection + VirtualDisplay 输出到
 * SurfaceTexture，按目标帧率用 EGL 重绘到 MediaCodec 输入 Surface，以 Annex-B
 * 输出 H.264/HEVC。这样分辨率、码率、帧率和编码格式都由本机真正控制，
 * 不依赖系统投屏协议是否接受参数。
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

    String key() { return width + "x" + height + "@" + fps + "#" + bitrateBps + "/" + codec; }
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

  interface Listener {
    void onReady(Meta meta);
    void onFrame(boolean keyframe, long ptsUs, byte[] annexB);
    void onError(String message);
  }

  private final KeepAwakeService service;
  private final MediaProjectionManager projectionManager;
  private final Object lock = new Object();

  private MediaProjection projection;
  private VirtualDisplay virtualDisplay;
  private Session active;
  private boolean consentPending = false;
  private int consentResultCode = 0;
  private Intent consentResultData = null;
  private boolean consentDone = false;

  ScreenCaptureEngine(KeepAwakeService service) {
    this.service = service;
    this.projectionManager =
        (MediaProjectionManager) service.getSystemService(Context.MEDIA_PROJECTION_SERVICE);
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
    MediaProjection created = projectionManager.getMediaProjection(result, data);
    if (created == null) throw new IllegalStateException("无法创建屏幕录制会话");
    created.registerCallback(new MediaProjection.Callback() {
      @Override public void onStop() {
        synchronized (lock) {
          if (projection == created) {
            projection = null;
            releaseVirtualDisplayLocked();
            // 保留 active 让连接线程收到错误后调用 stopSession 完整回收资源。
            if (active != null) active.fail("系统已停止屏幕录制");
          }
        }
      }
    }, new Handler(Looper.getMainLooper()));
    projection = created;
    return projection;
  }

  private void releaseVirtualDisplayLocked() {
    if (virtualDisplay != null) {
      try { virtualDisplay.setSurface(null); } catch (Throwable ignored) {}
      try { virtualDisplay.release(); } catch (Throwable ignored) {}
      virtualDisplay = null;
    }
  }

  /** 开始采集配置指定的画面，返回本次会话；再次调用会替换旧会话。 */
  Session start(Config config, Listener listener) throws Exception {
    synchronized (lock) {
      if (active != null) {
        stopSessionLocked(active);
      }
      MediaProjection p = obtainProjectionLocked();
      try {
        return startSessionLocked(p, config, listener);
      } catch (SecurityException | IllegalStateException first) {
        // Android 14+ 的授权令牌可能只能用于一次 VirtualDisplay；重新走系统授权。
        Log.w(TAG, "projection reuse failed, request new consent", first);
        try { p.stop(); } catch (Throwable ignored) {}
        if (projection == p) projection = null;
        releaseVirtualDisplayLocked();
        MediaProjection fresh = obtainProjectionLocked();
        return startSessionLocked(fresh, config, listener);
      }
    }
  }

  private Session startSessionLocked(MediaProjection p, Config config, Listener listener)
      throws Exception {
    Session session = new Session(this.service, p, config, listener, new SurfaceAttacher() {
      @Override public void attach(Surface surface, int width, int height, int dpi) {
        synchronized (lock) {
          if (virtualDisplay == null) {
            virtualDisplay = p.createVirtualDisplay(
                "YCodeCapture", width, height, dpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                surface, null, new Handler(Looper.getMainLooper()));
            if (virtualDisplay == null) {
              throw new IllegalStateException("无法创建屏幕采集显示");
            }
          } else {
            virtualDisplay.resize(width, height, dpi);
            virtualDisplay.setSurface(surface);
          }
        }
      }
    });
    active = session;
    session.start();
    return session;
  }

  void stopSession(Session session) {
    synchronized (lock) {
      if (session == null) return;
      if (active == session) {
        active = null;
        releaseVirtualDisplayLocked();
        session.stop();
      }
    }
  }

  private void stopSessionLocked(Session session) {
    if (active == session) active = null;
    releaseVirtualDisplayLocked();
    session.stop();
  }

  void requestKeyframe(Session session) {
    if (session != null) session.requestKeyframe();
  }

  void shutdown() {
    synchronized (lock) {
      if (active != null) {
        stopSessionLocked(active);
      }
      releaseVirtualDisplayLocked();
      if (projection != null) {
        final MediaProjection p = projection;
        projection = null;
        try { p.stop(); } catch (Throwable ignored) {}
      }
      if (consentPending) {
        lock.notifyAll();
      }
    }
  }

  interface SurfaceAttacher {
    void attach(Surface surface, int width, int height, int dpi);
  }

  /** 单次采集编码会话。配置切换时整体重建编码器与 EGL 管线。 */
  static final class Session {
    private final Config config;
    private final MediaProjection projection;
    private final Listener listener;
    private final SurfaceAttacher attacher;
    private final AtomicBoolean running = new AtomicBoolean(true);

    private MediaCodec codec;
    private Surface inputSurface;
    private Thread renderThread;
    private Thread drainThread;

    private EGLDisplay eglDisplay = EGL14.EGL_NO_DISPLAY;
    private EGLContext eglContext = EGL14.EGL_NO_CONTEXT;
    private EGLSurface eglWindow = EGL14.EGL_NO_SURFACE;
    private EGLSurface eglPbuffer = EGL14.EGL_NO_SURFACE;
    private EGLConfig eglConfig;
    private int program = 0;
    private int textureId = 0;
    private android.graphics.SurfaceTexture surfaceTexture;
    private Surface virtualSurface;
    private int uTexMatrix = -1;
    private int uTex = -1;
    private int aPos = -1;
    private int aTex = -1;
    private final FloatBuffer quadPos;
    private final FloatBuffer quadTex;
    private final AtomicBoolean frameAvailable = new AtomicBoolean(false);
    private final Object csdLock = new Object();
    private final ByteArrayOutputStream csd = new ByteArrayOutputStream();
    private volatile int actualWidth;
    private volatile int actualHeight;
    private volatile boolean readySent = false;
    private final String mime;

    Session(Context context, MediaProjection projection, Config config, Listener listener,
        SurfaceAttacher attacher) throws Exception {
      this.config = config;
      this.projection = projection;
      this.listener = listener;
      this.attacher = attacher;
      this.actualWidth = config.width;
      this.actualHeight = config.height;
      this.mime = "hevc".equals(config.codec) ? MediaFormat.MIMETYPE_VIDEO_HEVC : MediaFormat.MIMETYPE_VIDEO_AVC;
      quadPos = ByteBuffer.allocateDirect(8 * 4).order(ByteOrder.nativeOrder()).asFloatBuffer();
      quadPos.put(new float[] {-1f, -1f, 1f, -1f, -1f, 1f, 1f, 1f}).position(0);
      quadTex = ByteBuffer.allocateDirect(8 * 4).order(ByteOrder.nativeOrder()).asFloatBuffer();
      quadTex.put(new float[] {0f, 0f, 1f, 0f, 0f, 1f, 1f, 1f}).position(0);
      try {
        setup(context);
      } catch (Throwable t) {
        cleanup();
        throw t;
      }
    }

    private void setup(Context context) throws Exception {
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

      // 在当前线程建立 EGL 上下文与 SurfaceTexture，再把上下文交给渲染线程。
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

      surfaceTexture = new android.graphics.SurfaceTexture(textureId);
      surfaceTexture.setDefaultBufferSize(config.width, config.height);
      surfaceTexture.setOnFrameAvailableListener(new android.graphics.SurfaceTexture.OnFrameAvailableListener() {
        @Override public void onFrameAvailable(android.graphics.SurfaceTexture st) {
          frameAvailable.set(true);
        }
      });
      virtualSurface = new Surface(surfaceTexture);
      compileProgram();

      eglWindow = EGL14.eglCreateWindowSurface(eglDisplay, eglConfig, inputSurface,
          new int[] {EGL14.EGL_NONE}, 0);
      if (eglWindow == EGL14.EGL_NO_SURFACE) throw new IllegalStateException("EGL window surface failed");
      if (!EGL14.eglMakeCurrent(eglDisplay, eglWindow, eglWindow, eglContext)) {
        throw new IllegalStateException("EGL encoder surface failed");
      }

      int dpi = context.getResources().getDisplayMetrics().densityDpi;
      attacher.attach(virtualSurface, config.width, config.height, dpi);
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
      // 在 setup 线程释放 EGL 当前上下文，交给渲染线程重新绑定。
      EGL14.eglMakeCurrent(eglDisplay, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT);
      renderThread = new Thread(new Runnable() {
        @Override public void run() { renderLoop(); }
      }, "ycode-capture-render");
      renderThread.start();
      drainThread = new Thread(new Runnable() {
        @Override public void run() { drainLoop(); }
      }, "ycode-capture-drain");
      drainThread.start();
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

    private void renderLoop() {
      try {
        if (!EGL14.eglMakeCurrent(eglDisplay, eglWindow, eglWindow, eglContext)) {
          throw new IllegalStateException("render EGL makeCurrent failed");
        }
        GLES20.glViewport(0, 0, config.width, config.height);
        GLES20.glUseProgram(program);
        float[] matrix = new float[16];
        boolean hasTexture = false;
        long intervalNs = 1_000_000_000L / Math.max(1, config.fps);
        long nextFrame = System.nanoTime();
        while (running.get()) {
          if (frameAvailable.getAndSet(false)) {
            surfaceTexture.updateTexImage();
            surfaceTexture.getTransformMatrix(matrix);
            hasTexture = true;
          }
          GLES20.glClearColor(0f, 0f, 0f, 1f);
          GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT);
          if (hasTexture) {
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
          long presentationNs = System.nanoTime();
          EGLExt.eglPresentationTimeANDROID(eglDisplay, eglWindow, presentationNs);
          if (!EGL14.eglSwapBuffers(eglDisplay, eglWindow)) {
            throw new IllegalStateException("eglSwapBuffers failed");
          }
          nextFrame += intervalNs;
          long sleepNs = nextFrame - System.nanoTime();
          if (sleepNs > 0) {
            LockSupport.parkNanos(Math.min(sleepNs, intervalNs));
          } else if (sleepNs < -intervalNs * 4) {
            // 长时间卡顿后不要疯狂补帧，从当前时间重新对齐。
            nextFrame = System.nanoTime();
          }
        }
      } catch (Throwable t) {
        if (running.get()) {
          Log.e(TAG, "render loop failed", t);
          listener.onError("采集渲染失败: " + t.getMessage());
        }
      } finally {
        running.set(false);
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
              boolean config = (info.flags & MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0;
              if (config) {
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
                listener.onFrame(key, info.presentationTimeUs, annexB);
              }
            }
            codec.releaseOutputBuffer(index, false);
          }
        }
      } catch (Throwable t) {
        if (running.get()) {
          Log.e(TAG, "encoder drain failed", t);
          listener.onError("编码输出失败: " + t.getMessage());
        }
      }
    }

    private void sendReadyOnce() {
      if (readySent) return;
      readySent = true;
      listener.onReady(new Meta(actualWidth, actualHeight, config.codec, config.fps, config.bitrateBps));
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
      synchronized (csdLock) {
        return csd.toByteArray();
      }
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
      if (running.get()) {
        listener.onError(message);
      }
      running.set(false);
    }

    void stop() {
      running.set(false);
      try { if (drainThread != null) drainThread.interrupt(); } catch (Throwable ignored) {}
      try { if (renderThread != null) renderThread.interrupt(); } catch (Throwable ignored) {}
      joinQuietly(renderThread, 1500);
      joinQuietly(drainThread, 1500);
      cleanup();
    }

    private static void joinQuietly(Thread t, long timeoutMs) {
      if (t == null || t == Thread.currentThread()) return;
      try { t.join(timeoutMs); } catch (InterruptedException ignored) {}
    }

    private void cleanup() {
      // 清理线程内可能仍持有 EGL 上下文；先切到当前线程再释放。
      try {
        if (eglDisplay != EGL14.EGL_NO_DISPLAY) {
          EGL14.eglMakeCurrent(eglDisplay, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_SURFACE, EGL14.EGL_NO_CONTEXT);
          if (eglWindow != EGL14.EGL_NO_SURFACE) {
            EGL14.eglDestroySurface(eglDisplay, eglWindow);
            eglWindow = EGL14.EGL_NO_SURFACE;
          }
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
      try { if (surfaceTexture != null) surfaceTexture.release(); } catch (Throwable ignored) {}
      try { if (virtualSurface != null) virtualSurface.release(); } catch (Throwable ignored) {}
      try { if (inputSurface != null) inputSurface.release(); } catch (Throwable ignored) {}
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
