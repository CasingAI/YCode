import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Emitter } from "@zcode/rpc";
import type { PhoneConnectStatus, PhoneConnectVideoChunk } from "@zcode/services";
import {
  AU_KIND_META,
  AU_KIND_VIDEO,
  AuStreamAssembler,
  parsePhoneConnectVideoMeta,
  type AuStreamFrame,
} from "@zcode/shared";
import {
  createPhoneConnectVideoSession,
  type PhoneConnectVideoSink,
} from "../src/host/phoneConnectVideoSession.js";

const silentLogger = { info: () => undefined, warn: () => undefined };

function createFakeService(initialStatus: PhoneConnectStatus) {
  const onVideo = new Emitter<PhoneConnectVideoChunk>();
  const onDidChangeStatus = new Emitter<PhoneConnectStatus>();
  let status = initialStatus;
  const openStreamCalls: (string | undefined)[] = [];
  const closeStreamCalls: (string | undefined)[] = [];
  let idrRequests = 0;
  return {
    service: {
      getStatus: () => Promise.resolve(status),
      openStream: (id?: string) => {
        openStreamCalls.push(id);
        return Promise.resolve();
      },
      closeStream: (id?: string) => {
        closeStreamCalls.push(id);
        return Promise.resolve();
      },
      requestIdr: () => {
        idrRequests += 1;
        return Promise.resolve();
      },
      onVideo: onVideo.event,
      onDidChangeStatus: onDidChangeStatus.event,
    },
    openStreamCalls,
    closeStreamCalls,
    idrRequests: () => idrRequests,
    emitStatus(next: PhoneConnectStatus) {
      status = next;
      onDidChangeStatus.fire(next);
    },
    emitVideo(seq: number, keyframe: boolean, data: Uint8Array) {
      onVideo.fire([seq, keyframe, data]);
    },
    disposeEvents() {
      onVideo.dispose();
      onDidChangeStatus.dispose();
    },
  };
}

function createFakeSink() {
  let writable = true;
  let blockNext = false;
  const frames: Uint8Array[] = [];
  const writableListeners = new Set<() => void>();
  const sink: PhoneConnectVideoSink = {
    get writable() {
      return writable;
    },
    write(frame: Uint8Array) {
      if (!writable) throw new Error("sink is not writable");
      frames.push(frame.slice());
      if (blockNext) {
        blockNext = false;
        writable = false;
        return false;
      }
      return true;
    },
    onWritable(listener) {
      writableListeners.add(listener);
      return {
        dispose: () => {
          writableListeners.delete(listener);
        },
      };
    },
    dispose() {
      writableListeners.clear();
    },
  };
  return {
    sink,
    frames,
    blockAfterNextWrite() {
      blockNext = true;
    },
    setWritable(value: boolean) {
      writable = value;
    },
    fireWritable() {
      writable = true;
      for (const listener of Array.from(writableListeners)) listener();
    },
  };
}

function decodeFrames(chunks: Uint8Array[]): AuStreamFrame[] {
  const assembler = new AuStreamAssembler();
  const frames: AuStreamFrame[] = [];
  for (const chunk of chunks) assembler.push(chunk, (frame) => frames.push(frame));
  return frames;
}

async function flush(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

async function waitForIdrThrottle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 300));
}

describe("手机互联视频会话", () => {
  it("没有流信息时不发画面，关闭后释放自己的订阅并摘除监听", async () => {
    const fake = createFakeService({ state: "running", streaming: false });
    const sink = createFakeSink();
    const session = createPhoneConnectVideoSession({
      service: fake.service,
      sink: sink.sink,
      logger: silentLogger,
      transport: "http",
    });
    try {
      session.start();
      await flush();
      assert.equal(fake.openStreamCalls.length, 1);
      assert.ok(fake.openStreamCalls[0]);
      fake.emitVideo(1, true, new Uint8Array([1, 2]));
      assert.equal(sink.frames.length, 0);
      assert.ok(fake.idrRequests() >= 1);

      session.close();
      session.close();
      await flush();
      assert.deepEqual(fake.closeStreamCalls, [fake.openStreamCalls[0]]);

      // 关闭后事件仍会触发但不得再写帧。
      fake.emitStatus({
        state: "running",
        streaming: true,
        stream: { codec: "h264", width: 1080, height: 2400 },
      });
      fake.emitVideo(2, true, new Uint8Array([3, 4]));
      assert.equal(sink.frames.length, 0);
    } finally {
      fake.disposeEvents();
    }
  });

  it("先发流信息，再从关键帧开始发送并丢弃关键帧前的 delta", async () => {
    const fake = createFakeService({ state: "running", streaming: false });
    const sink = createFakeSink();
    const session = createPhoneConnectVideoSession({
      service: fake.service,
      sink: sink.sink,
      logger: silentLogger,
      transport: "http",
    });
    try {
      session.start();
      await flush();
      fake.emitStatus({
        state: "running",
        streaming: true,
        stream: { codec: "h264", width: 720, height: 1600 },
      });
      fake.emitVideo(1, false, new Uint8Array([9]));
      fake.emitVideo(2, true, new Uint8Array([10]));
      fake.emitVideo(3, false, new Uint8Array([11]));

      const frames = decodeFrames(sink.frames);
      assert.equal(frames.length, 3);
      assert.equal(frames[0].kind, AU_KIND_META);
      assert.deepEqual(parsePhoneConnectVideoMeta(frames[0].payload), {
        codec: "h264",
        width: 720,
        height: 1600,
      });
      assert.equal(frames[1].kind, AU_KIND_VIDEO);
      assert.equal(frames[1].seq, 2);
      assert.equal(frames[1].flags, 1);
      assert.equal(frames[2].kind, AU_KIND_VIDEO);
      assert.equal(frames[2].seq, 3);
      assert.equal(frames[2].flags, 0);
    } finally {
      session.close();
      fake.disposeEvents();
    }
  });

  it("中途加入已有流信息：立即发流信息，旧 GOP delta 丢弃，请求关键帧", async () => {
    const fake = createFakeService({
      state: "running",
      streaming: true,
      stream: { codec: "hevc", width: 1080, height: 2400 },
    });
    const sink = createFakeSink();
    const session = createPhoneConnectVideoSession({
      service: fake.service,
      sink: sink.sink,
      logger: silentLogger,
      transport: "http",
    });
    try {
      session.start();
      await flush();
      const beforeIdr = fake.idrRequests();
      assert.ok(beforeIdr >= 1);
      fake.emitVideo(5, false, new Uint8Array([1]));
      fake.emitVideo(6, true, new Uint8Array([2]));
      const frames = decodeFrames(sink.frames);
      assert.equal(frames.length, 2);
      assert.equal(frames[0].kind, AU_KIND_META);
      assert.equal(frames[1].seq, 6);
    } finally {
      session.close();
      fake.disposeEvents();
    }
  });

  it("流信息变化重新发流信息并等待新关键帧", async () => {
    const fake = createFakeService({
      state: "running",
      streaming: true,
      stream: { codec: "h264", width: 1080, height: 2400 },
    });
    const sink = createFakeSink();
    const session = createPhoneConnectVideoSession({
      service: fake.service,
      sink: sink.sink,
      logger: silentLogger,
      transport: "http",
    });
    try {
      session.start();
      await flush();
      fake.emitVideo(1, true, new Uint8Array([1]));
      const before = fake.idrRequests();
      fake.emitStatus({
        state: "running",
        streaming: true,
        stream: { codec: "h264", width: 720, height: 1600 },
      });
      fake.emitVideo(2, false, new Uint8Array([2]));
      fake.emitVideo(3, true, new Uint8Array([3]));
      await waitForIdrThrottle();
      assert.ok(fake.idrRequests() > before);
      const frames = decodeFrames(sink.frames);
      assert.equal(frames.length, 4);
      assert.deepEqual(parsePhoneConnectVideoMeta(frames[0].payload), {
        codec: "h264",
        width: 1080,
        height: 2400,
      });
      assert.equal(frames[1].seq, 1);
      assert.deepEqual(parsePhoneConnectVideoMeta(frames[2].payload), {
        codec: "h264",
        width: 720,
        height: 1600,
      });
      assert.equal(frames[3].seq, 3);
    } finally {
      session.close();
      fake.disposeEvents();
    }
  });

  it("背压时丢弃当前帧并等待回落，回落后重新请求关键帧，不部分发送", async () => {
    const fake = createFakeService({
      state: "running",
      streaming: true,
      stream: { codec: "h264", width: 1080, height: 2400 },
    });
    const sink = createFakeSink();
    const session = createPhoneConnectVideoSession({
      service: fake.service,
      sink: sink.sink,
      logger: silentLogger,
      transport: "http",
    });
    try {
      session.start();
      await flush();
      sink.blockAfterNextWrite();
      fake.emitVideo(1, true, new Uint8Array([1]));
      // 第一帧（关键帧）完整写入但触发高水位；下一帧必须被丢弃。
      fake.emitVideo(2, false, new Uint8Array([2]));
      const afterBlock = decodeFrames(sink.frames);
      assert.equal(afterBlock.length, 2);
      assert.equal(afterBlock[1].seq, 1);

      const beforeDrain = fake.idrRequests();
      sink.fireWritable();
      await waitForIdrThrottle();
      assert.ok(fake.idrRequests() > beforeDrain);
      fake.emitVideo(3, false, new Uint8Array([3]));
      fake.emitVideo(4, true, new Uint8Array([4]));
      const frames = decodeFrames(sink.frames);
      assert.equal(frames.length, 3);
      assert.equal(frames[2].seq, 4);
    } finally {
      session.close();
      fake.disposeEvents();
    }
  });

  it("写入失败回调并关闭会话", async () => {
    const fake = createFakeService({
      state: "running",
      streaming: true,
      stream: { codec: "h264", width: 1080, height: 2400 },
    });
    const sink = createFakeSink();
    let failure: Error | undefined;
    const session = createPhoneConnectVideoSession({
      service: fake.service,
      sink: sink.sink,
      logger: silentLogger,
      transport: "http",
      onFailure: (error) => {
        failure = error;
      },
    });
    try {
      session.start();
      await flush();
      sink.sink.write = () => {
        throw new Error("send failed");
      };
      fake.emitVideo(1, true, new Uint8Array([1]));
      assert.ok(failure);
      assert.equal(session.closed, true);
      await flush();
      assert.equal(fake.closeStreamCalls.length, 1);
    } finally {
      fake.disposeEvents();
    }
  });
});
