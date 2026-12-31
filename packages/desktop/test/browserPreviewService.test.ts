import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { Event } from "@zcode/rpc";
import {
  AU_KIND_META,
  AU_KIND_VIDEO,
  AuStreamAssembler,
  encodePhoneConnectVideoControl,
  parsePhoneConnectVideoMeta,
  type AuStreamFrame,
} from "@zcode/shared";
import {
  createBrowserPreviewRuntime,
  type BrowserPreviewConnection,
} from "../src/host/browserPreviewService.js";
import { attachBrowserPreviewVideoChannel } from "../src/host/browserPreviewVideoChannel.js";

const silentLogger = { info: () => undefined, warn: () => undefined };

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface RecordedControl {
  op:
    | "subscribe"
    | "unsubscribe"
    | "get-capture-config"
    | "apply-capture-config"
    | "reset-capture-config";
  target?: string;
  config?: unknown;
}

/** 发出的完整控制（含请求标识）：参数请求按它关联回执。 */
interface SentControl extends RecordedControl {
  requestId: string;
}

function createHarness() {
  const controls: RecordedControl[] = [];
  const sent: SentControl[] = [];
  const runtime = createBrowserPreviewRuntime({
    postControl: (control) => {
      sent.push({ ...control });
      // 记录剥离请求标识的形状：订阅断言只关心操作与目标。
      const { requestId: _requestId, ...rest } = control;
      controls.push(rest as RecordedControl);
    },
    logger: silentLogger,
  });
  const decoded: AuStreamFrame[][] = [];
  const statuses: Array<{
    streaming: boolean;
    stream?: { codec: string; width: number; height: number } | null;
  }> = [];

  /** 订阅一条连接的投影事件并按通道装配帧。 */
  const watch = (conn: BrowserPreviewConnection, slot: number): void => {
    decoded[slot] = [];
    statuses[slot] = { streaming: false };
    const assembler = new AuStreamAssembler();
    conn.service.onVideo(([seq, keyframe, payload]) => {
      // 视频会话发出的 AU 需要套回信封才能过装配器，保持与真实消费面一致。
      assembler.push(encodeFrameForAssembly(seq, keyframe, payload), (frame) =>
        decoded[slot].push(frame),
      );
    });
    conn.service.onDidChangeStatus((status) => {
      statuses[slot] = status;
    });
  };

  return { runtime, controls, sent, decoded, statuses, watch };
}

/** 组一个完整 AU 帧流（信封：kind/flags/seq/len），供装配器解回。 */
function encodeFrameForAssembly(seq: number, keyframe: boolean, payload: Uint8Array): Uint8Array {
  const header = new Uint8Array(14);
  const view = new DataView(header.buffer);
  view.setUint8(0, AU_KIND_VIDEO);
  view.setUint8(1, keyframe ? 1 : 0);
  view.setBigUint64(2, BigInt(seq), true);
  view.setUint32(10, payload.byteLength, false);
  const out = new Uint8Array(header.byteLength + payload.byteLength);
  out.set(header, 0);
  out.set(payload, header.byteLength);
  return out;
}

function statusMessage(
  tabs: Array<{ tabId: string; title: string; url: string; active: boolean }>,
  lastOperatedTabId: string | null,
) {
  return {
    type: "browser-preview-status" as const,
    tabs,
    lastOperatedTabId,
  };
}

function frameMessage(params: {
  tabId: string;
  seq: number;
  keyframe?: boolean;
  payload?: Uint8Array;
  meta?: { codec: string; width: number; height: number };
}) {
  return {
    type: "browser-preview-frame" as const,
    tabId: params.tabId,
    seq: params.seq,
    keyframe: params.keyframe ?? true,
    payload: params.payload ?? new Uint8Array([1, 2, 3]),
    ...(params.meta ? { meta: params.meta } : {}),
  };
}

describe("浏览器画面预览宿主核心", () => {
  it("跟随模式：标签事实到达后解析最近被操作的标签并发起订阅；流信息帧先于画面帧重投", async () => {
    const { runtime, controls, decoded, statuses, watch } = createHarness();
    const conn = runtime.createConnection("conn-1", null);
    watch(conn, 0);

    // 尚无任何标签事实：也必须先发事实登记（冷启动契约），否则两侧互相等待。
    await delay(0);
    assert.deepEqual(controls, [{ op: "subscribe" }]);

    runtime.handleStatus(
      statusMessage(
        [
          { tabId: "tab-1", title: "文档", url: "https://a.example/", active: true },
          { tabId: "tab-2", title: "控制台", url: "https://b.example/", active: false },
        ],
        "tab-2",
      ),
    );
    await delay(0);
    // 跟随最近被 AI 操作的标签（而非激活标签）；登记保持，叠加采集订阅。
    assert.deepEqual(controls, [{ op: "subscribe" }, { op: "subscribe", target: "tab-2" }]);
    // 流信息未到：投影状态仍是未出流。
    assert.equal(statuses[0].streaming, false);

    runtime.handleFrame(
      frameMessage({
        tabId: "tab-2",
        seq: 1,
        meta: { codec: "mjpeg", width: 800, height: 600 },
      }),
    );
    runtime.handleFrame(frameMessage({ tabId: "tab-2", seq: 2, keyframe: false }));
    await delay(0);
    // 先流信息后画面帧，画面帧按原序号与关键帧标记到达。
    assert.equal(decoded[0].length, 2);
    assert.deepEqual(decoded[0][0], {
      kind: AU_KIND_VIDEO,
      flags: 1,
      seq: 1,
      payload: new Uint8Array([1, 2, 3]),
    });
    assert.equal(decoded[0][1].seq, 2);
    assert.equal(decoded[0][1].flags, 0);
    assert.deepEqual(statuses[0], {
      streaming: true,
      stream: { codec: "mjpeg", width: 800, height: 600 },
    });
    conn.close();
  });

  it("显式目标只收该标签的帧；多条连接按各自解析目标扇出", async () => {
    const { runtime, controls, decoded, watch } = createHarness();
    const follow = runtime.createConnection("conn-follow", null);
    const pinned = runtime.createConnection("conn-pinned", "tab-1");
    watch(follow, 0);
    watch(pinned, 1);

    runtime.handleStatus(
      statusMessage(
        [
          { tabId: "tab-1", title: "文档", url: "https://a.example/", active: true },
          { tabId: "tab-2", title: "控制台", url: "https://b.example/", active: false },
        ],
        "tab-2",
      ),
    );
    await delay(0);
    // 登记先发一次；跟随连接订 tab-2，显式连接订 tab-1。
    assert.deepEqual(controls, [
      { op: "subscribe" },
      { op: "subscribe", target: "tab-2" },
      { op: "subscribe", target: "tab-1" },
    ]);

    runtime.handleFrame(frameMessage({ tabId: "tab-1", seq: 1 }));
    runtime.handleFrame(frameMessage({ tabId: "tab-2", seq: 2 }));
    await delay(0);
    assert.equal(decoded[0].length, 1);
    assert.equal(decoded[0][0].seq, 2);
    assert.equal(decoded[1].length, 1);
    assert.equal(decoded[1][0].seq, 1);
    follow.close();
    pinned.close();
  });

  it("AI 换标签后跟随连接重定目标：退订旧目标、订阅新目标并重投状态", async () => {
    const { runtime, controls, statuses, watch } = createHarness();
    const conn = runtime.createConnection("conn-1", null);
    watch(conn, 0);
    runtime.handleStatus(
      statusMessage(
        [
          { tabId: "tab-1", title: "文档", url: "https://a.example/", active: true },
          { tabId: "tab-2", title: "控制台", url: "https://b.example/", active: false },
        ],
        "tab-1",
      ),
    );
    await delay(0);
    assert.deepEqual(controls, [{ op: "subscribe" }, { op: "subscribe", target: "tab-1" }]);

    runtime.handleFrame(
      frameMessage({ tabId: "tab-1", seq: 1, meta: { codec: "mjpeg", width: 800, height: 600 } }),
    );
    await delay(0);
    assert.equal(statuses[0].streaming, true);

    runtime.handleStatus(
      statusMessage(
        [
          { tabId: "tab-1", title: "文档", url: "https://a.example/", active: false },
          { tabId: "tab-2", title: "控制台", url: "https://b.example/", active: true },
        ],
        "tab-2",
      ),
    );
    await delay(0);
    assert.deepEqual(controls, [
      { op: "subscribe" },
      { op: "subscribe", target: "tab-1" },
      { op: "unsubscribe", target: "tab-1" },
      { op: "subscribe", target: "tab-2" },
    ]);
    // 已缓存 meta 只属于旧标签：新目标尚未出流，状态如实回落。
    assert.equal(statuses[0].streaming, false);

    runtime.handleFrame(
      frameMessage({ tabId: "tab-2", seq: 5, meta: { codec: "mjpeg", width: 1024, height: 768 } }),
    );
    await delay(0);
    assert.deepEqual(statuses[0], {
      streaming: true,
      stream: { codec: "mjpeg", width: 1024, height: 768 },
    });
    conn.close();
  });

  it("显式目标不存在时不订阅；目标出现后自动接上", async () => {
    const { runtime, controls, watch } = createHarness();
    const conn = runtime.createConnection("conn-1", "tab-9");
    watch(conn, 0);
    runtime.handleStatus(
      statusMessage(
        [{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }],
        null,
      ),
    );
    await delay(0);
    // 登记已发；显式目标不在事实里时只登记、不采集。
    assert.deepEqual(controls, [{ op: "subscribe" }]);

    runtime.handleStatus(
      statusMessage(
        [
          { tabId: "tab-1", title: "文档", url: "https://a.example/", active: true },
          { tabId: "tab-9", title: "新标签", url: "https://x.example/", active: false },
        ],
        null,
      ),
    );
    await delay(0);
    assert.deepEqual(controls, [{ op: "subscribe" }, { op: "subscribe", target: "tab-9" }]);
    conn.close();
  });

  it("关闭连接退订当前目标且幂等；同键重建先关旧连接", async () => {
    const { runtime, controls, decoded, watch } = createHarness();
    const conn = runtime.createConnection("conn-1", null);
    watch(conn, 0);
    runtime.handleStatus(
      statusMessage(
        [{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }],
        "tab-1",
      ),
    );
    await delay(0);
    assert.deepEqual(controls, [{ op: "subscribe" }, { op: "subscribe", target: "tab-1" }]);

    conn.close();
    conn.close();
    // 登记与宿主同生命周期：关连接只退订采集目标，不撤登记。
    assert.deepEqual(controls, [
      { op: "subscribe" },
      { op: "subscribe", target: "tab-1" },
      { op: "unsubscribe", target: "tab-1" },
    ]);
    // 关闭后不再收帧。
    runtime.handleFrame(frameMessage({ tabId: "tab-1", seq: 3 }));
    await delay(0);
    assert.equal(decoded[0].length, 0);

    // 同键重建：新连接重新订阅，旧事件监听不再收到帧。
    const reborn = runtime.createConnection("conn-1", null);
    watch(reborn, 1);
    runtime.handleFrame(
      frameMessage({ tabId: "tab-1", seq: 4, meta: { codec: "mjpeg", width: 640, height: 480 } }),
    );
    await delay(0);
    assert.deepEqual(controls, [
      { op: "subscribe" },
      { op: "subscribe", target: "tab-1" },
      { op: "unsubscribe", target: "tab-1" },
      { op: "subscribe", target: "tab-1" },
    ]);
    assert.equal(decoded[0].length, 0);
    assert.equal(decoded[1].length, 1);
    reborn.close();
  });

  it("冷启动：首次观看连接登记一次，不随连接重复；空事实不产生采集订阅", async () => {
    const { runtime, controls } = createHarness();
    const conn1 = runtime.createConnection("conn-1", null);
    await delay(0);
    assert.deepEqual(controls, [{ op: "subscribe" }]);

    // 第二条连接不重复登记。
    const conn2 = runtime.createConnection("conn-2", null);
    await delay(0);
    assert.deepEqual(controls, [{ op: "subscribe" }]);

    // 空事实回推不产生任何采集订阅。
    runtime.handleStatus(statusMessage([], null));
    await delay(0);
    assert.deepEqual(controls, [{ op: "subscribe" }]);

    // 标签出现后两条跟随连接各自发起采集订阅。
    runtime.handleStatus(
      statusMessage(
        [{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }],
        "tab-1",
      ),
    );
    await delay(0);
    assert.deepEqual(controls, [
      { op: "subscribe" },
      { op: "subscribe", target: "tab-1" },
      { op: "subscribe", target: "tab-1" },
    ]);

    conn1.close();
    conn2.close();
    // 关闭只退订采集，登记保留（宿主退出由主进程全量清理）。
    assert.deepEqual(controls, [
      { op: "subscribe" },
      { op: "subscribe", target: "tab-1" },
      { op: "subscribe", target: "tab-1" },
      { op: "unsubscribe", target: "tab-1" },
      { op: "unsubscribe", target: "tab-1" },
    ]);
  });

  it("冷启动：尚无观看连接时，远端订阅状态事件即登记并收到后续标签事实", async () => {
    const { runtime, controls } = createHarness();
    const statusEvents: Array<{ tabs: unknown[]; lastOperatedTabId: string | null }> = [];
    runtime.service.onDidChangeStatus((event) => {
      statusEvents.push(event);
    });
    await delay(0);
    // 网页端打开页面先监听状态再查询，监听本身必须触发登记（不能等观看连接）。
    assert.deepEqual(controls, [{ op: "subscribe" }]);

    // 没有观看连接时查询状态只读事实，不重复登记、不产生采集订阅。
    assert.deepEqual(await runtime.service.getStatus(), { tabs: [], lastOperatedTabId: null });
    await delay(0);
    assert.deepEqual(controls, [{ op: "subscribe" }]);

    runtime.handleStatus(
      statusMessage(
        [{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }],
        "tab-1",
      ),
    );
    assert.deepEqual(await runtime.service.getStatus(), {
      tabs: [{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }],
      lastOperatedTabId: "tab-1",
    });
    assert.equal(statusEvents.length, 1);
    assert.deepEqual(controls, [{ op: "subscribe" }]);
  });

  it("冷启动：未订阅状态事件时，远端首次查询状态也触发登记且只登记一次", async () => {
    const { runtime, controls } = createHarness();
    assert.deepEqual(await runtime.service.getStatus(), { tabs: [], lastOperatedTabId: null });
    await delay(0);
    assert.deepEqual(controls, [{ op: "subscribe" }]);

    await runtime.service.getStatus();
    await delay(0);
    assert.deepEqual(controls, [{ op: "subscribe" }]);
  });

  it("观看中标签被关闭：跟随连接退订旧目标并改订默认标签（死指针也回退）", async () => {
    const { runtime, controls, statuses, watch } = createHarness();
    const conn = runtime.createConnection("conn-1", null);
    watch(conn, 0);
    runtime.handleStatus(
      statusMessage(
        [
          { tabId: "tab-1", title: "文档", url: "https://a.example/", active: false },
          { tabId: "tab-2", title: "控制台", url: "https://b.example/", active: true },
        ],
        "tab-2",
      ),
    );
    await delay(0);
    assert.deepEqual(controls, [{ op: "subscribe" }, { op: "subscribe", target: "tab-2" }]);
    assert.equal(statuses[0].streaming, false);

    // 被观看的 tab-2 被桌面关闭：主进程清理指针后广播，跟随连接退订旧目标、
    // 改订剩余的默认（激活）标签；死指针（即使残留）也不阻断回退。
    runtime.handleStatus(
      statusMessage(
        [{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }],
        null,
      ),
    );
    await delay(0);
    assert.deepEqual(controls, [
      { op: "subscribe" },
      { op: "subscribe", target: "tab-2" },
      { op: "unsubscribe", target: "tab-2" },
      { op: "subscribe", target: "tab-1" },
    ]);
    conn.close();
  });

  it("观看中标签被关闭：显式目标退订且死目标流信息被清理，不再误报有流", async () => {
    const { runtime, controls, watch } = createHarness();
    const conn = runtime.createConnection("conn-1", "tab-1");
    watch(conn, 0);
    runtime.handleStatus(
      statusMessage(
        [{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }],
        "tab-1",
      ),
    );
    runtime.handleFrame(
      frameMessage({ tabId: "tab-1", seq: 1, meta: { codec: "mjpeg", width: 640, height: 480 } }),
    );
    await delay(0);
    assert.deepEqual(await conn.service.getStatus(), {
      streaming: true,
      stream: { codec: "mjpeg", width: 640, height: 480 },
    });

    // tab-1 被桌面关闭：退订显式目标；残留的流信息同步清理，连接回到"无流"
    // 而不是拿旧 meta 冻着最后一帧。
    runtime.handleStatus(statusMessage([], null));
    await delay(0);
    assert.deepEqual(controls, [
      { op: "subscribe" },
      { op: "subscribe", target: "tab-1" },
      { op: "unsubscribe", target: "tab-1" },
    ]);
    assert.deepEqual(await conn.service.getStatus(), { streaming: false });
    conn.close();
  });

  it("RPC 服务投影只承载标签事实；dispose 收口全部连接", async () => {
    const { runtime, controls } = createHarness();
    const statusEvents: Array<{ tabs: unknown[]; lastOperatedTabId: string | null }> = [];
    const listener: Event<{ tabs: unknown[]; lastOperatedTabId: string | null }> = (event) => {
      statusEvents.push(event);
    };
    runtime.service.onDidChangeStatus(listener);
    const conn = runtime.createConnection("conn-1", null);
    runtime.handleStatus(
      statusMessage(
        [{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }],
        "tab-1",
      ),
    );
    assert.deepEqual(await runtime.service.getStatus(), {
      tabs: [{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }],
      lastOperatedTabId: "tab-1",
    });
    assert.equal(statusEvents.length, 1);

    runtime.dispose();
    // dispose 收口全部连接的采集订阅；登记与宿主同生命周期，不在此撤。
    assert.deepEqual(controls, [
      { op: "subscribe" },
      { op: "subscribe", target: "tab-1" },
      { op: "unsubscribe", target: "tab-1" },
    ]);
  });
});

describe("浏览器预览 WebRTC 数据通道附着", () => {
  /** 与手机视频通道测试同一套假通道：记录发送字节、支持注入接收与错误。 */
  class FakeTransport {
    readyState: "open" | "closed" = "open";
    readonly sent: Uint8Array[] = [];
    private readonly listeners: Array<(data: Uint8Array) => void> = [];
    private readonly closeListeners: Array<() => void> = [];
    private readonly errorListeners: Array<() => void> = [];

    get bufferedAmount(): number {
      return 0;
    }
    get bufferedAmountLowThreshold(): number {
      return 0;
    }
    set bufferedAmountLowThreshold(_value: number) {}

    send(data: Uint8Array): void {
      if (this.readyState === "closed") throw new Error("channel closed");
      this.sent.push(data.slice());
    }
    close(): void {
      if (this.readyState === "closed") return;
      this.readyState = "closed";
      for (const listener of [...this.closeListeners]) listener();
    }
    receive(data: Uint8Array): void {
      for (const listener of [...this.listeners]) listener(data);
    }
    fireError(): void {
      for (const listener of [...this.errorListeners]) listener();
    }
    get onMessage(): Event<Uint8Array> {
      return (listener) => {
        this.listeners.push(listener);
        return { dispose: () => void this.listeners.splice(this.listeners.indexOf(listener), 1) };
      };
    }
    get onClose(): Event<void> {
      return (listener) => {
        this.closeListeners.push(listener);
        return {
          dispose: () => void this.closeListeners.splice(this.closeListeners.indexOf(listener), 1),
        };
      };
    }
    get onError(): Event<void> {
      return (listener) => {
        this.errorListeners.push(listener);
        return {
          dispose: () => void this.errorListeners.splice(this.errorListeners.indexOf(listener), 1),
        };
      };
    }
    get onBufferedAmountLow(): Event<void> {
      return () => ({ dispose: () => undefined });
    }
  }

  function decodeSent(transport: FakeTransport): AuStreamFrame[] {
    const assembler = new AuStreamAssembler();
    const frames: AuStreamFrame[] = [];
    for (const chunk of transport.sent) assembler.push(chunk, (frame) => frames.push(frame));
    return frames;
  }

  it("subscribe 后按标签事实订阅并发帧；显式换目标走关旧开新", async () => {
    const controls: RecordedControl[] = [];
    const runtime = createBrowserPreviewRuntime({
      postControl: (control) => {
        // 记录剥离请求标识的形状：订阅断言只关心操作与目标。
        const { requestId: _requestId, ...rest } = control;
        controls.push(rest as RecordedControl);
      },
      logger: silentLogger,
    });
    const transport = new FakeTransport();
    const attachment = attachBrowserPreviewVideoChannel(transport, {
      runtime,
      logger: silentLogger,
    });
    try {
      // 缺省 target：先发事实登记（冷启动契约），无标签事实时没有采集订阅。
      transport.receive(encodePhoneConnectVideoControl({ op: "subscribe" }));
      await delay(0);
      assert.deepEqual(controls, [{ op: "subscribe" }]);

      runtime.handleStatus(
        statusMessage(
          [
            { tabId: "tab-1", title: "文档", url: "https://a.example/", active: true },
            { tabId: "tab-2", title: "控制台", url: "https://b.example/", active: false },
          ],
          "tab-1",
        ),
      );
      await delay(0);
      assert.deepEqual(controls, [{ op: "subscribe" }, { op: "subscribe", target: "tab-1" }]);

      runtime.handleFrame(
        frameMessage({ tabId: "tab-1", seq: 1, meta: { codec: "mjpeg", width: 800, height: 600 } }),
      );
      runtime.handleFrame(frameMessage({ tabId: "tab-1", seq: 2, keyframe: false }));
      await delay(0);
      // 流信息 + 关键帧（seq 1）+ 后续帧（seq 2）。
      const frames = decodeSent(transport);
      assert.equal(frames.length, 3);
      assert.equal(frames[0].kind, AU_KIND_META);
      assert.deepEqual(parsePhoneConnectVideoMeta(frames[0].payload), {
        codec: "mjpeg",
        width: 800,
        height: 600,
      });
      assert.equal(frames[1].kind, AU_KIND_VIDEO);
      assert.equal(frames[1].seq, 1);
      assert.equal(frames[1].flags, 1);
      assert.equal(frames[2].kind, AU_KIND_VIDEO);
      assert.equal(frames[2].seq, 2);
      assert.equal(frames[2].flags, 0);

      // 显式换目标：关旧会话退订旧目标，再订阅新目标。
      transport.receive(encodePhoneConnectVideoControl({ op: "subscribe", target: "tab-2" }));
      await delay(0);
      assert.deepEqual(controls, [
        { op: "subscribe" },
        { op: "subscribe", target: "tab-1" },
        { op: "unsubscribe", target: "tab-1" },
        { op: "subscribe", target: "tab-2" },
      ]);
      // 同目标重复 subscribe 幂等。
      transport.receive(encodePhoneConnectVideoControl({ op: "subscribe", target: "tab-2" }));
      await delay(0);
      assert.equal(controls.length, 4);
    } finally {
      attachment.close();
      runtime.dispose();
    }
  });

  it("unsubscribe 与通道关闭都释放订阅并退订；关闭后不再写帧", async () => {
    const controls: RecordedControl[] = [];
    const runtime = createBrowserPreviewRuntime({
      postControl: (control) => {
        // 记录剥离请求标识的形状：订阅断言只关心操作与目标。
        const { requestId: _requestId, ...rest } = control;
        controls.push(rest as RecordedControl);
      },
      logger: silentLogger,
    });
    const transport = new FakeTransport();
    const attachment = attachBrowserPreviewVideoChannel(transport, {
      runtime,
      logger: silentLogger,
    });
    try {
      runtime.handleStatus(
        statusMessage(
          [{ tabId: "tab-1", title: "文档", url: "https://a.example/", active: true }],
          "tab-1",
        ),
      );
      transport.receive(encodePhoneConnectVideoControl({ op: "subscribe" }));
      await delay(0);
      assert.deepEqual(controls, [{ op: "subscribe" }, { op: "subscribe", target: "tab-1" }]);

      transport.receive(encodePhoneConnectVideoControl({ op: "unsubscribe" }));
      await delay(0);
      assert.deepEqual(controls, [
        { op: "subscribe" },
        { op: "subscribe", target: "tab-1" },
        { op: "unsubscribe", target: "tab-1" },
      ]);
      const sentAfterUnsubscribe = transport.sent.length;
      runtime.handleFrame(frameMessage({ tabId: "tab-1", seq: 3 }));
      await delay(0);
      assert.equal(transport.sent.length, sentAfterUnsubscribe);

      // 重新订阅后直接关闭通道：会话与连接一并收口。
      transport.receive(encodePhoneConnectVideoControl({ op: "subscribe" }));
      await delay(0);
      assert.equal(controls.length, 4);
      attachment.close();
      assert.equal(transport.readyState, "closed");
      assert.deepEqual(controls, [
        { op: "subscribe" },
        { op: "subscribe", target: "tab-1" },
        { op: "unsubscribe", target: "tab-1" },
        { op: "subscribe", target: "tab-1" },
        { op: "unsubscribe", target: "tab-1" },
      ]);
    } finally {
      runtime.dispose();
    }
  });

  it("画面参数请求：转发带请求标识，回执按标识落到等待中的调用；越界在宿主侧先拒", async () => {
    const { runtime, sent } = createHarness();
    try {
      const config = { fps: 15, quality: 75, maxWidth: 1600, maxHeight: 900 };
      // 查询：转发请求标识，回执按标识解等待。
      const getPending = runtime.service.getCaptureConfig();
      await delay(0);
      const sentGet = sent.at(-1)!;
      assert.equal(sentGet.op, "get-capture-config");
      assert.notEqual(sentGet.requestId, "");
      runtime.handleCaptureConfigResult({
        type: "browser-preview-capture-config-result",
        requestId: sentGet.requestId,
        ok: true,
        config,
      });
      assert.deepEqual(await getPending, config);

      // 应用：越界参数在宿主侧就被拒绝，不发请求（sent 不增长）。
      const before = sent.length;
      await assert.rejects(
        runtime.service.applyCaptureConfig({ fps: 0, quality: 75, maxWidth: 1600, maxHeight: 900 }),
        /out of range/,
      );
      assert.equal(sent.length, before);

      // 应用合法参数被主进程拒绝：服务调用拒绝（观看端保持原值）。
      const applyPending = runtime.service.applyCaptureConfig(config);
      await delay(0);
      const sentApply = sent.at(-1)!;
      assert.equal(sentApply.op, "apply-capture-config");
      assert.deepEqual(sentApply.config, config);
      runtime.handleCaptureConfigResult({
        type: "browser-preview-capture-config-result",
        requestId: sentApply.requestId,
        ok: false,
        config,
      });
      await assert.rejects(applyPending, /capture config request failed/);

      // 未知请求标识的回执安全忽略，不抛错。
      runtime.handleCaptureConfigResult({
        type: "browser-preview-capture-config-result",
        requestId: "unknown",
        ok: true,
        config,
      });
    } finally {
      runtime.dispose();
    }
  });

  it("宿主退出时未决的参数请求明确失败，不挂死调用方", async () => {
    const { runtime } = createHarness();
    const pending = runtime.service.getCaptureConfig();
    await delay(0);
    runtime.dispose();
    await assert.rejects(pending, /capture config request/);
  });
});
