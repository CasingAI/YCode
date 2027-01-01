/**
 * 桌面渲染进程的 Web 压缩编码器（仅桌面实例挂载）。
 *
 * 桌面 Host 持有 Web 端压缩目标参数并下发 `onWebEncoderControl`：
 * - `running:true`：订阅 WFD 原始 AU（`openStream("web-encoder")`），用
 *   `PhoneScreenDecoder` 解码原始分辨率画面，缩放到目标分辨率（`0×0` 保持
 *   原始尺寸）、按目标帧率限帧，再用 WebCodecs `VideoEncoder` 编码并回传 Host。
 * - `running:false` / 卸载：关闭原始订阅、释放解码器与编码器、清空 Web meta。
 *
 * AI 截图与桌面 PC 预览不经过本模块；规则见
 * docs/specs/phone-connect-video-channel.md。
 */
import { useEffect } from "react";
import type {
  PhoneConnectStreamInfo,
  PhoneConnectVideoChunk,
  PhoneConnectWebEncoderControl,
} from "@zcode/services";
import { useOptionalServices } from "@/hooks/useServices.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";
import { PhoneScreenDecoder } from "@/phone-connect/PhoneScreenDecoder.js";
import { createPhoneWebEncoder } from "@/phone-connect/phoneWebEncoderSelection.js";

/** 原始 WFD 流订阅标识（与桌面本地 PC 预览的订阅隔离）。 */
const WEB_ENCODER_SUBSCRIPTION_ID = "web-encoder";
/** 原始流断开重试/解码错误时请求关键帧。 */
const MIN_KEYFRAME_REQUEST_MS = 250;

function createScalerCanvas(width: number, height: number): OffscreenCanvas | HTMLCanvasElement {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(width, height);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  return canvas;
}

function errorMessage(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

function targetKey(control: PhoneConnectWebEncoderControl): string {
  const source = control.source;
  const sourcePart = source ? `${source.codec}:${source.width}x${source.height}` : "none";
  const target = control.target;
  return `${sourcePart}|${target.width}x${target.height}|${target.bitrateKbps}|${target.codec}|${target.fps}`;
}

/**
 * 挂载 Web 压缩编码器（仅桌面实例启用）。不返回 UI 状态：
 * 目标/实际/实测/错误都经 Host `streamConfig` 下发并由调试面板渲染。
 */
export function usePhoneWebEncoder(options: { enabled: boolean }): void {
  const service = useOptionalServices()?.phoneConnectService;
  const platform = usePlatform();
  const enabled = options.enabled;

  useEffect(() => {
    if (!enabled || !service) return;
    if (typeof VideoEncoder === "undefined" || typeof VideoFrame === "undefined") {
      logger.warn("[phone-connect] 当前环境不支持 WebCodecs 编码，Web 端画面不可用");
      return;
    }

    let disposed = false;
    let rawSubscribed = false;
    let rawSubscription: { dispose(): void } | null = null;
    let decoder: PhoneScreenDecoder | null = null;
    let sourceKey: string | null = null;
    let encoder: VideoEncoder | null = null;
    let encoderInfo: { key: string; width: number; height: number; outputCodec: string } | null =
      null;
    let startingEncoderKey: string | null = null;
    let encoderGeneration = 0;
    let outputMetaSubmitted = false;
    let failedKey: string | null = null;
    let activeControl: PhoneConnectWebEncoderControl | null = null;
    let lastRequestKeyframeId = 0;
    let forceKeyframe = true;
    let lastEncodedAt: number | null = null;
    let lastTimestamp = 0;
    let sequence = 0;
    let lastKeyframeRequestAt = 0;
    let scaler: OffscreenCanvas | HTMLCanvasElement | null = null;
    let scalerContext: OffscreenCanvasRenderingContext2D | CanvasRenderingContext2D | null = null;
    let backgroundActivityActive = false;
    // 远端浏览器观看压缩期间临时关闭桌面主窗口后台节流；订阅归零或卸载即恢复。
    const setBackgroundActivity = (active: boolean): void => {
      if (backgroundActivityActive === active) return;
      backgroundActivityActive = active;
      platform.setPhoneWebEncoderActive?.(active);
    };

    const submitMeta = (meta: PhoneConnectStreamInfo | null): void => {
      if (disposed) return;
      outputMetaSubmitted = meta !== null;
      void service.submitWebVideoMeta(meta).catch((cause: unknown) => {
        logger.warn("[phone-connect] 提交 Web 视频流信息失败", { message: errorMessage(cause) });
      });
    };

    const reportError = (message: string | null): void => {
      if (disposed) return;
      void service.reportWebEncoderError(message).catch((cause: unknown) => {
        logger.warn("[phone-connect] 上报 Web 编码错误失败", { message: errorMessage(cause) });
      });
    };

    const closeEncoder = (): void => {
      encoderGeneration += 1;
      startingEncoderKey = null;
      if (outputMetaSubmitted) submitMeta(null);
      const current = encoder;
      encoder = null;
      encoderInfo = null;
      scaler = null;
      scalerContext = null;
      lastEncodedAt = null;
      if (current) {
        try {
          if (current.state !== "closed") current.close();
        } catch {
          // 已关闭。
        }
      }
    };

    const disposeRaw = (): void => {
      rawSubscription?.dispose();
      rawSubscription = null;
      decoder?.dispose();
      decoder = null;
      sourceKey = null;
      if (rawSubscribed) {
        rawSubscribed = false;
        void service.closeStream(WEB_ENCODER_SUBSCRIPTION_ID).catch((cause: unknown) => {
          logger.warn("[phone-connect] 释放 Web 编码器原始流订阅失败", {
            message: errorMessage(cause),
          });
        });
      }
    };

    const requestRawKeyframe = (): void => {
      const now = performance.now();
      if (now - lastKeyframeRequestAt < MIN_KEYFRAME_REQUEST_MS) return;
      lastKeyframeRequestAt = now;
      void service.requestIdr().catch(() => undefined);
    };

    const handleEncodedChunk = (
      generation: number,
      ownedEncoder: VideoEncoder,
      chunk: EncodedVideoChunk,
    ): void => {
      if (disposed || generation !== encoderGeneration || encoder !== ownedEncoder) return;
      const data = new Uint8Array(chunk.byteLength);
      chunk.copyTo(data);
      const payload: PhoneConnectVideoChunk = [sequence++, chunk.type === "key", data];
      void service.submitWebVideoChunk(payload).catch((cause: unknown) => {
        logger.warn("[phone-connect] 提交 Web 压缩帧失败", { message: errorMessage(cause) });
      });
    };

    const handleDecodedFrame = (frame: VideoFrame | ImageBitmap): void => {
      if (disposed) return;
      const currentEncoder = encoder;
      const info = encoderInfo;
      const control = activeControl;
      if (!currentEncoder || !info || !control || !control.running) return;
      if (currentEncoder.state !== "configured") return;
      const targetFps = control.target.fps;
      const now = performance.now();
      const minInterval = 1000 / targetFps;
      // 按目标帧率限帧（最低 1 帧）：解码出的高频帧在编码前丢弃。
      if (lastEncodedAt !== null && now - lastEncodedAt < minInterval * 0.9) return;
      lastEncodedAt = now;
      try {
        if (!scaler || scaler.width !== info.width || scaler.height !== info.height) {
          scaler = createScalerCanvas(info.width, info.height);
          scalerContext = scaler.getContext("2d") as
            | OffscreenCanvasRenderingContext2D
            | CanvasRenderingContext2D
            | null;
        }
        if (!scalerContext) return;
        scalerContext.drawImage(frame, 0, 0, info.width, info.height);
        const timestamp = Math.max(lastTimestamp + 1, Math.round(now * 1000));
        lastTimestamp = timestamp;
        const videoFrame = new VideoFrame(scaler as CanvasImageSource, {
          timestamp,
          duration: Math.round(1_000_000 / targetFps),
        });
        const keyFrame = forceKeyframe;
        forceKeyframe = false;
        try {
          currentEncoder.encode(videoFrame, { keyFrame });
        } finally {
          videoFrame.close();
        }
      } catch (cause: unknown) {
        // 同一目标连续编码失败不自动重试，避免坏配置反复重建编码器；改目标或请求关键帧后重试。
        failedKey = targetKey(control);
        reportError(`Web 编码失败：${errorMessage(cause)}`);
        closeEncoder();
      }
    };

    const handleEncoderError = (
      generation: number,
      ownedEncoder: VideoEncoder,
      cause: DOMException,
    ): void => {
      if (disposed || generation !== encoderGeneration || encoder !== ownedEncoder) return;
      const control = activeControl;
      failedKey = control ? targetKey(control) : null;
      reportError(`Web 编码失败：${cause.message}`);
      closeEncoder();
      disposeRaw();
    };

    const startEncoder = async (
      control: PhoneConnectWebEncoderControl,
      key: string,
    ): Promise<void> => {
      const source = control.source;
      if (!source) return;
      closeEncoder();
      const generation = encoderGeneration;
      startingEncoderKey = key;
      const width = control.target.width > 0 ? control.target.width : source.width;
      const height = control.target.height > 0 ? control.target.height : source.height;
      try {
        const choice = await createPhoneWebEncoder(control.target, width, height, {
          isConfigSupported: (config) => VideoEncoder.isConfigSupported(config),
          createConfiguredEncoder: async (config) => {
            let newEncoder: VideoEncoder | null = null;
            const created = new VideoEncoder({
              output: (chunk) => {
                if (newEncoder) handleEncodedChunk(generation, newEncoder, chunk);
              },
              error: (cause) => {
                if (newEncoder) handleEncoderError(generation, newEncoder, cause);
              },
            });
            newEncoder = created;
            try {
              created.configure(config);
              return created;
            } catch (cause: unknown) {
              try {
                created.close();
              } catch {
                // 已关闭。
              }
              throw cause;
            }
          },
        });
        if (disposed || generation !== encoderGeneration) {
          try {
            if (choice.encoder.state !== "closed") choice.encoder.close();
          } catch {
            // 已关闭。
          }
          return;
        }
        if (startingEncoderKey === key) startingEncoderKey = null;
        reportError(null);
        encoder = choice.encoder;
        encoderInfo = { key, width, height, outputCodec: choice.outputCodec };
        failedKey = null;
        forceKeyframe = true;
        lastEncodedAt = null;
        submitMeta({ codec: choice.outputCodec, width, height });
      } catch (cause: unknown) {
        if (disposed || generation !== encoderGeneration) return;
        if (startingEncoderKey === key) startingEncoderKey = null;
        failedKey = key;
        reportError(errorMessage(cause));
        closeEncoder();
      }
    };

    const handleControl = (control: PhoneConnectWebEncoderControl): void => {
      if (disposed) return;
      activeControl = control;
      setBackgroundActivity(control.running);
      const keyframeChanged = control.requestKeyframeId !== lastRequestKeyframeId;
      lastRequestKeyframeId = control.requestKeyframeId;
      if (keyframeChanged) failedKey = null;

      if (!control.running || !control.source) {
        failedKey = null;
        closeEncoder();
        disposeRaw();
        return;
      }

      const source = control.source;
      const key = targetKey(control);
      if (failedKey === key) return;
      const nextSourceKey = `${source.codec}:${source.width}x${source.height}`;
      if (!rawSubscribed || sourceKey !== nextSourceKey) {
        disposeRaw();
        rawSubscribed = true;
        sourceKey = nextSourceKey;
        decoder = new PhoneScreenDecoder({
          onFrame: handleDecodedFrame,
          onError: (message) => {
            if (disposed) return;
            reportError(message);
            requestRawKeyframe();
          },
        });
        decoder.onStreamMeta(source.codec, source.width, source.height);
        rawSubscription = service.onVideo(([seq, keyframe, data]) => {
          decoder?.decode(seq, keyframe, data);
        });
        void service.openStream(WEB_ENCODER_SUBSCRIPTION_ID).catch((cause: unknown) => {
          logger.warn("[phone-connect] 打开 Web 编码器原始流订阅失败", {
            message: errorMessage(cause),
          });
          reportError(`打开原始画面流失败：${errorMessage(cause)}`);
        });
      }

      if (encoderInfo?.key !== key && startingEncoderKey !== key) {
        void startEncoder(control, key);
      } else if (keyframeChanged) {
        forceKeyframe = true;
      }
    };

    let eventCount = 0;
    const subscription = service.onWebEncoderControl((control) => {
      eventCount += 1;
      if (!disposed) handleControl(control);
    });
    const snapshotVersion = eventCount;
    void service.getWebEncoderControl().then(
      (control) => {
        if (disposed || eventCount !== snapshotVersion) return;
        handleControl(control);
      },
      (cause: unknown) => {
        logger.warn("[phone-connect] 读取 Web 编码控制失败", { message: errorMessage(cause) });
      },
    );

    return () => {
      disposed = true;
      subscription.dispose();
      closeEncoder();
      disposeRaw();
      activeControl = null;
      setBackgroundActivity(false);
    };
  }, [enabled, service, platform]);
}
