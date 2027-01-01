import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { IBrowserPreviewService, IPhoneConnectService } from "@zcode/services";
import {
  PHONE_CONNECT_VIDEO_ERROR_BRIDGE,
  PHONE_CONNECT_VIDEO_META_BRIDGE,
  type PhoneConnectVideoErrorBridge,
  type PhoneConnectVideoMeta,
  type PhoneConnectVideoMetaBridge,
} from "@zcode/shared";
import { useDocumentVisible } from "@/hooks/useDocumentVisible.js";
import { PhoneScreenDecoder } from "@/phone-connect/PhoneScreenDecoder.js";
import { previewFrameDelayMs } from "@/phone-connect/phonePreviewFrameThrottle.js";

/**
 * 每次预览激活分配独立订阅标识：隐藏后关闭旧订阅、重新可见时再开新订阅，
 * 不依赖上一次连接/解码器残留状态。
 */
let previewSubscriptionSequence = 0;

/**
 * 流消费所需的投影面：手机互联服务与浏览器预览的通道选择包装都满足。
 * 浏览器预览服务没有 requestIdr（每帧独立完整，无需重同步），故可缺席。
 */
interface StreamViewService {
  openStream(subscriptionId?: string): Promise<void>;
  closeStream(subscriptionId?: string): Promise<void>;
  requestIdr?(): Promise<void>;
  onVideo(listener: (chunk: [number, boolean, Uint8Array]) => void): { dispose(): void };
}

/**
 * 读取远端视频通道投影的流信息桥。
 *
 * 挂在 Symbol 上（与错误桥同理）：本地桌面 attachment 走 RPC 代理，读普通属性
 * 会被当成方法调用，只有 Symbol 才能可靠区分「有流内流信息桥」与「本地服务」。
 */
export function resolvePhoneStreamMetaBridge(service: unknown): PhoneConnectVideoMetaBridge | null {
  if (!service) return null;
  const bridge = (service as Partial<Record<symbol, PhoneConnectVideoMetaBridge>>)[
    PHONE_CONNECT_VIDEO_META_BRIDGE
  ];
  return bridge && typeof bridge.subscribe === "function" ? bridge : null;
}

/**
 * 画面流消费（手机互联与浏览器画面预览共用）：只有调用方可见且页面/窗口可见时
 * 才 openStream 订阅；隐藏时释放解码器、关闭订阅并清空画布。浏览器预览实例
 * 传入预览服务与 BROWSER_PREVIEW_ERROR_BRIDGE；流编码 mjpeg 走位图解码。
 */
export function usePhoneStreamDecoder(options: {
  /** 预览所在界面是否可见（侧栏展开且当前选中、面板打开且显示画面）。 */
  open: boolean;
  service: IPhoneConnectService | IBrowserPreviewService | undefined;
  /** 远端独立视频通道的错误桥符号；浏览器预览实例传 BROWSER_PREVIEW_ERROR_BRIDGE。 */
  errorBridgeSymbol?: symbol;
  codec?: string;
  width?: number;
  height?: number;
  /**
   * 本地原始 WFD 预览的画布刷新上限（fps）。只在没有远端流信息桥时生效：
   * 解码仍逐帧进行，画布按最新帧限频绘制；远端 Web 压缩流按自身帧率配置显示，
   * 不受此上限影响。
   */
  localMaxFps?: number;
}): {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  hasFrame: boolean;
  decodeError: string | null;
} {
  const { open, service, errorBridgeSymbol, codec, width, height, localMaxFps } = options;
  const pageVisible = useDocumentVisible();
  const active = open && pageVisible;
  const [decodeError, setDecodeError] = useState<string | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const decoderRef = useRef<PhoneScreenDecoder | null>(null);
  const hasFrameRef = useRef(false);
  const streamMetaRef = useRef<{ codec: string; width: number; height: number } | null>(null);
  /** 最近一次应用给解码器的流信息 key；两路来源共用，重复 meta 不重建解码器。 */
  const appliedMetaKeyRef = useRef("");
  /** 本地预览限频绘制：未到刷新时刻时只保留最新一帧，最多每 1/6 秒画一次。 */
  const drawTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pendingFrameRef = useRef<VideoFrame | null>(null);
  const lastDrawAtRef = useRef(0);

  // 供创建解码器时同步应用当前 meta：重开面板时 meta 原语值未变，meta effect 不会重跑。
  streamMetaRef.current = codec && width && height ? { codec, width, height } : null;

  const markHasFrame = useCallback(() => {
    if (hasFrameRef.current) return;
    hasFrameRef.current = true;
    setHasFrame(true);
  }, []);

  const clearPendingDraw = useCallback(() => {
    if (drawTimerRef.current !== null) {
      clearTimeout(drawTimerRef.current);
      drawTimerRef.current = null;
    }
    const pending = pendingFrameRef.current;
    pendingFrameRef.current = null;
    pending?.close();
  }, []);

  const clearCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // 尺寸归零直接丢弃位图，隐藏前的画面不会在重新可见时残留。
    canvas.width = 0;
    canvas.height = 0;
  }, []);

  /** 流信息生效：解码器 reconfigure + 画布尺寸对齐编码分辨率。值相同幂等跳过。 */
  const applyStreamMeta = useCallback(
    (meta: PhoneConnectVideoMeta) => {
      const decoder = decoderRef.current;
      if (!decoder) return;
      const key = `${meta.codec}:${meta.width}x${meta.height}`;
      if (key === appliedMetaKeyRef.current) return;
      appliedMetaKeyRef.current = key;
      clearPendingDraw();
      lastDrawAtRef.current = 0;
      decoder.onStreamMeta(meta.codec, meta.width, meta.height);
      const canvas = canvasRef.current;
      if (canvas) {
        let resized = false;
        if (canvas.width !== meta.width) {
          canvas.width = meta.width;
          resized = true;
        }
        if (canvas.height !== meta.height) {
          canvas.height = meta.height;
          resized = true;
        }
        if (!resized) {
          // 编码变化但分辨率不变时也要丢弃旧画面位图，等新关键帧再显示。
          canvas.getContext("2d")?.clearRect(0, 0, canvas.width, canvas.height);
        }
      }
      setDecodeError(null);
      hasFrameRef.current = false;
      setHasFrame(false);
    },
    [clearPendingDraw],
  );

  // 可见才消费流：openStream 订阅驱动 Host watcher 连接；隐藏时立即释放。
  // 必须先于 meta effect：创建解码器时应用当前 meta，否则重开面板后
  // meta effect 因原语依赖未变不重跑，解码器会一直缺少配置。
  useEffect(() => {
    if (!active || !service) {
      setDecodeError(null);
      hasFrameRef.current = false;
      setHasFrame(false);
      return;
    }
    const view = service as unknown as StreamViewService;
    const subscriptionId = `preview-${++previewSubscriptionSequence}`;
    let disposed = false;
    setDecodeError(null);
    hasFrameRef.current = false;
    setHasFrame(false);
    lastDrawAtRef.current = 0;
    const metaBridge = resolvePhoneStreamMetaBridge(service);
    const drawNow = (frame: VideoFrame | ImageBitmap) => {
      if (disposed) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const context = canvas.getContext("2d");
      if (context) {
        context.drawImage(frame, 0, 0, canvas.width, canvas.height);
      }
      markHasFrame();
    };
    const paintFrame = (frame: VideoFrame | ImageBitmap) => {
      if (disposed) return;
      // 远端 Web 压缩流与浏览器预览不套用桌面本地原始流的 6fps 显示上限。
      if (!localMaxFps || metaBridge) {
        drawNow(frame);
        return;
      }
      const delay = previewFrameDelayMs(performance.now(), lastDrawAtRef.current, localMaxFps);
      if (delay <= 0) {
        clearPendingDraw();
        drawNow(frame);
        lastDrawAtRef.current = performance.now();
        return;
      }
      const cloneable = frame as VideoFrame;
      if (typeof cloneable.clone !== "function") {
        // 位图等不可克隆帧不进入延迟队列，直接绘制，避免丢帧或泄漏。
        drawNow(frame);
        lastDrawAtRef.current = performance.now();
        return;
      }
      const latest = cloneable.clone();
      const previous = pendingFrameRef.current;
      pendingFrameRef.current = latest;
      previous?.close();
      if (drawTimerRef.current === null) {
        drawTimerRef.current = setTimeout(
          () => {
            drawTimerRef.current = null;
            if (disposed) {
              clearPendingDraw();
              return;
            }
            const pending = pendingFrameRef.current;
            pendingFrameRef.current = null;
            if (!pending) return;
            drawNow(pending);
            pending.close();
            lastDrawAtRef.current = performance.now();
          },
          Math.max(1, Math.ceil(delay)),
        );
      }
    };
    const decoder = new PhoneScreenDecoder({
      onFrame: paintFrame,
      onError: (message) => {
        if (disposed) return;
        setDecodeError(message);
        // 异步解码错误后解码器已重置并等待下一个 IDR，向 daemon 请求重同步；
        // 浏览器预览没有该入口（每帧独立），缺席即跳过。
        if (typeof view.requestIdr === "function") void view.requestIdr();
      },
    });
    decoderRef.current = decoder;
    appliedMetaKeyRef.current = "";
    // 本地桌面没有流信息桥：解码器配置来自状态广播的 stream（与本地原始 AU 一致）。
    const currentMeta = streamMetaRef.current;
    if (currentMeta && !metaBridge) {
      applyStreamMeta(currentMeta);
    }
    // 远端视频通道：流信息以连接自己收到的流内 meta 帧为准，同步喂给解码器，
    // 保证 meta 帧之后紧跟的关键帧按新配置解码，不被 React 状态更新延迟拖后。
    const metaSubscription = metaBridge?.subscribe((meta) => {
      if (disposed) return;
      applyStreamMeta(meta);
    });
    const subscription = view.onVideo(([seq, keyframe, data]) => {
      if (disposed) return;
      decoder.decode(seq, keyframe, data);
    });
    // 远端独立视频通道的致命错误（如 HTTP 401/404）不经 openStream 拒绝到达界面。
    const errorBridge = (
      service as unknown as Partial<Record<symbol, PhoneConnectVideoErrorBridge>>
    )[errorBridgeSymbol ?? PHONE_CONNECT_VIDEO_ERROR_BRIDGE];
    const errorSubscription = errorBridge?.subscribe((message) => {
      if (!disposed) setDecodeError(message);
    });
    void view.openStream(subscriptionId).catch((cause: unknown) => {
      if (!disposed) setDecodeError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => {
      disposed = true;
      clearPendingDraw();
      lastDrawAtRef.current = 0;
      errorSubscription?.dispose();
      metaSubscription?.dispose();
      subscription.dispose();
      decoder.dispose();
      if (decoderRef.current === decoder) decoderRef.current = null;
      appliedMetaKeyRef.current = "";
      clearCanvas();
      void view.closeStream(subscriptionId).catch(() => undefined);
    };
  }, [
    active,
    service,
    errorBridgeSymbol,
    localMaxFps,
    markHasFrame,
    clearCanvas,
    applyStreamMeta,
    clearPendingDraw,
  ]);

  // 隐藏期间（active 变 false）也要确保旧画布位图被清掉。
  useEffect(() => {
    if (!active) clearCanvas();
  }, [active, clearCanvas]);

  // 本地桌面：状态广播 stream 变化 → 解码器 reconfigure + canvas 尺寸对齐流分辨率。
  // 依赖只用 codec/width/height 原语：status 经 RPC 每次都是新对象，按 stream
  // 引用做依赖会让每次状态刷新都重跑 effect；而不加判断地重写 canvas.width
  // （即便值相同）会清空画布位图，表现为画面闪黑。
  useEffect(() => {
    const decoder = decoderRef.current;
    if (!decoder) return;
    // 远端视频通道的流信息由流内 meta 帧驱动；状态广播里的 stream 是手机原始
    // WFD 流信息，与 Web 压缩流可能编码/分辨率不同，不得用来配置远端解码器。
    if (resolvePhoneStreamMetaBridge(service)) return;
    if (!codec || !width || !height) {
      appliedMetaKeyRef.current = "";
      hasFrameRef.current = false;
      setHasFrame(false);
      return;
    }
    applyStreamMeta({ codec, width, height });
  }, [codec, width, height, service, applyStreamMeta]);

  return { canvasRef, hasFrame, decodeError };
}
