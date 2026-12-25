import { useCallback, useEffect, useRef, useState, type RefObject } from "react";
import type { IPhoneConnectService } from "@zcode/services";
import { PhoneScreenDecoder } from "@/phone-connect/PhoneScreenDecoder.js";

/**
 * 手机画面流消费：openStream 订阅、解码器创建/重置、canvas 绘制与
 * meta 变化时的 reconfigure / 尺寸对齐。打开面板期间由 Host watcher 推流。
 */
export function usePhoneStreamDecoder(options: {
  open: boolean;
  service: IPhoneConnectService | undefined;
  codec?: string;
  width?: number;
  height?: number;
}): {
  canvasRef: RefObject<HTMLCanvasElement | null>;
  hasFrame: boolean;
  decodeError: string | null;
} {
  const { open, service, codec, width, height } = options;
  const [decodeError, setDecodeError] = useState<string | null>(null);
  const [hasFrame, setHasFrame] = useState(false);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const decoderRef = useRef<PhoneScreenDecoder | null>(null);
  const hasFrameRef = useRef(false);
  const streamMetaRef = useRef<{ codec: string; width: number; height: number } | null>(null);

  // 供创建解码器时同步应用当前 meta：重开面板时 meta 原语值未变，meta effect 不会重跑。
  streamMetaRef.current =
    codec && width && height ? { codec, width, height } : null;

  const markHasFrame = useCallback(() => {
    if (hasFrameRef.current) return;
    hasFrameRef.current = true;
    setHasFrame(true);
  }, []);

  // 面板打开才消费流：openStream 计数驱动 Host 的 watcher 连接。
  // 必须先于 meta effect：创建解码器时应用当前 meta，否则重开面板后
  // meta effect 因原语依赖未变不重跑，解码器会一直缺少配置。
  useEffect(() => {
    if (!open || !service) return;
    setDecodeError(null);
    hasFrameRef.current = false;
    setHasFrame(false);
    const decoder = new PhoneScreenDecoder({
      onFrame: (frame) => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const context = canvas.getContext("2d");
        if (context) {
          context.drawImage(frame, 0, 0, canvas.width, canvas.height);
        }
        markHasFrame();
      },
      onError: (message) => {
        setDecodeError(message);
        // 异步解码错误后解码器已重置并等待下一个 IDR，向 daemon 请求重同步。
        void service.requestIdr();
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
    const subscription = service.onVideo(([seq, keyframe, data]) => {
      decoder.decode(seq, keyframe, data);
    });
    void service.openStream().catch((cause: unknown) => {
      setDecodeError(cause instanceof Error ? cause.message : String(cause));
    });
    return () => {
      subscription.dispose();
      decoder.dispose();
      decoderRef.current = null;
      void service.closeStream();
    };
  }, [open, service, markHasFrame]);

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
      if (canvas.width !== width) canvas.width = width;
      if (canvas.height !== height) canvas.height = height;
    }
    setDecodeError(null);
    hasFrameRef.current = false;
    setHasFrame(false);
  }, [codec, width, height]);

  return { canvasRef, hasFrame, decodeError };
}
