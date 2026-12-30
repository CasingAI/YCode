import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { RTCPeerConnection, type RTCDataChannel } from "werift";
import { Emitter, createDataChannelSocket, VSBuffer, type DataChannelTransport } from "@zcode/rpc";
import type { IPhoneConnectService, PhoneConnectStatus } from "@zcode/services";
import {
  AU_KIND_META,
  AU_KIND_VIDEO,
  AuStreamAssembler,
  encodePhoneConnectVideoControl,
  parsePhoneConnectVideoMeta,
  HostMessageTypes,
  type AuStreamFrame,
} from "@zcode/shared";
import { createWeriftPeerFactory } from "../src/host/mobileRemoteControlWebRtcPeer.js";
import type { WebRtcPeer } from "../src/host/mobileRemoteControlWebRtcPeer.js";
import { attachPhoneConnectVideoChannel } from "../src/host/phoneConnectVideoChannel.js";
import { attachBrowserPreviewVideoChannel } from "../src/host/browserPreviewVideoChannel.js";
import { createBrowserPreviewRuntime } from "../src/host/browserPreviewService.js";

/** 只使用 loopback host candidate，不访问外部 STUN/TURN，也不扫描局域网。 */
function loopbackPeer(): RTCPeerConnection {
  return new RTCPeerConnection({
    iceServers: [],
    iceAdditionalHostAddresses: ["127.0.0.1"],
    iceUseIpv6: false,
  });
}

async function waitForIceGathering(pc: RTCPeerConnection, timeoutMs = 10000): Promise<void> {
  if (pc.iceGatheringState === "complete") return;
  await Promise.race([
    pc.iceGatheringStateChange.watch((state) => state === "complete", timeoutMs),
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error("ICE gathering timed out")), timeoutMs).unref(),
    ),
  ]);
}

async function waitFor<T>(
  read: () => T | undefined,
  message: string,
  timeoutMs = 15000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = read();
    if (value !== undefined) return value;
    if (Date.now() > deadline) throw new Error(`timeout: ${message}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function toBuffer(data: string | Buffer): Buffer {
  return typeof data === "string" ? Buffer.from(data) : data;
}

/** 构造可校验顺序的字节序列。 */
function pattern(length: number): Uint8Array {
  const result = new Uint8Array(length);
  for (let index = 0; index < length; index += 1) {
    result[index] = index % 251;
  }
  return result;
}

type ChannelOptions = Parameters<RTCPeerConnection["createDataChannel"]>[1];

interface ChannelSpec {
  readonly label: string;
  readonly options?: ChannelOptions;
}

/** 建立 offer 并让 Host peer 接受，返回双方通道与 Host 侧回调记录。 */
async function negotiateChannels(specs: ChannelSpec[]) {
  const offerer = loopbackPeer();
  const channels = specs.map((spec) => offerer.createDataChannel(spec.label, spec.options));
  const offer = await offerer.createOffer();
  await offerer.setLocalDescription(offer);
  await waitForIceGathering(offerer);
  const offerSdp = offerer.localDescription?.sdp;
  assert.ok(offerSdp, "offer SDP missing");

  const deliveries: DataChannelTransport[] = [];
  const failures: Error[] = [];
  const serverPeer = await createWeriftPeerFactory()({
    onDataChannel(channel) {
      deliveries.push(channel);
    },
    onFailure(error) {
      failures.push(error);
    },
  });
  const answerSdp = await serverPeer.acceptOffer(offerSdp);
  await offerer.setRemoteDescription({ type: "answer", sdp: answerSdp });
  return { offerer, channels, serverPeer, deliveries, failures };
}

describe("werift DataChannel 真实协商", () => {
  it("两个本机 peer 完成 offer-answer，并可靠有序传输大 payload", async () => {
    const offerer = loopbackPeer();
    const factory = createWeriftPeerFactory();
    let serverPeer: WebRtcPeer | undefined;
    let serverTransport: DataChannelTransport | undefined;
    let offererChannel: RTCDataChannel | undefined;
    let serverSocket: ReturnType<typeof createDataChannelSocket> | undefined;

    try {
      offererChannel = offerer.createDataChannel("zcode-rpc", { ordered: true });
      const offer = await offerer.createOffer();
      await offerer.setLocalDescription(offer);
      await waitForIceGathering(offerer);
      const offerSdp = offerer.localDescription?.sdp;
      assert.ok(offerSdp, "offer SDP missing");

      serverPeer = await factory({
        onDataChannel(channel) {
          serverTransport = channel;
        },
        onFailure() {
          // 测试里连接失败由后续断言/超时暴露。
        },
      });
      const answerSdp = await serverPeer.acceptOffer(offerSdp);
      assert.match(answerSdp, /v=0/);
      assert.match(answerSdp, /^a=setup:(active|passive)$/m);

      await offerer.setRemoteDescription({ type: "answer", sdp: answerSdp });
      await waitFor(
        () => (offererChannel?.readyState === "open" ? true : undefined),
        "offerer data channel open",
      );
      const transport = await waitFor(() => serverTransport, "server data channel");
      serverSocket = createDataChannelSocket(transport);

      // server -> browser：256 KiB，经 DataChannelSocket 16 KiB 分片发送。
      const outgoing = pattern(256 * 1024);
      const receivedByOfferer: Buffer[] = [];
      let offererBytes = 0;
      offererChannel.onmessage = (event) => {
        const chunk = toBuffer(event.data);
        receivedByOfferer.push(chunk);
        offererBytes += chunk.byteLength;
      };
      serverSocket.write(VSBuffer.wrap(outgoing));
      await waitFor(
        () => (offererBytes >= outgoing.byteLength ? true : undefined),
        "offerer received full payload",
      );
      const offererPayload = Buffer.concat(receivedByOfferer);
      assert.equal(offererPayload.byteLength, outgoing.byteLength);
      assert.deepEqual(offererPayload, Buffer.from(outgoing));

      // browser -> server：分多条消息发送，验证顺序与完整性。
      const incoming = pattern(192 * 1024);
      const receivedByServer: Uint8Array[] = [];
      let serverBytes = 0;
      serverSocket.onData((buffer) => {
        receivedByServer.push(buffer.buffer);
        serverBytes += buffer.byteLength;
      });
      const chunkSize = 8 * 1024;
      for (let offset = 0; offset < incoming.byteLength; offset += chunkSize) {
        offererChannel.send(Buffer.from(incoming.subarray(offset, offset + chunkSize)));
      }
      await waitFor(
        () => (serverBytes >= incoming.byteLength ? true : undefined),
        "server received full payload",
      );
      const serverPayload = Buffer.concat(receivedByServer.map((chunk) => Buffer.from(chunk)));
      assert.deepEqual(serverPayload, Buffer.from(incoming));
    } finally {
      serverSocket?.dispose();
      offererChannel?.close();
      serverPeer?.close();
      await offerer.close();
    }
  });

  it("拒绝非可靠有序 zcode-rpc 通道，合法主通道不受影响", async () => {
    const { offerer, channels, serverPeer, deliveries, failures } = await negotiateChannels([
      // 非本协议 label。
      { label: "extra", options: { ordered: true } },
      // 本协议 label，但不可靠有序。
      { label: "zcode-rpc", options: { ordered: false } },
      // 本协议 label，但带自定义子协议。
      { label: "zcode-rpc", options: { protocol: "other", ordered: true } },
      // 本协议 label，但部分可靠。
      { label: "zcode-rpc", options: { maxRetransmits: 3, ordered: true } },
      { label: "zcode-rpc", options: { maxPacketLifeTime: 100, ordered: true } },
      // 唯一合法主通道。
      { label: "zcode-rpc", options: { ordered: true } },
    ]);

    try {
      const mainTransport = await waitFor(() => deliveries[0], "main data channel");
      const mainChannel = channels.at(-1);
      assert.ok(mainChannel);
      await waitFor(
        () => (mainChannel.readyState === "open" ? true : undefined),
        "main data channel open",
      );

      // 非法通道在 Host 侧被就地关闭，不会影响主通道。
      const rejected = channels.slice(0, -1);
      await waitFor(
        () => (rejected.every((channel) => channel.readyState === "closed") ? true : undefined),
        "rejected channels closed",
      );

      assert.equal(deliveries.length, 1);
      assert.equal(failures.length, 0);

      const received: Uint8Array[] = [];
      mainTransport.onMessage((data) => received.push(data));
      mainChannel.send(Buffer.from("still-alive"));
      await waitFor(() => received[0], "main channel payload");
      assert.equal(Buffer.from(received[0] ?? []).toString(), "still-alive");
    } finally {
      serverPeer.close();
      for (const channel of channels) channel.close();
      await offerer.close();
    }
  });

  it("双通道协商：视频通道收发大帧与控制帧，视频关闭后主通道仍可用", async () => {
    const offerer = loopbackPeer();
    const mainChannel = offerer.createDataChannel("zcode-rpc", { ordered: true });
    const videoChannel = offerer.createDataChannel("zcode-phone-video", { ordered: true });

    const onVideo = new Emitter<[number, boolean, Uint8Array]>();
    const onStatus = new Emitter<PhoneConnectStatus>();
    const status: PhoneConnectStatus = {
      state: "running",
      streaming: true,
      stream: { codec: "h264", width: 1080, height: 2400 },
    };
    const openStreamCalls: Array<string | undefined> = [];
    const closeStreamCalls: Array<string | undefined> = [];
    let idrRequests = 0;
    const phoneConnect = {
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

    const mainDeliveries: DataChannelTransport[] = [];
    const videoDeliveries: DataChannelTransport[] = [];
    const failures: Error[] = [];
    let serverPeer: WebRtcPeer | undefined;
    let attachment: ReturnType<typeof attachPhoneConnectVideoChannel> | undefined;
    let mainSocket: ReturnType<typeof createDataChannelSocket> | undefined;

    try {
      const offer = await offerer.createOffer();
      await offerer.setLocalDescription(offer);
      await waitForIceGathering(offerer);
      const offerSdp = offerer.localDescription?.sdp;
      assert.ok(offerSdp, "offer SDP missing");

      serverPeer = await createWeriftPeerFactory()({
        onDataChannel(channel) {
          mainDeliveries.push(channel);
        },
        onVideoDataChannel(channel) {
          videoDeliveries.push(channel);
        },
        onFailure(error) {
          failures.push(error);
        },
      });
      const answerSdp = await serverPeer.acceptOffer(offerSdp);
      await offerer.setRemoteDescription({ type: "answer", sdp: answerSdp });
      await waitFor(
        () =>
          mainChannel.readyState === "open" && videoChannel.readyState === "open"
            ? true
            : undefined,
        "both data channels open",
      );
      const mainTransport = await waitFor(() => mainDeliveries[0], "main transport");
      const videoTransport = await waitFor(() => videoDeliveries[0], "video transport");
      mainSocket = createDataChannelSocket(mainTransport);

      // 浏览器端一侧：主通道双向收发，视频通道装配服务端帧。
      const mainReceived: Uint8Array[] = [];
      mainChannel.onmessage = (event) => {
        mainReceived.push(new Uint8Array(toBuffer(event.data)));
      };
      const videoFrames: AuStreamFrame[] = [];
      const videoAssembler = new AuStreamAssembler();
      videoChannel.onmessage = (event) => {
        videoAssembler.push(toBuffer(event.data), (frame) => videoFrames.push(frame));
      };

      attachment = attachPhoneConnectVideoChannel(videoTransport, {
        getService: () => phoneConnect,
        logger: { info: () => undefined, warn: () => undefined },
      });

      // 控制帧拆成多段跨 DataChannel 消息发送，服务端需完整装配。
      const subscribe = encodePhoneConnectVideoControl({ op: "subscribe" });
      videoChannel.send(Buffer.from(subscribe.subarray(0, 4)));
      videoChannel.send(Buffer.from(subscribe.subarray(4)));
      await waitFor(
        () => (openStreamCalls.length === 1 ? true : undefined),
        "video subscription opened",
      );
      const subscriptionId = openStreamCalls[0];
      assert.ok(subscriptionId);

      // 等待流信息帧到达后发送跨多条消息的关键帧与后续 delta。
      await waitFor(() => videoFrames[0], "meta frame");
      assert.equal(videoFrames[0].kind, AU_KIND_META);
      assert.deepEqual(parsePhoneConnectVideoMeta(videoFrames[0].payload), {
        codec: "h264",
        width: 1080,
        height: 2400,
      });

      const keyframe = pattern(128 * 1024);
      onVideo.fire([7, true, keyframe]);
      onVideo.fire([8, false, new Uint8Array([1, 2, 3])]);
      await waitFor(() => (videoFrames.length >= 3 ? true : undefined), "video frames reassembled");
      assert.equal(videoFrames[1].kind, AU_KIND_VIDEO);
      assert.equal(videoFrames[1].seq, 7);
      assert.equal(videoFrames[1].flags, 1);
      assert.deepEqual(videoFrames[1].payload, keyframe);
      assert.equal(videoFrames[2].kind, AU_KIND_VIDEO);
      assert.equal(videoFrames[2].seq, 8);
      assert.equal(videoFrames[2].flags, 0);
      assert.ok(idrRequests >= 1);

      // 主数据通道同时可用：服务端到浏览器与浏览器到服务端都正常。
      const serverIncoming: Uint8Array[] = [];
      mainTransport.onMessage((data) => serverIncoming.push(data));
      const fromBrowser = Buffer.from("browser-before-video-close");
      mainChannel.send(fromBrowser);
      await waitFor(() => serverIncoming[0], "server received RPC before video close");
      assert.equal(Buffer.from(serverIncoming[0] ?? []).toString(), fromBrowser.toString());

      mainSocket.write(VSBuffer.wrap(new TextEncoder().encode("rpc-before-video-close")));
      await waitFor(
        () => (mainReceived.length >= 1 ? true : undefined),
        "browser received RPC before video close",
      );
      assert.equal(Buffer.from(mainReceived[0] ?? []).toString(), "rpc-before-video-close");

      // 关闭视频通道释放订阅，主通道仍能继续收发。
      videoChannel.close();
      await waitFor(
        () => (closeStreamCalls.length === 1 ? true : undefined),
        "video subscription released",
      );
      assert.equal(closeStreamCalls[0], subscriptionId);
      assert.equal(failures.length, 0);

      mainSocket.write(VSBuffer.wrap(new TextEncoder().encode("rpc-after-video-close")));
      await waitFor(
        () => (mainReceived.length >= 2 ? true : undefined),
        "main channel after close",
      );
      assert.equal(Buffer.from(mainReceived[1] ?? []).toString(), "rpc-after-video-close");

      const afterBrowser = Buffer.from("browser-after-video-close");
      mainChannel.send(afterBrowser);
      await waitFor(() => serverIncoming[1], "server received RPC after video close");
      assert.equal(Buffer.from(serverIncoming[1] ?? []).toString(), afterBrowser.toString());
    } finally {
      mainSocket?.dispose();
      attachment?.close();
      mainChannel.close();
      videoChannel.close();
      serverPeer?.close();
      onVideo.dispose();
      onStatus.dispose();
      await offerer.close();
    }
  });

  it("拒绝非可靠有序 zcode-phone-video 与重复视频通道，合法双通道不受影响", async () => {
    const offerer = loopbackPeer();
    const badProtocol = offerer.createDataChannel("zcode-phone-video", {
      ordered: true,
      protocol: "other",
    });
    const unreliable = offerer.createDataChannel("zcode-phone-video", { ordered: false });
    const validVideo = offerer.createDataChannel("zcode-phone-video", { ordered: true });
    const duplicateVideo = offerer.createDataChannel("zcode-phone-video", { ordered: true });
    const mainChannel = offerer.createDataChannel("zcode-rpc", { ordered: true });
    const mainDeliveries: DataChannelTransport[] = [];
    const videoDeliveries: DataChannelTransport[] = [];
    const failures: Error[] = [];
    let serverPeer: WebRtcPeer | undefined;

    try {
      const offer = await offerer.createOffer();
      await offerer.setLocalDescription(offer);
      await waitForIceGathering(offerer);
      const offerSdp = offerer.localDescription?.sdp;
      assert.ok(offerSdp, "offer SDP missing");
      serverPeer = await createWeriftPeerFactory()({
        onDataChannel(channel) {
          mainDeliveries.push(channel);
        },
        onVideoDataChannel(channel) {
          videoDeliveries.push(channel);
        },
        onFailure(error) {
          failures.push(error);
        },
      });
      const answerSdp = await serverPeer.acceptOffer(offerSdp);
      await offerer.setRemoteDescription({ type: "answer", sdp: answerSdp });
      await waitFor(
        () => (mainChannel.readyState === "open" ? true : undefined),
        "main channel open",
      );

      await waitFor(() => (videoDeliveries[0] ? true : undefined), "valid video delivered");
      await waitFor(
        () =>
          badProtocol.readyState === "closed" &&
          unreliable.readyState === "closed" &&
          duplicateVideo.readyState === "closed"
            ? true
            : undefined,
        "invalid video channels closed",
      );
      assert.equal(videoDeliveries.length, 1);
      assert.equal(mainDeliveries.length, 1);
      assert.equal(failures.length, 0);
      assert.equal(validVideo.readyState, "open");
    } finally {
      for (const channel of [badProtocol, unreliable, validVideo, duplicateVideo, mainChannel]) {
        channel.close();
      }
      serverPeer?.close();
      await offerer.close();
    }
  });

  it("DataChannel 收到字符串帧触发 onError，不按 UTF-8 当作 RPC 字节", async () => {
    const { offerer, channels, serverPeer, deliveries } = await negotiateChannels([
      { label: "zcode-rpc", options: { ordered: true } },
    ]);

    try {
      const transport = await waitFor(() => deliveries[0], "server data channel");
      const messages: Uint8Array[] = [];
      let errors = 0;
      transport.onMessage((data) => messages.push(data));
      transport.onError(() => {
        errors += 1;
      });

      const channel = channels[0];
      assert.ok(channel);
      await waitFor(() => (channel.readyState === "open" ? true : undefined), "data channel open");
      channel.send("text-frame");

      await waitFor(() => (errors > 0 ? true : undefined), "transport error");
      // 文本帧被拒绝，绝不能进入 SocketProtocol。
      assert.equal(messages.length, 0);
    } finally {
      serverPeer.close();
      for (const channel of channels) channel.close();
      await offerer.close();
    }
  });

  it("三通道协商：浏览器预览通道按标签出流，重复预览通道被拒，主通道不受影响", async () => {
    const offerer = loopbackPeer();
    const mainChannel = offerer.createDataChannel("zcode-rpc", { ordered: true });
    const phoneChannel = offerer.createDataChannel("zcode-phone-video", { ordered: true });
    const browserChannel = offerer.createDataChannel("zcode-browser-video", { ordered: true });
    const duplicateBrowser = offerer.createDataChannel("zcode-browser-video", { ordered: true });

    const onVideo = new Emitter<[number, boolean, Uint8Array]>();
    const phoneStatus: PhoneConnectStatus = {
      state: "running",
      streaming: true,
      stream: { codec: "h264", width: 1080, height: 2400 },
    };
    const phoneConnect = {
      getStatus: () => Promise.resolve(phoneStatus),
      openStream: () => Promise.resolve(),
      closeStream: () => Promise.resolve(),
      requestIdr: () => Promise.resolve(),
      onVideo: onVideo.event,
      onDidChangeStatus: () => ({ dispose: () => undefined }),
    } as unknown as IPhoneConnectService;

    const browserControls: string[] = [];
    const browserRuntime = createBrowserPreviewRuntime({
      postControl: (control) => {
        browserControls.push(`${control.op}:${control.target ?? ""}`);
      },
      logger: { info: () => undefined, warn: () => undefined },
    });
    browserRuntime.handleStatus({
      type: HostMessageTypes.BrowserPreviewStatus,
      tabs: [
        { tabId: "tab-1", title: "文档", url: "https://a.example/", active: true },
        { tabId: "tab-2", title: "控制台", url: "https://b.example/", active: false },
      ],
      lastOperatedTabId: "tab-1",
    });

    const mainDeliveries: DataChannelTransport[] = [];
    const phoneDeliveries: DataChannelTransport[] = [];
    const browserDeliveries: DataChannelTransport[] = [];
    const failures: Error[] = [];
    const attachments: Array<{ close(): void }> = [];
    let serverPeer: WebRtcPeer | undefined;

    try {
      const offer = await offerer.createOffer();
      await offerer.setLocalDescription(offer);
      await waitForIceGathering(offerer);
      const offerSdp = offerer.localDescription?.sdp;
      assert.ok(offerSdp, "offer SDP missing");

      serverPeer = await createWeriftPeerFactory()({
        onDataChannel(channel) {
          mainDeliveries.push(channel);
        },
        onVideoDataChannel(channel) {
          attachments.push(
            attachPhoneConnectVideoChannel(channel, {
              getService: () => phoneConnect,
              logger: { info: () => undefined, warn: () => undefined },
            }),
          );
          phoneDeliveries.push(channel);
        },
        onBrowserVideoDataChannel(channel) {
          attachments.push(
            attachBrowserPreviewVideoChannel(channel, {
              runtime: browserRuntime,
              logger: { info: () => undefined, warn: () => undefined },
            }),
          );
          browserDeliveries.push(channel);
        },
        onFailure(error) {
          failures.push(error);
        },
      });
      const answerSdp = await serverPeer.acceptOffer(offerSdp);
      await offerer.setRemoteDescription({ type: "answer", sdp: answerSdp });
      await waitFor(
        () =>
          mainChannel.readyState === "open" &&
          phoneChannel.readyState === "open" &&
          browserChannel.readyState === "open"
            ? true
            : undefined,
        "three data channels open",
      );

      // 重复的浏览器预览通道被就地关闭，合法通道不受影响。
      await waitFor(
        () => (duplicateBrowser.readyState === "closed" ? true : undefined),
        "duplicate browser channel closed",
      );
      assert.equal(browserDeliveries.length, 1);
      assert.equal(failures.length, 0);

      // 浏览器端订阅：显式目标 tab-2，随标签事实订阅并出流。
      const browserFrames: AuStreamFrame[] = [];
      const browserAssembler = new AuStreamAssembler();
      browserChannel.onmessage = (event) => {
        browserAssembler.push(toBuffer(event.data), (frame) => browserFrames.push(frame));
      };
      browserChannel.send(
        Buffer.from(encodePhoneConnectVideoControl({ op: "subscribe", target: "tab-2" })),
      );
      await waitFor(
        () => (browserControls.includes("subscribe:tab-2") ? true : undefined),
        "browser subscription resolved",
      );

      browserRuntime.handleFrame({
        type: HostMessageTypes.BrowserPreviewFrame,
        tabId: "tab-2",
        seq: 3,
        keyframe: true,
        payload: pattern(64 * 1024),
        meta: { codec: "mjpeg", width: 1280, height: 720 },
      });
      await waitFor(
        () => (browserFrames.length >= 2 ? true : undefined),
        "browser meta + keyframe reassembled",
      );
      assert.equal(browserFrames[0].kind, AU_KIND_META);
      assert.deepEqual(parsePhoneConnectVideoMeta(browserFrames[0].payload), {
        codec: "mjpeg",
        width: 1280,
        height: 720,
      });
      assert.equal(browserFrames[1].kind, AU_KIND_VIDEO);
      assert.equal(browserFrames[1].seq, 3);
      assert.equal(browserFrames[1].flags, 1);

      // 主通道同时可用：浏览器预览通道故障面与控制通道完全隔离。
      const mainReceived: Uint8Array[] = [];
      mainChannel.onmessage = (event) => {
        mainReceived.push(new Uint8Array(toBuffer(event.data)));
      };
      const mainTransport = await waitFor(() => mainDeliveries[0], "main transport");
      mainTransport.send(pattern(32 * 1024));
      await waitFor(
        () => (mainReceived.length > 0 ? true : undefined),
        "main channel payload",
      );
      assert.equal(phoneChannel.readyState, "open");
    } finally {
      for (const attachment of attachments) attachment.close();
      browserRuntime.dispose();
      for (const channel of [mainChannel, phoneChannel, browserChannel, duplicateBrowser]) {
        channel.close();
      }
      serverPeer?.close();
      await offerer.close();
    }
  });
});
