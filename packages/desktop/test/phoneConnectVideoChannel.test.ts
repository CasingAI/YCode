import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Emitter, type DataChannelTransport, type Event } from "@zcode/rpc";
import type { IPhoneConnectService, PhoneConnectStatus } from "@zcode/services";
import {
  AU_KIND_META,
  AU_KIND_VIDEO,
  AuStreamAssembler,
  encodePhoneConnectVideoControl,
  encodePhoneConnectVideoFrame,
  parsePhoneConnectVideoMeta,
  type AuStreamFrame,
  type PhoneConnectVideoControl,
} from "@zcode/shared";
import {
  attachPhoneConnectVideoChannel,
  VIDEO_CHANNEL_CHUNK_BYTES,
  VIDEO_CHANNEL_HIGH_WATER_BYTES,
  type PhoneConnectVideoChannelAttachment,
} from "../src/host/phoneConnectVideoChannel.js";
const silentLogger = { info: () => undefined, warn: () => undefined };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitUntil(condition: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timeout waiting for condition");
    await delay(5);
  }
}

class FakeTransport implements DataChannelTransport {
  readyState = "open";
  bufferedAmount = 0;
  bufferedAmountLowThreshold = 0;
  readonly sent: Uint8Array[] = [];
  closeCalls = 0;
  failOnNextSend: Error | null = null;
  setHighAfterNextSend = false;

  private readonly onMessageEmitter = new Emitter<Uint8Array>();
  private readonly onCloseEmitter = new Emitter<void>();
  private readonly onErrorEmitter = new Emitter<void>();
  private readonly onBufferedEmitter = new Emitter<void>();

  readonly onMessage: Event<Uint8Array> = this.onMessageEmitter.event;
  readonly onClose: Event<void> = this.onCloseEmitter.event;
  readonly onError: Event<void> = this.onErrorEmitter.event;
  readonly onBufferedAmountLow: Event<void> = this.onBufferedEmitter.event;

  send(data: Uint8Array): void {
    if (this.failOnNextSend) {
      const error = this.failOnNextSend;
      this.failOnNextSend = null;
      throw error;
    }
    this.sent.push(data.slice());
    if (this.setHighAfterNextSend) {
      this.setHighAfterNextSend = false;
      this.bufferedAmount = VIDEO_CHANNEL_HIGH_WATER_BYTES + 4096;
    }
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.closeCalls += 1;
    this.readyState = "closed";
    this.onCloseEmitter.fire();
  }

  receive(data: Uint8Array): void {
    this.onMessageEmitter.fire(data);
  }

  fireError(): void {
    this.onErrorEmitter.fire();
  }

  fireLow(): void {
    this.bufferedAmount = 0;
    this.onBufferedEmitter.fire();
  }
}

function createFakeService(initial: PhoneConnectStatus) {
  const onVideo = new Emitter<[number, boolean, Uint8Array]>();
  const onStatus = new Emitter<PhoneConnectStatus>();
  let status = initial;
  const openStreamCalls: (string | undefined)[] = [];
  const closeStreamCalls: (string | undefined)[] = [];
  let idrRequests = 0;
  const service = {
    getStatus: () => Promise.resolve(status),
    openStream: (subscriptionId?: string) => {
      openStreamCalls.push(subscriptionId);
      return Promise.resolve();
    },
    closeStream: (subscriptionId?: string) => {
      closeStreamCalls.push(subscriptionId);
      return Promise.resolve();
    },
    requestIdr: () => {
      idrRequests += 1;
      return Promise.resolve();
    },
    onVideo: onVideo.event,
    onDidChangeStatus: onStatus.event,
  } as unknown as IPhoneConnectService;
  return {
    service,
    openStreamCalls,
    closeStreamCalls,
    idrRequests: () => idrRequests,
    emitStatus(next: PhoneConnectStatus) {
      status = next;
      onStatus.fire(next);
    },
    emitVideo(seq: number, keyframe: boolean, data: Uint8Array) {
      onVideo.fire([seq, keyframe, data]);
    },
    dispose() {
      onVideo.dispose();
      onStatus.dispose();
    },
  };
}

function decodeSent(transport: FakeTransport): AuStreamFrame[] {
  const assembler = new AuStreamAssembler();
  const frames: AuStreamFrame[] = [];
  for (const chunk of transport.sent) assembler.push(chunk, (frame) => frames.push(frame));
  return frames;
}

function controlFrame(control: PhoneConnectVideoControl): Uint8Array {
  return encodePhoneConnectVideoControl(control);
}

function freshService() {
  return createFakeService({
    state: "running",
    streaming: true,
    stream: { codec: "h264", width: 1080, height: 2400 },
  });
}

describe("手机互联 WebRTC 视频数据通道", () => {
  it("收到分片的 subscribe 才订阅；先发流信息，再按 16 KiB 分片发送完整画面帧", async () => {
    const fake = freshService();
    const transport = new FakeTransport();
    let attachment: PhoneConnectVideoChannelAttachment | undefined;
    try {
      attachment = attachPhoneConnectVideoChannel(transport, {
        getService: () => fake.service,
        logger: silentLogger,
      });
      assert.equal(fake.openStreamCalls.length, 0);

      // 控制帧拆成两段送入也必须被装配。
      const subscribe = controlFrame({ op: "subscribe" });
      transport.receive(subscribe.slice(0, 5));
      await delay(0);
      assert.equal(fake.openStreamCalls.length, 0);
      transport.receive(subscribe.slice(5));
      await waitUntil(() => fake.openStreamCalls.length === 1);
      const subscriptionId = fake.openStreamCalls[0];
      assert.ok(subscriptionId);

      // 重复 subscribe 不重复订阅。
      transport.receive(subscribe);
      await delay(0);
      assert.equal(fake.openStreamCalls.length, 1);

      fake.emitVideo(1, false, new Uint8Array([1]));
      const big = new Uint8Array(40 * 1024);
      for (let index = 0; index < big.length; index += 1) big[index] = index % 251;
      fake.emitVideo(2, true, big);
      fake.emitVideo(3, false, new Uint8Array([3]));
      await waitUntil(() => decodeSent(transport).length === 3);

      for (const chunk of transport.sent) {
        assert.ok(chunk.byteLength <= VIDEO_CHANNEL_CHUNK_BYTES);
      }
      const frames = decodeSent(transport);
      assert.equal(frames[0].kind, AU_KIND_META);
      assert.deepEqual(parsePhoneConnectVideoMeta(frames[0].payload), {
        codec: "h264",
        width: 1080,
        height: 2400,
      });
      assert.equal(frames[1].kind, AU_KIND_VIDEO);
      assert.equal(frames[1].seq, 2);
      assert.equal(frames[1].flags, 1);
      assert.deepEqual(frames[1].payload, big);
      assert.equal(frames[2].seq, 3);
      assert.equal(frames[2].flags, 0);
    } finally {
      attachment?.close();
      fake.dispose();
    }
  });

  it("unsubscribe、通道关闭与出错都会释放订阅；关闭后不再写帧", async () => {
    const fake = freshService();
    const transport = new FakeTransport();
    try {
      const attachment = attachPhoneConnectVideoChannel(transport, {
        getService: () => fake.service,
        logger: silentLogger,
      });
      transport.receive(controlFrame({ op: "subscribe" }));
      await waitUntil(() => fake.openStreamCalls.length === 1);
      const first = fake.openStreamCalls[0];

      transport.receive(controlFrame({ op: "unsubscribe" }));
      await waitUntil(() => fake.closeStreamCalls.length === 1);
      assert.equal(fake.closeStreamCalls[0], first);
      const sentAfterUnsubscribe = transport.sent.length;
      fake.emitVideo(1, true, new Uint8Array([1]));
      assert.equal(transport.sent.length, sentAfterUnsubscribe);

      // 同一通道再次订阅使用新的订阅标识。
      transport.receive(controlFrame({ op: "subscribe" }));
      await waitUntil(() => fake.openStreamCalls.length === 2);
      assert.notEqual(fake.openStreamCalls[1], first);

      // 非法控制帧与非控制帧不会改变当前订阅。
      const invalid = new TextEncoder().encode("{not-json");
      const header = new Uint8Array(14);
      const view = new DataView(header.buffer);
      view.setUint8(0, 3);
      view.setUint32(10, invalid.byteLength, false);
      transport.receive(header);
      transport.receive(invalid);
      transport.receive(encodePhoneConnectVideoFrame(1, true, new Uint8Array([9])));
      await delay(0);
      assert.equal(fake.closeStreamCalls.length, 1);

      transport.fireError();
      await waitUntil(() => fake.closeStreamCalls.length === 2);
      assert.equal(fake.closeStreamCalls[1], fake.openStreamCalls[1]);
      assert.equal(transport.readyState, "closed");
      attachment.close();

      // 关闭通道后释放活动订阅并停止写帧。
      const closedTransport = new FakeTransport();
      const second = attachPhoneConnectVideoChannel(closedTransport, {
        getService: () => fake.service,
        logger: silentLogger,
      });
      closedTransport.receive(controlFrame({ op: "subscribe" }));
      await waitUntil(() => fake.openStreamCalls.length === 3);
      closedTransport.close();
      await waitUntil(() => fake.closeStreamCalls.length === 3);
      assert.equal(fake.closeStreamCalls[2], fake.openStreamCalls[2]);
      const sentAfterClose = closedTransport.sent.length;
      fake.emitVideo(2, true, new Uint8Array([2]));
      assert.equal(closedTransport.sent.length, sentAfterClose);
      second.close();
    } finally {
      fake.dispose();
    }
  });

  it("通道高水位时丢弃当前帧，回落后重新请求关键帧并从新关键帧继续", async () => {
    const fake = freshService();
    const transport = new FakeTransport();
    const attachment = attachPhoneConnectVideoChannel(transport, {
      getService: () => fake.service,
      logger: silentLogger,
    });
    try {
      transport.receive(controlFrame({ op: "subscribe" }));
      await waitUntil(() => fake.openStreamCalls.length === 1);

      // meta 正常发送，随后关键帧触发高水位，下一帧 delta 必须被丢弃。
      transport.setHighAfterNextSend = true;
      fake.emitVideo(1, true, new Uint8Array([1]));
      fake.emitVideo(2, false, new Uint8Array([2]));
      assert.equal(decodeSent(transport).length, 2);

      const before = fake.idrRequests();
      transport.fireLow();
      await delay(300);
      assert.ok(fake.idrRequests() > before);

      fake.emitVideo(3, false, new Uint8Array([3]));
      fake.emitVideo(4, true, new Uint8Array([4]));
      const frames = decodeSent(transport);
      assert.equal(frames.length, 3);
      assert.equal(frames[2].seq, 4);
      assert.equal(frames[2].flags, 1);
    } finally {
      attachment.close();
      fake.dispose();
    }
  });

  it("发送抛错时关闭通道并释放订阅", async () => {
    const fake = freshService();
    const transport = new FakeTransport();
    const attachment = attachPhoneConnectVideoChannel(transport, {
      getService: () => fake.service,
      logger: silentLogger,
    });
    try {
      transport.receive(controlFrame({ op: "subscribe" }));
      await waitUntil(() => fake.openStreamCalls.length === 1);
      transport.failOnNextSend = new Error("send failed");
      fake.emitVideo(1, true, new Uint8Array([1]));
      await waitUntil(() => transport.readyState === "closed");
      assert.equal(transport.closeCalls, 1);
      await waitUntil(() => fake.closeStreamCalls.length === 1);
      assert.equal(fake.closeStreamCalls[0], fake.openStreamCalls[0]);
    } finally {
      attachment.close();
      fake.dispose();
    }
  });

  it("没有手机互联服务时关闭视频通道，不影响其他能力", async () => {
    const transport = new FakeTransport();
    const attachment = attachPhoneConnectVideoChannel(transport, {
      getService: () => null,
      logger: silentLogger,
    });
    try {
      transport.receive(controlFrame({ op: "subscribe" }));
      await waitUntil(() => transport.readyState === "closed");
      assert.equal(transport.closeCalls, 1);
    } finally {
      attachment.close();
    }
  });
});
