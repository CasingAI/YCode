import assert from "node:assert/strict";
import test from "node:test";
import type { PhoneConnectStreamTargetConfig } from "@zcode/services";
import { DEFAULT_STREAM_TARGET } from "../src/phone-connect/phoneStreamDebugModel.js";
import {
  createPhoneWebEncoder,
  type PhoneWebEncoderFactory,
  type PhoneWebVideoEncoderConfig,
} from "../src/phone-connect/phoneWebEncoderSelection.js";

interface FakeEncoder {
  readonly configs: PhoneWebVideoEncoderConfig[];
  closed: boolean;
  configure(config: PhoneWebVideoEncoderConfig): void;
  close(): void;
}

function createFactory(options: {
  supported: (config: PhoneWebVideoEncoderConfig) => boolean | Error;
  configure: (config: PhoneWebVideoEncoderConfig) => Error | null;
}): {
  factory: PhoneWebEncoderFactory;
  supportCalls: PhoneWebVideoEncoderConfig[];
  configureCalls: PhoneWebVideoEncoderConfig[];
  attemptedEncoders: FakeEncoder[];
} {
  const supportCalls: PhoneWebVideoEncoderConfig[] = [];
  const configureCalls: PhoneWebVideoEncoderConfig[] = [];
  const attemptedEncoders: FakeEncoder[] = [];
  const factory: PhoneWebEncoderFactory = {
    async isConfigSupported(config) {
      supportCalls.push(config);
      const result = options.supported(config);
      if (result instanceof Error) throw result;
      return { supported: result };
    },
    async createConfiguredEncoder(config) {
      configureCalls.push(config);
      const encoder: FakeEncoder = {
        configs: [],
        closed: false,
        configure(innerConfig) {
          encoder.configs.push(innerConfig);
          const failure = options.configure(innerConfig);
          if (failure) {
            encoder.close();
            throw failure;
          }
        },
        close() {
          encoder.closed = true;
        },
      };
      attemptedEncoders.push(encoder);
      encoder.configure(config);
      return encoder as unknown as VideoEncoder;
    },
  };
  return { factory, supportCalls, configureCalls, attemptedEncoders };
}

function target(codec: PhoneConnectStreamTargetConfig["codec"]): PhoneConnectStreamTargetConfig {
  return { ...DEFAULT_STREAM_TARGET, codec };
}

test("自动选择按 AV1、HEVC、H.264 顺序查询支持，并把实际配置成功的编码器交给调用方", async () => {
  const { factory, supportCalls, attemptedEncoders } = createFactory({
    supported: (config) => config.codec === "av01.0.12M.08",
    configure: () => null,
  });
  const choice = await createPhoneWebEncoder(target("auto"), 720, 1600, factory);
  assert.equal(choice.outputCodec, "av1");
  assert.equal(attemptedEncoders.length, 1);
  assert.equal(attemptedEncoders[0]?.closed, false);
  assert.deepEqual(supportCalls[0], {
    width: 720,
    height: 1600,
    bitrate: 691_200,
    framerate: 6,
    latencyMode: "realtime",
    codec: "av01.0.12M.08",
  });
});

test("支持查询通过但实际配置失败时继续下一候选并关闭失败编码器", async () => {
  const { factory, supportCalls, attemptedEncoders } = createFactory({
    supported: (config) => config.codec.startsWith("av01") || config.codec.startsWith("hev"),
    configure: (config) =>
      config.codec.startsWith("av01") ? new Error("GPU 驱动初始化 AV1 失败") : null,
  });
  const choice = await createPhoneWebEncoder(target("auto"), 360, 800, factory);
  assert.equal(choice.outputCodec, "hevc");
  assert.deepEqual(
    attemptedEncoders.map((encoder) => encoder.closed),
    [true, false],
  );
  assert.deepEqual(
    supportCalls.map((config) => config.codec),
    ["av01.0.12M.08", "hev1.1.6.L150.B0"],
  );
});

test("查询抛错或不支持时继续候选，H.264 先 High 再 Baseline，全部失败给出对应错误", async () => {
  const { factory, supportCalls, attemptedEncoders } = createFactory({
    supported: (config) => {
      if (config.codec.startsWith("av01")) return new Error("查询异常");
      if (config.codec.startsWith("hev")) return false;
      return true;
    },
    configure: (config) =>
      config.codec === "avc1.640034" ? new Error("High profile 配置失败") : null,
  });
  const choice = await createPhoneWebEncoder(target("auto"), 360, 800, factory);
  assert.equal(choice.outputCodec, "h264");
  assert.deepEqual(
    supportCalls.map((config) => config.codec),
    ["av01.0.12M.08", "hev1.1.6.L150.B0", "avc1.640034", "avc1.42001f"],
  );
  assert.deepEqual(
    attemptedEncoders.map((encoder) => encoder.closed),
    [true, false],
  );

  const failing = createFactory({
    supported: () => false,
    configure: () => null,
  });
  await assert.rejects(
    createPhoneWebEncoder(target("auto"), 360, 800, failing.factory),
    /当前环境不支持 AV1、HEVC 或 H\.264 编码/,
  );
});

test("显式编码只尝试指定编码，不支持或配置失败时直接报错且不改用其他编码", async () => {
  const unsupported = createFactory({
    supported: () => false,
    configure: () => null,
  });
  await assert.rejects(
    createPhoneWebEncoder(target("hevc"), 360, 800, unsupported.factory),
    /当前环境不支持 HEVC 编码/,
  );
  assert.deepEqual(
    unsupported.supportCalls.map((config) => config.codec),
    ["hev1.1.6.L150.B0"],
  );
  assert.equal(unsupported.configureCalls.length, 0);

  const configureFails = createFactory({
    supported: () => true,
    configure: () => new Error("配置失败"),
  });
  await assert.rejects(
    createPhoneWebEncoder(target("av1"), 360, 800, configureFails.factory),
    /当前环境不支持 AV1 编码/,
  );
  assert.deepEqual(
    configureFails.supportCalls.map((config) => config.codec),
    ["av01.0.12M.08"],
  );

  const h264Unavailable = createFactory({
    supported: () => false,
    configure: () => null,
  });
  await assert.rejects(
    createPhoneWebEncoder(target("h264"), 360, 800, h264Unavailable.factory),
    /当前环境不支持 H\.264 编码/,
  );
  assert.deepEqual(
    h264Unavailable.supportCalls.map((config) => config.codec),
    ["avc1.640034", "avc1.42001f"],
  );
});
