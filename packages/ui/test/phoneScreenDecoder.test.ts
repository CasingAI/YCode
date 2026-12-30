import assert from "node:assert/strict";
import test from "node:test";
import { PhoneScreenDecoder } from "../src/phone-connect/PhoneScreenDecoder.js";

interface DecodedChunk {
  readonly type: "key" | "delta";
  readonly timestamp: number;
  readonly data: Uint8Array;
}

class FakeVideoDecoder {
  static instances: FakeVideoDecoder[] = [];
  state: "unconfigured" | "configured" | "closed" = "unconfigured";
  readonly configs: VideoDecoderConfig[] = [];
  readonly chunks: DecodedChunk[] = [];

  constructor(
    readonly init: {
      output: (frame: unknown) => void;
      error: (cause: Error) => void;
    },
  ) {
    FakeVideoDecoder.instances.push(this);
  }

  configure(config: VideoDecoderConfig): void {
    this.configs.push(config);
    this.state = "configured";
  }

  decode(chunk: { type: "key" | "delta"; timestamp: number; data: Uint8Array }): void {
    this.chunks.push({
      type: chunk.type,
      timestamp: chunk.timestamp,
      data: chunk.data.slice(),
    });
    this.init.output({ close() {} });
  }

  close(): void {
    this.state = "closed";
  }
}

class FakeEncodedVideoChunk {
  readonly type: "key" | "delta";
  readonly timestamp: number;
  readonly data: Uint8Array;

  constructor(init: { type: "key" | "delta"; timestamp: number; data: Uint8Array }) {
    this.type = init.type;
    this.timestamp = init.timestamp;
    this.data = init.data;
  }
}

function installFakeWebCodecs(): () => void {
  const previousDecoder = Object.getOwnPropertyDescriptor(globalThis, "VideoDecoder");
  const previousChunk = Object.getOwnPropertyDescriptor(globalThis, "EncodedVideoChunk");
  FakeVideoDecoder.instances = [];
  Object.defineProperty(globalThis, "VideoDecoder", {
    configurable: true,
    writable: true,
    value: FakeVideoDecoder,
  });
  Object.defineProperty(globalThis, "EncodedVideoChunk", {
    configurable: true,
    writable: true,
    value: FakeEncodedVideoChunk,
  });
  return () => {
    if (previousDecoder) {
      Object.defineProperty(globalThis, "VideoDecoder", previousDecoder);
    } else {
      delete (globalThis as { VideoDecoder?: unknown }).VideoDecoder;
    }
    if (previousChunk) {
      Object.defineProperty(globalThis, "EncodedVideoChunk", previousChunk);
    } else {
      delete (globalThis as { EncodedVideoChunk?: unknown }).EncodedVideoChunk;
    }
    FakeVideoDecoder.instances = [];
  };
}

test("流信息晚于关键帧到达时先保留最近关键帧，配置就绪后立即解码", () => {
  const restore = installFakeWebCodecs();
  try {
    const frames: unknown[] = [];
    const errors: string[] = [];
    const decoder = new PhoneScreenDecoder({
      onFrame: (frame) => frames.push(frame),
      onError: (message) => errors.push(message),
    });

    // 参数未知时只缓存最近一个关键帧，delta 丢弃且不创建解码器。
    decoder.decode(1, true, new Uint8Array([1, 1]));
    decoder.decode(2, false, new Uint8Array([2, 2]));
    decoder.decode(3, true, new Uint8Array([3, 3]));
    assert.equal(FakeVideoDecoder.instances.length, 0);

    decoder.onStreamMeta("h264", 360, 800);
    assert.equal(errors.length, 0);
    assert.equal(FakeVideoDecoder.instances.length, 1);
    const instance = FakeVideoDecoder.instances[0];
    assert.ok(instance);
    assert.deepEqual(instance.configs, [
      { codec: "avc1.640034", format: "annexb" } as VideoDecoderConfig,
    ]);
    assert.deepEqual(
      instance.chunks.map((chunk) => [chunk.type, chunk.timestamp]),
      [["key", 3 * 33_333]],
    );
    assert.deepEqual(Array.from(instance.chunks[0]?.data ?? []), [3, 3]);
    assert.equal(frames.length, 1);

    // 后续 delta 直接按顺序送入同一解码器。
    decoder.decode(4, false, new Uint8Array([4, 4]));
    assert.deepEqual(
      instance.chunks.map((chunk) => chunk.type),
      ["key", "delta"],
    );
    decoder.dispose();
  } finally {
    restore();
  }
});

test("不支持的编码清空首帧缓冲，之后支持的编码需要等待新关键帧", () => {
  const restore = installFakeWebCodecs();
  try {
    const errors: string[] = [];
    const decoder = new PhoneScreenDecoder({
      onFrame: () => undefined,
      onError: (message) => errors.push(message),
    });
    decoder.decode(1, true, new Uint8Array([1]));
    decoder.onStreamMeta("vp9", 360, 800);
    assert.equal(errors.length, 1);
    assert.equal(FakeVideoDecoder.instances.length, 0);

    decoder.onStreamMeta("h264", 360, 800);
    assert.equal(FakeVideoDecoder.instances.length, 0, "已清空的旧关键帧不能解码");

    decoder.decode(2, true, new Uint8Array([2]));
    assert.equal(FakeVideoDecoder.instances.length, 1);
    assert.equal(FakeVideoDecoder.instances[0]?.chunks[0]?.type, "key");
    decoder.dispose();
  } finally {
    restore();
  }
});

test("配置变化重置解码器，等下一个关键帧后再恢复输出", () => {
  const restore = installFakeWebCodecs();
  try {
    const frames: unknown[] = [];
    const decoder = new PhoneScreenDecoder({
      onFrame: (frame) => frames.push(frame),
      onError: () => undefined,
    });
    decoder.onStreamMeta("h264", 360, 800);
    decoder.decode(1, true, new Uint8Array([1]));
    assert.equal(frames.length, 1);

    decoder.onStreamMeta("h264", 720, 1600);
    decoder.decode(2, false, new Uint8Array([2]));
    assert.equal(FakeVideoDecoder.instances.length, 1, "变化后的 delta 不能启动新解码器");
    decoder.decode(3, true, new Uint8Array([3]));
    assert.equal(FakeVideoDecoder.instances.length, 2);
    assert.deepEqual(
      FakeVideoDecoder.instances[1]?.chunks.map((chunk) => [chunk.type, chunk.timestamp]),
      [["key", 3 * 33_333]],
    );
    assert.equal(frames.length, 2);
    decoder.dispose();
  } finally {
    restore();
  }
});
