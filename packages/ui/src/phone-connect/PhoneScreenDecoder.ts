/**
 * 手机投屏 AU 流的 WebCodecs 解码器。
 *
 * daemon 转发的 AU 是手机编码好的 H.264/HEVC Annex-B（无 B 帧），每帧交给
 * `VideoDecoder`（`format:"annexb"`，参数集随流内 SPS/PPS in-band），解码出的
 * `VideoFrame` 直接画到调用方给的 canvas 上。
 *
 * 同步规则（对齐 daemon watcher 语义）：
 * - 连接/重连后的首帧总是当前 GOP 的 IDR，从这里 configure + 冷启动解码器；
 * - meta 变化（分辨率/编码）时 reset 解码器，等下一个 IDR 再继续——中间的
 *   delta 帧丢弃（丢了也不该往上送，送了只会报错）。
 */
export interface PhoneScreenDecoderCallbacks {
  /** 解码出的一帧；调用方负责 `frame.close()`（本类画完即关）。 */
  onFrame: (frame: VideoFrame) => void;
  /** 解码链路异常（连续失败、浏览器不支持等）；面板据此显示降级提示。 */
  onError: (message: string) => void;
}

/** daemon meta 的 codec 名 → WebCodecs codec string。 */
export function phoneStreamCodecString(codec: string): string | null {
  // 覆盖 1440×3200 的高 level；Annex-B in-band SPS 修正真实参数，
  // decoder 只用这个字符串做能力探测与初始化。
  if (codec === "h264") return "avc1.640034";
  if (codec === "hevc") return "hev1.1.6.L150.B0";
  return null;
}

export class PhoneScreenDecoder {
  private decoder: VideoDecoder | null = null;
  private configuredKey = "";
  private pendingKey = false;
  private fatal = false;
  /** 流信息晚于首个关键帧到达时先保留它，参数就绪后立即配置解码。 */
  private bufferedKeyframe: { seq: number; data: Uint8Array } | null = null;

  constructor(private readonly callbacks: PhoneScreenDecoderCallbacks) {}

  /** meta 变化（含首次）：记录新配置，丢掉非 key 帧直到下一个 IDR。 */
  onStreamMeta(codec: string, width: number, height: number): void {
    const codecString = phoneStreamCodecString(codec);
    if (!codecString) {
      this.configuredKey = "";
      this.pendingKey = false;
      this.bufferedKeyframe = null;
      this.decoder?.close();
      this.decoder = null;
      this.callbacks.onError(`不支持的编码：${codec}`);
      this.fatal = true;
      return;
    }
    const hadConfig = this.configuredKey !== "";
    const key = `${codecString}:${width}x${height}`;
    // 值未变且解码器仍在运行：幂等跳过。重复的 meta（状态刷新、meta 帧
    // 重发）不能重置解码器——close 后要等下一个 IDR，画面会无谓冻结。
    if (key === this.configuredKey && !this.pendingKey && this.decoder?.state === "configured") {
      return;
    }
    this.configuredKey = key;
    this.pendingKey = true;
    this.decoder?.close();
    this.decoder = null;
    this.fatal = false;
    const buffered = hadConfig ? null : this.bufferedKeyframe;
    this.bufferedKeyframe = null;
    if (buffered) this.decode(buffered.seq, true, buffered.data);
  }

  /** 喂入一帧 AU；`keyframe` 来自 daemon 帧头 flags。 */
  decode(seq: number, keyframe: boolean, data: Uint8Array): void {
    if (this.fatal) return;
    if (!this.configuredKey) {
      // 参数元信息可能晚于首个关键帧到达；先保留最近一个关键帧，
      // 等 onStreamMeta 就绪后立即解码，避免画面一直空白。
      if (keyframe) {
        this.bufferedKeyframe = { seq, data: data.slice() };
      }
      return;
    }
    if (this.pendingKey) {
      if (!keyframe) {
        // 等 IDR：meta 变化后 delta 帧无法独立解码。
        return;
      }
      // configuredKey 的格式是 `${codecString}:${width}x${height}`，第一段才是 codec string。
      const [codecString] = this.configuredKey.split(":");
      if (!codecString) return;
      try {
        const decoder = new VideoDecoder({
          output: (frame) => {
            if (this.decoder !== decoder) {
              frame.close();
              return;
            }
            this.callbacks.onFrame(frame);
            frame.close();
          },
          error: (cause) => {
            // 异步解码错误：保留 configuredKey，重置解码器等下一个 IDR 重新 configure。
            if (this.decoder === decoder) {
              this.pendingKey = true;
              this.decoder = null;
              this.callbacks.onError(`解码失败：${cause.message}`);
            }
          },
        });
        this.decoder = decoder;
        decoder.configure({
          codec: codecString,
          // Annex-B：参数集在流内，不传 description。
          // 项目 lib.dom 的 VideoDecoderConfig 还没收录 format 字段，运行时必须有。
          format: "annexb",
        } as VideoDecoderConfig);
        this.pendingKey = false;
      } catch (cause: unknown) {
        this.callbacks.onError(
          `浏览器不支持 WebCodecs 解码：${cause instanceof Error ? cause.message : String(cause)}`,
        );
        this.fatal = true;
        return;
      }
    }
    const decoder = this.decoder;
    if (!decoder || decoder.state !== "configured") return;
    // 手机流无 B 帧：timestamp 只用于解码器排序，单调 seq 映射即可（≈30fps 步长）。
    const timestamp = seq * 33_333;
    try {
      decoder.decode(
        new EncodedVideoChunk({
          type: keyframe ? "key" : "delta",
          timestamp,
          data,
        }),
      );
    } catch (cause: unknown) {
      // 单帧失败不致命：reset 后等下一个 IDR 重新同步。
      this.pendingKey = true;
      this.decoder?.close();
      this.decoder = null;
      this.callbacks.onError(
        `解码器重同步：${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
  }

  dispose(): void {
    this.decoder?.close();
    this.decoder = null;
    this.pendingKey = true;
    this.bufferedKeyframe = null;
  }
}
