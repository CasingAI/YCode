import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type {
  PhoneConnectStreamEvent,
  PhoneConnectStreamInfo,
  PhoneConnectVideoChunk,
} from "@zcode/services";
import {
  AU_KIND_EVENT,
  AuStreamAssembler,
  encodeAuStreamFrame,
  encodePhoneConnectVideoFrame,
  encodePhoneConnectVideoMeta,
} from "@zcode/shared";
import type {
  PhoneConnectDaemonPorts,
  PhoneConnectStreamSocket,
} from "../src/host/phoneConnectPorts.js";
import { createPhoneConnectStream } from "../src/host/phoneConnectStream.js";

/** 内存 socket 替身：测试手动推字节，不连真实 daemon。 */
class FakeStreamSocket implements PhoneConnectStreamSocket {
  private readonly dataListeners = new Set<(chunk: Uint8Array) => void>();
  private readonly closeListeners = new Set<() => void>();
  private readonly errorListeners = new Set<(cause: Error) => void>();
  destroyed = false;

  on(event: "data", listener: (chunk: Uint8Array) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (cause: Error) => void): unknown;
  on(
    event: "data" | "close" | "error",
    listener: ((chunk: Uint8Array) => void) | (() => void) | ((cause: Error) => void),
  ): unknown {
    if (event === "data") this.dataListeners.add(listener as (chunk: Uint8Array) => void);
    if (event === "close") this.closeListeners.add(listener as () => void);
    if (event === "error") this.errorListeners.add(listener as (cause: Error) => void);
    return this;
  }

  emit(chunk: Uint8Array): void {
    this.dataListeners.forEach((listener) => listener(chunk));
  }

  destroy(): void {
    this.destroyed = true;
  }
}

function setup() {
  const sockets: FakeStreamSocket[] = [];
  const metas: (PhoneConnectStreamInfo | null)[] = [];
  const videos: PhoneConnectVideoChunk[] = [];
  const events: PhoneConnectStreamEvent[] = [];
  // watcher 只用这两个端口；其余 control/spawn 端口与该控制器无关。
  const ports = {
    readStreamPort: async () => 4242,
    openStreamSocket: async () => {
      const socket = new FakeStreamSocket();
      sockets.push(socket);
      return socket;
    },
  } as Pick<
    PhoneConnectDaemonPorts,
    "readStreamPort" | "openStreamSocket"
  > as PhoneConnectDaemonPorts;
  const stream = createPhoneConnectStream({
    ports,
    isDaemonRunning: () => true,
    isDisposed: () => false,
    // 与 Host 的 meta 回调一致：同步投影后立刻放行积压视频，闸门才会开。
    onMeta: (meta, flushQueued) => {
      metas.push(meta);
      flushQueued();
    },
    onVideo: (chunk) => videos.push(chunk),
    onStreamEvent: (event) => events.push(event),
    reconnectInitialMs: 1,
    reconnectMaxMs: 4,
  });
  return { stream, sockets, metas, videos, events };
}

const rawJson = (raw: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(raw));

describe("phoneConnectStream 的 kind=4 事件路由", () => {
  it("事件帧解析后转发 onStreamEvent，损坏帧忽略，meta/视频不受影响", async () => {
    const { stream, sockets, metas, videos, events } = setup();
    await stream.open("test");
    const socket = sockets[0];
    assert.ok(socket);

    const bytes = [
      encodePhoneConnectVideoMeta({ codec: "h264", width: 1080, height: 2400 }),
      encodePhoneConnectVideoFrame(1, true, new Uint8Array([1, 2, 3])),
      encodeAuStreamFrame({
        kind: AU_KIND_EVENT,
        payload: rawJson({ type: "pointer", x: 540, y: 1200, client: "sandbox-s1", mono_ms: 10 }),
      }),
      encodeAuStreamFrame({ kind: AU_KIND_EVENT, payload: new TextEncoder().encode("{") }),
      encodeAuStreamFrame({
        kind: AU_KIND_EVENT,
        payload: rawJson({
          type: "input",
          kind: "swipe",
          x1: 1,
          y1: 2,
          x2: 3,
          y2: 4,
          ms: 250,
          client: "sandbox-s1",
          mono_ms: 20,
        }),
      }),
    ];
    const merged = new Uint8Array(bytes.reduce((sum, item) => sum + item.length, 0));
    let offset = 0;
    for (const item of bytes) {
      merged.set(item, offset);
      offset += item.length;
    }
    socket.emit(merged);

    assert.equal(metas.length, 1);
    assert.equal(videos.length, 1);
    assert.deepEqual(events, [
      { type: "pointer", x: 540, y: 1200, client: "sandbox-s1", monoMs: 10 },
      {
        type: "input",
        kind: "swipe",
        x1: 1,
        y1: 2,
        x2: 3,
        y2: 4,
        ms: 250,
        client: "sandbox-s1",
        monoMs: 20,
      },
    ]);
    stream.clearReconnect();
  });

  it("事件不参与 meta 闸门与视频积压队列：meta 之前到达也即时下发", async () => {
    const { stream, sockets, metas, videos, events } = setup();
    await stream.open("test");
    const socket = sockets[0];
    assert.ok(socket);

    // 先来事件后到 meta：事件不该被首帧顺序闸门扣住，视频帧仍应等待 meta+关键帧。
    socket.emit(
      new Uint8Array([
        ...encodeAuStreamFrame({
          kind: AU_KIND_EVENT,
          payload: rawJson({ type: "pointer", x: 1, y: 2, client: "sandbox-s1", mono_ms: 1 }),
        }),
        ...encodeAuStreamFrame({
          kind: AU_KIND_EVENT,
          payload: rawJson({
            type: "input",
            kind: "tap",
            x: 3,
            y: 4,
            client: "sandbox-s1",
            mono_ms: 2,
          }),
        }),
        ...encodePhoneConnectVideoMeta({ codec: "h264", width: 1080, height: 2400 }),
        ...encodePhoneConnectVideoFrame(1, false, new Uint8Array([9])),
      ]),
    );
    assert.equal(events.length, 2, "meta 前的事件必须即时透传");
    assert.equal(metas.length, 1);
    assert.equal(videos.length, 0, "非关键帧在 meta 后仍被闸门扣住");
    stream.clearReconnect();
  });

  it("跨切片帧照常装配：事件帧分多次到达也能拼出", async () => {
    const { stream, sockets, events } = setup();
    await stream.open("test");
    const socket = sockets[0];
    assert.ok(socket);

    const encoded = encodeAuStreamFrame({
      kind: AU_KIND_EVENT,
      payload: rawJson({ type: "pointer", x: 7, y: 8, client: "sandbox-s1", mono_ms: 3 }),
    });
    for (let i = 0; i < encoded.length; i += 5) {
      socket.emit(encoded.slice(i, i + 5));
    }
    assert.deepEqual(events, [{ type: "pointer", x: 7, y: 8, client: "sandbox-s1", monoMs: 3 }]);
    stream.clearReconnect();
  });

  it("装配器对 kind=4 帧头的往返（守护共享常量）", () => {
    const encoded = encodeAuStreamFrame({
      kind: AU_KIND_EVENT,
      payload: rawJson({ type: "pointer", x: 1, y: 1, client: "sandbox-s1", mono_ms: 0 }),
    });
    assert.equal(encoded[0], AU_KIND_EVENT);
    const assembler = new AuStreamAssembler();
    const frames: unknown[] = [];
    assembler.push(encoded, (frame) => frames.push(frame));
    assert.equal(frames.length, 1);
  });
});
