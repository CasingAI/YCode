import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Emitter, type DataChannelTransport, type IDisposable } from "@zcode/rpc";
import type { IBrowserPreviewService, IPhoneConnectService } from "@zcode/services";
import {
  AU_KIND_CONTROL,
  AuStreamAssembler,
  BROWSER_PREVIEW_ERROR_BRIDGE,
  BROWSER_PREVIEW_STREAM_PATH,
  PHONE_CONNECT_VIDEO_ERROR_BRIDGE,
  PHONE_CONNECT_VIDEO_META_BRIDGE,
  PHONE_CONNECT_VIDEO_STREAM_PATH,
  encodePhoneConnectVideoFrame,
  encodePhoneConnectVideoMeta,
  parsePhoneConnectVideoControl,
  type PhoneConnectVideoControl,
  type PhoneConnectVideoErrorBridge,
  type PhoneConnectVideoMetaBridge,
} from "@zcode/shared";
import {
  createPhoneConnectVideoClient,
  createBrowserPreviewVideoClient,
  type PhoneConnectVideoClientOptions,
  type PhoneConnectVideoFetch,
  type PhoneConnectVideoTransportProvider,
} from "../src/phoneConnectVideoClient.js";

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
  private readonly onMessageEmitter = new Emitter<Uint8Array>();
  private readonly onCloseEmitter = new Emitter<void>();
  private readonly onErrorEmitter = new Emitter<void>();
  private readonly onBufferedEmitter = new Emitter<void>();

  readonly onMessage = this.onMessageEmitter.event;
  readonly onClose = this.onCloseEmitter.event;
  readonly onError = this.onErrorEmitter.event;
  readonly onBufferedAmountLow = this.onBufferedEmitter.event;

  send(data: Uint8Array): void {
    if (this.readyState !== "open") throw new Error("video channel is not open");
    this.sent.push(data.slice());
  }

  close(): void {
    if (this.readyState === "closed") return;
    this.readyState = "closed";
    this.onCloseEmitter.fire();
  }

  receive(data: Uint8Array): void {
    this.onMessageEmitter.fire(data);
  }

  controls(): PhoneConnectVideoControl[] {
    const assembler = new AuStreamAssembler();
    const controls: PhoneConnectVideoControl[] = [];
    for (const chunk of this.sent) {
      assembler.push(chunk, (frame) => {
        if (frame.kind !== AU_KIND_CONTROL) return;
        const control = parsePhoneConnectVideoControl(frame.payload);
        if (control) controls.push(control);
      });
    }
    return controls;
  }
}

class FakeProvider implements PhoneConnectVideoTransportProvider {
  private channel: DataChannelTransport | null = null;
  private readonly emitter = new Emitter<void>();

  getChannel(): DataChannelTransport | null {
    return this.channel;
  }

  onChange(listener: () => void): IDisposable {
    return this.emitter.event(listener);
  }

  set(channel: DataChannelTransport | null): void {
    this.channel = channel;
    this.emitter.fire();
  }
}

function createFakeService() {
  const onVideo = new Emitter<[number, boolean, Uint8Array]>();
  const onStatus = new Emitter<unknown>();
  let openCalls = 0;
  let closeCalls = 0;
  const service = {
    getStatus: () => Promise.resolve({ state: "running", streaming: true }),
    openStream: () => {
      openCalls += 1;
      return Promise.resolve();
    },
    closeStream: () => {
      closeCalls += 1;
      return Promise.resolve();
    },
    requestIdr: () => Promise.resolve(),
    onVideo: onVideo.event,
    onDidChangeStatus: onStatus.event,
  } as unknown as IPhoneConnectService;
  return {
    service,
    openCalls: () => openCalls,
    closeCalls: () => closeCalls,
  };
}

interface ControlledResponse {
  readonly response: Response;
  enqueue(bytes: Uint8Array): void;
  close(): void;
}

function createStreamResponse(status = 200): ControlledResponse {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const stream = new ReadableStream<Uint8Array>({
    start(next) {
      controller = next;
    },
  });
  return {
    response: new Response(stream, { status }),
    enqueue(bytes) {
      controller.enqueue(bytes);
    },
    close() {
      controller.close();
    },
  };
}

interface FetchRecord {
  readonly input: string;
  readonly signal: AbortSignal | null | undefined;
}

function createClient(options: Partial<PhoneConnectVideoClientOptions> = {}): {
  client: ReturnType<typeof createPhoneConnectVideoClient>;
  chunks: Array<[number, boolean, Uint8Array]>;
  errors: string[];
  baseOpenCalls: () => number;
  baseCloseCalls: () => number;
} {
  const fake = createFakeService();
  const client = createPhoneConnectVideoClient(fake.service, {
    retryDelaysMs: [0, 0],
    ...options,
  });
  const chunks: Array<[number, boolean, Uint8Array]> = [];
  client.service.onVideo((chunk) => chunks.push(chunk));
  const errors: string[] = [];
  const bridge = (
    client.service as unknown as Record<symbol, PhoneConnectVideoErrorBridge | undefined>
  )[PHONE_CONNECT_VIDEO_ERROR_BRIDGE];
  bridge?.subscribe((message) => errors.push(message));
  const metas: Array<{ codec: string; width: number; height: number }> = [];
  const metaBridge = (
    client.service as unknown as Record<symbol, PhoneConnectVideoMetaBridge | undefined>
  )[PHONE_CONNECT_VIDEO_META_BRIDGE];
  metaBridge?.subscribe((meta) => metas.push(meta));
  return {
    client,
    chunks,
    errors,
    metas,
    baseOpenCalls: fake.openCalls,
    baseCloseCalls: fake.closeCalls,
  };
}

describe("浏览器手机互联视频通道", () => {
  it("没有 WebRTC 视频通道时走独立 HTTP 拉流，忽略 meta、从关键帧开始输出", async () => {
    const records: FetchRecord[] = [];
    const streams: ControlledResponse[] = [];
    const fetchVideo: PhoneConnectVideoFetch = async (input, init) => {
      records.push({ input: String(input), signal: init?.signal });
      const stream = createStreamResponse();
      streams.push(stream);
      return stream.response;
    };
    const { client, chunks, metas, baseOpenCalls, baseCloseCalls } = createClient({
      fetch: fetchVideo,
    });

    try {
      await client.service.openStream("s1");
      await waitUntil(() => records.length === 1);
      assert.equal(records[0]?.input, PHONE_CONNECT_VIDEO_STREAM_PATH);
      assert.equal(baseOpenCalls(), 0);
      assert.equal(baseCloseCalls(), 0);

      const stream = streams[0];
      assert.ok(stream);
      const meta = encodePhoneConnectVideoMeta({ codec: "h264", width: 360, height: 800 });
      const key = encodePhoneConnectVideoFrame(10, true, new Uint8Array([1, 2, 3]));
      const delta = encodePhoneConnectVideoFrame(11, false, new Uint8Array([4]));
      const leadingDelta = encodePhoneConnectVideoFrame(9, false, new Uint8Array([8]));

      // 任意切片送入也由装配器还原；首个 delta 必须被丢弃。
      stream.enqueue(leadingDelta);
      stream.enqueue(meta.slice(0, 7));
      stream.enqueue(meta.slice(7));
      stream.enqueue(key.slice(0, 5));
      stream.enqueue(key.slice(5));
      stream.enqueue(delta);
      await waitUntil(() => chunks.length === 2);
      assert.deepEqual(
        chunks.map(([seq, keyframe]) => [seq, keyframe]),
        [
          [10, true],
          [11, false],
        ],
      );
      assert.deepEqual(Array.from(chunks[0]?.[2] ?? []), [1, 2, 3]);
      assert.deepEqual(Array.from(chunks[1]?.[2] ?? []), [4]);
      // 流信息桥（Symbol）与 onVideo 同源，界面解码器按它配置。
      assert.deepEqual(metas, [{ codec: "h264", width: 360, height: 800 }]);

      await client.service.closeStream("s1");
      assert.equal(records[0]?.signal?.aborted, true);
    } finally {
      client.dispose();
    }
  });

  it("视频通道打开后优先走视频通道，关闭后切回 HTTP，恢复后再切回且每次从关键帧开始", async () => {
    const provider = new FakeProvider();
    const video1 = new FakeTransport();
    const video2 = new FakeTransport();
    const records: FetchRecord[] = [];
    const streams: ControlledResponse[] = [];
    const fetchVideo: PhoneConnectVideoFetch = async (input, init) => {
      records.push({ input: String(input), signal: init?.signal });
      const stream = createStreamResponse();
      streams.push(stream);
      return stream.response;
    };
    const { client, chunks } = createClient({ channelProvider: provider, fetch: fetchVideo });

    try {
      await client.service.openStream("s1");
      await waitUntil(() => records.length === 1);
      const firstStream = streams[0];
      assert.ok(firstStream);

      provider.set(video1);
      assert.equal(records[0]?.signal?.aborted, true);
      assert.deepEqual(video1.controls(), [{ op: "subscribe" }]);

      // 视频通道上的起始 delta 丢弃，关键帧及后续 delta 正常输出。
      video1.receive(encodePhoneConnectVideoMeta({ codec: "h264", width: 360, height: 800 }));
      video1.receive(encodePhoneConnectVideoFrame(1, false, new Uint8Array([1])));
      video1.receive(encodePhoneConnectVideoFrame(2, true, new Uint8Array([2])));
      video1.receive(encodePhoneConnectVideoFrame(3, false, new Uint8Array([3])));
      assert.deepEqual(
        chunks.map(([seq]) => seq),
        [2, 3],
      );

      // 视频通道关闭后自动回退 HTTP，并等待新的关键帧。
      video1.close();
      await waitUntil(() => records.length === 2);
      const secondStream = streams[1];
      assert.ok(secondStream);
      secondStream.enqueue(encodePhoneConnectVideoFrame(9, false, new Uint8Array([9])));
      secondStream.enqueue(encodePhoneConnectVideoMeta({ codec: "h264", width: 360, height: 800 }));
      secondStream.enqueue(encodePhoneConnectVideoFrame(10, true, new Uint8Array([10])));
      await waitUntil(() => chunks.length === 3);
      assert.equal(chunks[2]?.[0], 10);
      assert.equal(
        chunks.some(([seq]) => seq === 9),
        false,
      );

      // 新的视频通道可用时再次切回视频，HTTP 立即中断。
      provider.set(video2);
      assert.equal(records[1]?.signal?.aborted, true);
      assert.deepEqual(video2.controls(), [{ op: "subscribe" }]);
      video2.receive(encodePhoneConnectVideoFrame(20, false, new Uint8Array([20])));
      video2.receive(encodePhoneConnectVideoFrame(21, true, new Uint8Array([21])));
      await waitUntil(() => chunks.length === 4);
      assert.equal(chunks[3]?.[0], 21);

      await client.service.closeStream("s1");
      assert.deepEqual(video2.controls(), [{ op: "subscribe" }, { op: "unsubscribe" }]);
      assert.equal(video2.readyState, "open");
    } finally {
      client.dispose();
    }
  });

  it("HTTP 拉流网络失败或流结束时按退避自动重连直到成功", async () => {
    const records: FetchRecord[] = [];
    const streams: ControlledResponse[] = [];
    let call = 0;
    const fetchVideo: PhoneConnectVideoFetch = async (input, init) => {
      call += 1;
      records.push({ input: String(input), signal: init?.signal });
      if (call === 1) throw new Error("network down");
      const stream = createStreamResponse();
      streams.push(stream);
      return stream.response;
    };
    const { client, chunks, errors } = createClient({
      fetch: fetchVideo,
      retryDelaysMs: [0, 0, 0],
    });

    try {
      await client.service.openStream("s1");
      await waitUntil(() => records.length === 2);
      assert.equal(errors.length, 0);
      const ending = streams[0];
      assert.ok(ending);
      ending.enqueue(encodePhoneConnectVideoFrame(1, true, new Uint8Array([1])));
      await waitUntil(() => chunks.length === 1);
      ending.close();
      await waitUntil(() => records.length === 3);
      const finalStream = streams[1];
      assert.ok(finalStream);
      finalStream.enqueue(encodePhoneConnectVideoMeta({ codec: "h264", width: 360, height: 800 }));
      finalStream.enqueue(encodePhoneConnectVideoFrame(2, true, new Uint8Array([2])));
      await waitUntil(() => chunks.length === 2);
      assert.deepEqual(
        chunks.map(([seq, keyframe]) => [seq, keyframe]),
        [
          [1, true],
          [2, true],
        ],
      );
      assert.equal(errors.length, 0);
    } finally {
      client.dispose();
    }
  });

  it("HTTP 401、403、404 停止重连并通过错误桥接交给界面", async () => {
    for (const status of [401, 403, 404]) {
      let calls = 0;
      const fetchVideo: PhoneConnectVideoFetch = async () => {
        calls += 1;
        return new Response(null, { status });
      };
      const { client, errors } = createClient({
        fetch: fetchVideo,
        retryDelaysMs: [0, 0],
      });
      try {
        await client.service.openStream("s1");
        await waitUntil(() => errors.length === 1);
        assert.match(errors[0] ?? "", new RegExp(String(status)));
        await delay(30);
        assert.equal(calls, 1, `HTTP ${status} 不能继续重连`);
      } finally {
        client.dispose();
      }
    }
  });

  it("页面隐藏立即中断 HTTP 拉流与重试，不自动恢复", async () => {
    const listeners = new Set<() => void>();
    const fakeDocument = {
      visibilityState: "visible",
      addEventListener: (_type: string, listener: () => void) => listeners.add(listener),
      removeEventListener: (_type: string, listener: () => void) => listeners.delete(listener),
    };
    const previousDescriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      writable: true,
      value: fakeDocument,
    });
    let calls = 0;
    let signal: AbortSignal | null | undefined;
    const fetchVideo: PhoneConnectVideoFetch = async (_input, init) => {
      calls += 1;
      signal = init?.signal;
      return createStreamResponse().response;
    };
    const { client } = createClient({ fetch: fetchVideo, retryDelaysMs: [5, 5] });
    try {
      await client.service.openStream("s1");
      await waitUntil(() => calls === 1);
      fakeDocument.visibilityState = "hidden";
      for (const listener of Array.from(listeners)) listener();
      assert.equal(signal?.aborted, true);
      await delay(30);
      assert.equal(calls, 1);
      await client.service.closeStream("s1");
    } finally {
      client.dispose();
      if (previousDescriptor) {
        Object.defineProperty(globalThis, "document", previousDescriptor);
      } else {
        delete (globalThis as { document?: unknown }).document;
      }
    }
  });

  it("连接释放时停止视频订阅与 HTTP 拉流，且不关闭共享视频通道", async () => {
    const provider = new FakeProvider();
    const video = new FakeTransport();
    const { client } = createClient({ channelProvider: provider });
    await client.service.openStream("s1");
    provider.set(video);
    assert.deepEqual(video.controls(), [{ op: "subscribe" }]);
    client.dispose();
    assert.deepEqual(video.controls(), [{ op: "subscribe" }, { op: "unsubscribe" }]);
    assert.equal(video.readyState, "open");
  });
});

/** 浏览器画面投影在原服务之上追加的本地观看入口（openStream/closeStream/setVideoTarget/onStreamMeta）。 */
interface BrowserPreviewView extends IBrowserPreviewService {
  openStream(subscriptionId?: string): Promise<void>;
  closeStream(subscriptionId?: string): Promise<void>;
  setVideoTarget(target: string | null): void;
  onStreamMeta(listener: (meta: { codec: string; width: number; height: number }) => void): {
    dispose(): void;
  };
}

function createBrowserClient(options: Partial<PhoneConnectVideoClientOptions> = {}): {
  client: ReturnType<typeof createBrowserPreviewVideoClient<IBrowserPreviewService>>;
  view: BrowserPreviewView;
  chunks: Array<[number, boolean, Uint8Array]>;
  metas: Array<{ codec: string; width: number; height: number }>;
} {
  const onStatus = new Emitter<unknown>();
  const base = {
    getStatus: () => Promise.resolve({ tabs: [], lastOperatedTabId: null }),
    onDidChangeStatus: onStatus.event,
  } as unknown as IBrowserPreviewService;
  const client = createBrowserPreviewVideoClient<IBrowserPreviewService>(base, {
    retryDelaysMs: [0, 0],
    ...options,
  });
  const chunks: Array<[number, boolean, Uint8Array]> = [];
  client.service.onVideo((chunk) => chunks.push(chunk));
  const view = client.service as unknown as BrowserPreviewView;
  const metas: Array<{ codec: string; width: number; height: number }> = [];
  view.onStreamMeta((meta) => metas.push(meta));
  const bridgeMetas: Array<{ codec: string; width: number; height: number }> = [];
  const metaBridge = (
    client.service as unknown as Record<symbol, PhoneConnectVideoMetaBridge | undefined>
  )[PHONE_CONNECT_VIDEO_META_BRIDGE];
  metaBridge?.subscribe((meta) => bridgeMetas.push(meta));
  assert.ok(metaBridge, "浏览器画面投影也必须暴露流信息桥");
  return { client, view, chunks, metas: bridgeMetas };
}

describe("浏览器画面预览通道", () => {
  it("缺省目标走跟随拉流（URL 不带 tab）；错误桥用预览符号，手机符号不可见", async () => {
    const records: FetchRecord[] = [];
    const fetchVideo: PhoneConnectVideoFetch = async (input, init) => {
      records.push({ input: String(input), signal: init?.signal });
      return createStreamResponse().response;
    };
    const { client, view } = createBrowserClient({ fetch: fetchVideo });
    try {
      await view.openStream("browser");
      await waitUntil(() => records.length === 1);
      assert.equal(records[0]?.input, BROWSER_PREVIEW_STREAM_PATH);

      // 401 经预览错误桥交付界面；手机错误桥上没有订阅者也不该收到。
      const failing: PhoneConnectVideoFetch = async () => new Response(null, { status: 401 });
      const { client: failingClient, view: failingView } = createBrowserClient({
        fetch: failing,
      });
      try {
        const errors: string[] = [];
        const bridge = (
          failingClient.service as unknown as Record<
            symbol,
            PhoneConnectVideoErrorBridge | undefined
          >
        )[BROWSER_PREVIEW_ERROR_BRIDGE];
        bridge?.subscribe((message) => errors.push(message));
        const phoneBridge = (
          failingClient.service as unknown as Record<
            symbol,
            PhoneConnectVideoErrorBridge | undefined
          >
        )[PHONE_CONNECT_VIDEO_ERROR_BRIDGE];
        assert.ok(bridge);
        assert.equal(phoneBridge, undefined);
        await failingView.openStream("browser");
        await waitUntil(() => errors.length === 1);
        assert.match(errors[0] ?? "", /401/);
      } finally {
        failingClient.dispose();
      }

      await view.closeStream("browser");
    } finally {
      client.dispose();
    }
  });

  it("浏览器预览致命错误文案归属浏览器画面流；手机通道仍报手机画面流", async () => {
    const failing: PhoneConnectVideoFetch = async () => new Response(null, { status: 404 });
    const { client, view } = createBrowserClient({ fetch: failing });
    try {
      const errors: string[] = [];
      const bridge = (
        client.service as unknown as Record<symbol, PhoneConnectVideoErrorBridge | undefined>
      )[BROWSER_PREVIEW_ERROR_BRIDGE];
      bridge?.subscribe((message) => errors.push(message));
      await view.openStream("browser");
      await waitUntil(() => errors.length === 1);
      assert.equal(errors[0], "无法获取浏览器画面流（HTTP 404）");
      assert.ok(!errors[0]?.includes("手机画面流"));
    } finally {
      client.dispose();
    }

    const phone = createClient({ fetch: failing });
    try {
      await phone.client.service.openStream("s1");
      await waitUntil(() => phone.errors.length === 1);
      assert.equal(phone.errors[0], "无法获取手机画面流（HTTP 404）");
    } finally {
      phone.client.dispose();
    }
  });

  it("切换目标即换流：HTTP 拉流按新目标带 ?tab= 重建并中止旧流", async () => {
    const records: FetchRecord[] = [];
    const streams: ControlledResponse[] = [];
    const fetchVideo: PhoneConnectVideoFetch = async (input, init) => {
      records.push({ input: String(input), signal: init?.signal });
      const stream = createStreamResponse();
      streams.push(stream);
      return stream.response;
    };
    const { client, view } = createBrowserClient({ fetch: fetchVideo });
    try {
      await view.openStream("browser");
      await waitUntil(() => records.length === 1);
      assert.equal(records[0]?.input, BROWSER_PREVIEW_STREAM_PATH);

      view.setVideoTarget("tab-2");
      await waitUntil(() => records.length === 2);
      assert.equal(records[0]?.signal?.aborted, true);
      assert.equal(records[1]?.input, `${BROWSER_PREVIEW_STREAM_PATH}?tab=tab-2`);

      // 同目标重复设置不换流；回跟随目标回到不带 tab 的地址。
      view.setVideoTarget("tab-2");
      await delay(20);
      assert.equal(records.length, 2);
      view.setVideoTarget(null);
      await waitUntil(() => records.length === 3);
      assert.equal(records[2]?.input, BROWSER_PREVIEW_STREAM_PATH);
      assert.equal(records[1]?.signal?.aborted, true);

      await view.closeStream("browser");
    } finally {
      client.dispose();
    }
  });

  it("通道模式下切换目标复用同一通道并重发带目标的订阅控制帧，画面照常输出", async () => {
    const provider = new FakeProvider();
    const video = new FakeTransport();
    const { client, view, chunks, metas } = createBrowserClient({ channelProvider: provider });
    try {
      await view.openStream("browser");
      provider.set(video);
      assert.deepEqual(video.controls(), [{ op: "subscribe" }]);

      video.receive(encodePhoneConnectVideoMeta({ codec: "mjpeg", width: 800, height: 600 }));
      video.receive(encodePhoneConnectVideoFrame(1, true, new Uint8Array([1])));
      await waitUntil(() => chunks.length === 1);
      assert.equal(chunks[0]?.[0], 1);
      // 流内 meta 帧经包装服务透出（浏览器画面的分辨率只在这里）。
      assert.deepEqual(metas, [{ codec: "mjpeg", width: 800, height: 600 }]);

      // 目标变化必须换流：退订旧目标后重发携带目标的订阅；通道本身保持打开。
      view.setVideoTarget("tab-2");
      assert.deepEqual(video.controls(), [
        { op: "subscribe" },
        { op: "unsubscribe" },
        { op: "subscribe", target: "tab-2" },
      ]);
      assert.equal(video.readyState, "open");

      video.receive(encodePhoneConnectVideoMeta({ codec: "mjpeg", width: 800, height: 600 }));
      video.receive(encodePhoneConnectVideoFrame(2, true, new Uint8Array([2])));
      await waitUntil(() => chunks.length === 2);
      assert.equal(chunks[1]?.[0], 2);

      await view.closeStream("browser");
      assert.deepEqual(video.controls()[3], { op: "unsubscribe" });
      assert.equal(video.readyState, "open");
    } finally {
      client.dispose();
    }
  });
});
