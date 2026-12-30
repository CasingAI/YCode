import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { IBrowserPreviewService, IPhoneConnectService } from "@zcode/services";
import {
  BROWSER_PREVIEW_ERROR_BRIDGE,
  PHONE_CONNECT_VIDEO_ERROR_BRIDGE,
  type PhoneConnectVideoErrorBridge,
} from "@zcode/shared";
import { useDocumentVisible } from "@/hooks/useDocumentVisible.js";
import { PhoneScreenDecoder } from "@/phone-connect/PhoneScreenDecoder.js";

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
}): {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  hasFrame: boolean;
  decodeError: string | null;
} {
  const { open, service, errorBridgeSymbol, codec, width, height } = options;
  const pageVisible = useDocumentVisible();
  const active = open && pageVisible;
  const [decodeError, setDecodeError] = useState<string | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const decoderRef = useRef<PhoneScreenDecoder | null>(null);
  const hasFrameRef = useRef(false);
  const streamMetaRef = useRef<{ codec: string; width: number; height: number } | null>(null);

  // 供创建解码器时同步应用当前 meta：重开面板时 meta 原语值未变，meta effect 不会重跑。
  streamMetaRef.current = codec && width && height ? { codec, width, height } : null;

  const markHasFrame = useCallback(() => {
    if (hasFrameRef.current) return;
    hasFrameRef.current = true;
    setHasFrame(true);
  }, []);

  const clearCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    // 尺寸归零直接丢弃位图，隐藏前的画面不会在重新可见时残留。
    canvas.width = 0;
    canvas.height = 0;
  }, []);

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
    const decoder = new PhoneScreenDecoder({
      onFrame: (frame) => {
        if (disposed) return;
        const canvas = canvasRef.current;
        if (!canvas) return;
        const context = canvas.getContext("2d");
        if (context) {
          context.drawImage(frame, 0, 0, canvas.width, canvas.height);
        }
        markHasFrame();
      },
      onError: (message) => {
        if (disposed) return;
        setDecodeError(message);
        // 异步解码错误后解码器已重置并等待下一个 IDR，向 daemon 请求重同步；
        // 浏览器预览没有该入口（每帧独立），缺席即跳过。
        if (typeof view.requestIdr === "function") void view.requestIdr();
      },
    });
    decoderRef.current = decoder;
    const currentMeta = streamMetaRef.current;
    if (currentMeta) {
      const canvas = canvasRef.current;
      decoder.onStreamMeta(currentMeta.codec, currentMeta.width, currentMeta.height);
      if (canvas) {
        if (canvas.width !== currentMeta.width) canvas.width = currentMeta.width;
        if (canvas.height !== currentMeta.height) canvas.height = currentMeta.height;
      }
    }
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
      errorSubscription?.dispose();
      subscription.dispose();
      decoder.dispose();
      if (decoderRef.current === decoder) decoderRef.current = null;
      clearCanvas();
      void view.closeStream(subscriptionId).catch(() => undefined);
    };
  }, [active, service, errorBridgeSymbol, markHasFrame, clearCanvas]);

  // 隐藏期间（active 变 false）也要确保旧画布位图被清掉。
  useEffect(() => {
    if (!active) clearCanvas();
  }, [active, clearCanvas]);

  // meta 变化 → 解码器 reconfigure + canvas 尺寸对齐流分辨率。
  // 依赖只用 codec/width/height 原语：status 经 RPC 每次都是新对象，按 stream
  // 引用做依赖会让每次状态刷新都重跑 effect；而不加判断地重写 canvas.width
  // （即便值相同）会清空画布位图，表现为画面闪黑。
  useEffect(() => {
    const decoder = decoderRef.current;
    if (!codec || !width || !height || !decoder) {
      hasFrameRef.current = false;
      setHasFrame(false);
      return;
    }
    decoder.onStreamMeta(codec, width, height);
    const canvas = canvasRef.current;
    if (canvas) {
      let resized = false;
      if (canvas.width !== width) {
        canvas.width = width;
        resized = true;
      }
      if (canvas.height !== height) {
        canvas.height = height;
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
  }, [codec, width, height]);

  return { canvasRef, hasFrame, decodeError };
}
