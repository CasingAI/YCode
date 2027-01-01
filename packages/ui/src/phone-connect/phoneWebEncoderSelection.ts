/**
 * Web 压缩编码器的候选生成与运行时选择。
 *
 * 只依赖 WebCodecs 能力查询/配置工厂，不直接依赖 React 与平台服务：
 * - `auto` 按 AV1、HEVC、H.264 顺序尝试，H.264 先 High 再 Baseline；
 * - 查询支持后必须实际创建并配置成功才采用，失败则关闭并继续下一个候选；
 * - 显式编码只尝试该编码，失败时明确报错，不改用其他编码；
 * - 多显卡环境由 Chromium 使用当前活跃 GPU 的 WebCodecs 能力，本模块不指定显卡。
 */
import type { PhoneConnectStreamTargetConfig } from "@zcode/services";
import {
  streamCodecCandidates,
  type PhoneWebStreamCodec,
} from "@/phone-connect/phoneStreamDebugModel.js";

export type PhoneWebVideoEncoderConfig = VideoEncoderConfig & {
  avc?: { format: "annexb" };
  hevc?: { format: "annexb" };
};

export interface PhoneWebEncoderChoice {
  readonly outputCodec: PhoneWebStreamCodec;
  readonly encoder: VideoEncoder;
}

export interface PhoneWebEncoderFactory {
  isConfigSupported(config: PhoneWebVideoEncoderConfig): Promise<{ supported?: boolean }>;
  /** 创建并同步配置编码器；配置失败时必须关闭该实例再抛出。 */
  createConfiguredEncoder(config: PhoneWebVideoEncoderConfig): Promise<VideoEncoder>;
}

interface EncoderCandidate {
  outputCodec: PhoneWebStreamCodec;
  config: PhoneWebVideoEncoderConfig;
}

function autoBitrate(width: number, height: number, fps: number): number {
  const raw = Math.round(width * height * fps * 0.1);
  return Math.max(400_000, Math.min(12_000_000, raw));
}

function encoderCandidates(
  target: PhoneConnectStreamTargetConfig,
  width: number,
  height: number,
): EncoderCandidate[] {
  const bitrate =
    target.bitrateKbps > 0 ? target.bitrateKbps * 1000 : autoBitrate(width, height, target.fps);
  const base: Omit<PhoneWebVideoEncoderConfig, "codec"> = {
    width,
    height,
    bitrate,
    framerate: target.fps,
    latencyMode: "realtime",
  };
  const configsByCodec: Record<PhoneWebStreamCodec, PhoneWebVideoEncoderConfig[]> = {
    av1: [{ ...base, codec: "av01.0.12M.08" }],
    hevc: [{ ...base, codec: "hev1.1.6.L150.B0", hevc: { format: "annexb" } }],
    h264: [
      { ...base, codec: "avc1.640034", avc: { format: "annexb" } },
      { ...base, codec: "avc1.42001f", avc: { format: "annexb" } },
    ],
  };
  return streamCodecCandidates(target.codec).flatMap((outputCodec) =>
    configsByCodec[outputCodec].map((config) => ({ outputCodec, config })),
  );
}

function unsupportedMessage(codec: PhoneConnectStreamTargetConfig["codec"]): string {
  if (codec === "auto") return "当前环境不支持 AV1、HEVC 或 H.264 编码";
  if (codec === "av1") return "当前环境不支持 AV1 编码";
  if (codec === "hevc") return "当前环境不支持 HEVC 编码";
  return "当前环境不支持 H.264 编码";
}

export async function createPhoneWebEncoder(
  target: PhoneConnectStreamTargetConfig,
  width: number,
  height: number,
  factory: PhoneWebEncoderFactory,
): Promise<PhoneWebEncoderChoice> {
  for (const candidate of encoderCandidates(target, width, height)) {
    try {
      const support = await factory.isConfigSupported(candidate.config);
      if (!support.supported) continue;
      // 支持查询通过不代表当前 GPU/编码实现一定能初始化，必须实际配置成功才采用。
      const encoder = await factory.createConfiguredEncoder(candidate.config);
      return { outputCodec: candidate.outputCodec, encoder };
    } catch {
      // 当前候选查询或配置失败：继续尝试下一个候选。
    }
  }
  throw new Error(unsupportedMessage(target.codec));
}
