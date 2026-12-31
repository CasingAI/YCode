import assert from "node:assert/strict";
import test from "node:test";
import {
  AU_HEADER_SIZE,
  AU_KIND_CONTROL,
  AU_KIND_EVENT,
  AU_KIND_META,
  AU_KIND_VIDEO,
  AuStreamAssembler,
  PHONE_CONNECT_VIDEO_CHANNEL_LABEL,
  PHONE_CONNECT_VIDEO_STREAM_PATH,
  encodeAuStreamFrame,
  encodePhoneConnectVideoControl,
  encodePhoneConnectVideoFrame,
  encodePhoneConnectVideoMeta,
  parsePhoneConnectStreamEvent,
  parsePhoneConnectVideoControl,
  parsePhoneConnectVideoMeta,
  type AuStreamFrame,
} from "../src/index.js";

function collectFrames(assembler: AuStreamAssembler, chunks: Uint8Array[]): AuStreamFrame[] {
  const frames: AuStreamFrame[] = [];
  for (const chunk of chunks) {
    assembler.push(chunk, (frame) => frames.push(frame));
  }
  return frames;
}

test("共享协议常量固定", () => {
  assert.equal(AU_HEADER_SIZE, 14);
  assert.equal(AU_KIND_VIDEO, 1);
  assert.equal(AU_KIND_META, 2);
  assert.equal(AU_KIND_CONTROL, 3);
  assert.equal(AU_KIND_EVENT, 4);
  assert.equal(PHONE_CONNECT_VIDEO_STREAM_PATH, "/api/phone-connect/stream");
  assert.equal(PHONE_CONNECT_VIDEO_CHANNEL_LABEL, "zcode-phone-video");
});

test("视频帧信封按小端 seq 与大端长度编码并可往返装配", () => {
  const payload = new Uint8Array([0, 1, 2, 250, 255]);
  const encoded = encodePhoneConnectVideoFrame(0x0102030405, true, payload);
  assert.equal(encoded.byteLength, AU_HEADER_SIZE + payload.byteLength);
  const view = new DataView(encoded.buffer, encoded.byteOffset, AU_HEADER_SIZE);
  assert.equal(view.getUint8(0), AU_KIND_VIDEO);
  assert.equal(view.getUint8(1), 1);
  assert.equal(view.getBigUint64(2, true), 0x0102030405n);
  assert.equal(view.getUint32(10, false), payload.byteLength);
  assert.deepEqual(encoded.slice(AU_HEADER_SIZE), payload);

  const frames = collectFrames(new AuStreamAssembler(), [encoded]);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].kind, AU_KIND_VIDEO);
  assert.equal(frames[0].flags, 1);
  assert.equal(frames[0].seq, 0x0102030405);
  assert.deepEqual(frames[0].payload, payload);
});

test("非关键帧 flags 为 0，且编码会复制 payload", () => {
  const payload = new Uint8Array([7, 8, 9]);
  const encoded = encodePhoneConnectVideoFrame(12, false, payload);
  payload[0] = 99;
  const frames = collectFrames(new AuStreamAssembler(), [encoded]);
  assert.equal(frames[0].flags, 0);
  assert.equal(frames[0].seq, 12);
  assert.deepEqual(frames[0].payload, new Uint8Array([7, 8, 9]));
});

test("流式装配支持任意切片、半帧与连续多帧", () => {
  const framesInput = [
    encodePhoneConnectVideoMeta({ codec: "h264", width: 1080, height: 2400 }),
    encodePhoneConnectVideoFrame(1, true, new Uint8Array(200).fill(3)),
    encodePhoneConnectVideoFrame(2, false, new Uint8Array(17).fill(4)),
  ];
  const stream = new Uint8Array(framesInput.reduce((sum, item) => sum + item.length, 0));
  let offset = 0;
  for (const item of framesInput) {
    stream.set(item, offset);
    offset += item.length;
  }

  for (const sliceSize of [1, 3, 14, 15, 64, 1000]) {
    const assembler = new AuStreamAssembler();
    const frames: AuStreamFrame[] = [];
    for (let i = 0; i < stream.length; i += sliceSize) {
      assembler.push(stream.slice(i, i + sliceSize), (frame) => frames.push(frame));
    }
    assert.equal(frames.length, 3);
    assert.equal(frames[0].kind, AU_KIND_META);
    assert.deepEqual(parsePhoneConnectVideoMeta(frames[0].payload), {
      codec: "h264",
      width: 1080,
      height: 2400,
    });
    assert.equal(frames[1].seq, 1);
    assert.equal(frames[1].flags, 1);
    assert.equal(frames[1].payload.length, 200);
    assert.equal(frames[2].seq, 2);
    assert.equal(frames[2].payload.length, 17);
  }
});

test("半帧等待后续字节，reset 丢弃残留", () => {
  const encoded = encodePhoneConnectVideoFrame(5, true, new Uint8Array([1, 2, 3, 4]));
  const assembler = new AuStreamAssembler();
  const frames: AuStreamFrame[] = [];
  assembler.push(encoded.slice(0, AU_HEADER_SIZE + 2), (frame) => frames.push(frame));
  assert.equal(frames.length, 0);
  assembler.push(encoded.slice(AU_HEADER_SIZE + 2), (frame) => frames.push(frame));
  assert.equal(frames.length, 1);
  assert.deepEqual(frames[0].payload, new Uint8Array([1, 2, 3, 4]));

  assembler.push(encoded.slice(0, 5), () => {});
  assembler.reset();
  assembler.push(encodePhoneConnectVideoFrame(6, false, new Uint8Array([9])), (frame) =>
    frames.push(frame),
  );
  assert.equal(frames.length, 2);
  assert.equal(frames[1].seq, 6);
});

test("空切片不产生帧也不破坏装配", () => {
  const assembler = new AuStreamAssembler();
  const encoded = encodePhoneConnectVideoFrame(1, true, new Uint8Array([1]));
  const frames = collectFrames(assembler, [new Uint8Array(0), encoded, new Uint8Array(0)]);
  assert.equal(frames.length, 1);
});

test("编码校验 seq 与 payload 上限", () => {
  assert.throws(
    () => encodeAuStreamFrame({ kind: 1, seq: -1, payload: new Uint8Array(0) }),
    RangeError,
  );
  assert.throws(
    () => encodeAuStreamFrame({ kind: 1, seq: Number.NaN, payload: new Uint8Array(0) }),
    RangeError,
  );
  assert.throws(
    () => encodeAuStreamFrame({ kind: 1, seq: 2 ** 53, payload: new Uint8Array(0) }),
    RangeError,
  );
  const oversized = { byteLength: 0x1_0000_0000 } as Uint8Array;
  assert.throws(() => encodeAuStreamFrame({ kind: 1, seq: 0, payload: oversized }), RangeError);
});

test("大 payload 编码与装配保持一致", () => {
  const payload = new Uint8Array(1_200_000);
  for (let i = 0; i < payload.length; i += 4093) payload[i] = i & 0xff;
  const encoded = encodePhoneConnectVideoFrame(7, true, payload);
  const assembler = new AuStreamAssembler();
  let received: AuStreamFrame | undefined;
  for (let i = 0; i < encoded.length; i += 4096) {
    assembler.push(encoded.slice(i, i + 4096), (frame) => {
      received = frame;
    });
  }
  assert.ok(received);
  assert.equal(received.payload.length, payload.length);
  assert.deepEqual(received.payload, payload);
});

test("meta 编码与严格解析", () => {
  const encoded = encodePhoneConnectVideoMeta({ codec: "h265", width: 720, height: 1600 });
  const frames = collectFrames(new AuStreamAssembler(), [encoded]);
  assert.equal(frames[0].kind, AU_KIND_META);
  assert.equal(frames[0].seq, 0);
  assert.equal(frames[0].flags, 0);
  assert.deepEqual(parsePhoneConnectVideoMeta(frames[0].payload), {
    codec: "h265",
    width: 720,
    height: 1600,
  });

  const encodeRaw = (raw: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(raw));
  assert.equal(parsePhoneConnectVideoMeta(encodeRaw({ codec: "h264", width: 0 })), null);
  assert.equal(parsePhoneConnectVideoMeta(encodeRaw({ codec: 1, width: 1, height: 1 })), null);
  assert.equal(
    parsePhoneConnectVideoMeta(encodeRaw({ codec: "h264", width: "1", height: 1 })),
    null,
  );
  assert.equal(parsePhoneConnectVideoMeta(encodeRaw(null)), null);
  assert.equal(parsePhoneConnectVideoMeta(new TextEncoder().encode("{")), null);
});

test("控制帧编码与严格解析", () => {
  for (const op of ["subscribe", "unsubscribe"] as const) {
    const frames = collectFrames(new AuStreamAssembler(), [encodePhoneConnectVideoControl({ op })]);
    assert.equal(frames[0].kind, AU_KIND_CONTROL);
    assert.deepEqual(parsePhoneConnectVideoControl(frames[0].payload), { op });
  }
  assert.equal(
    parsePhoneConnectVideoControl(new TextEncoder().encode(JSON.stringify({ op: "other" }))),
    null,
  );
  assert.equal(parsePhoneConnectVideoControl(new TextEncoder().encode("not-json")), null);
  assert.equal(parsePhoneConnectVideoControl(new TextEncoder().encode("null")), null);
});

test("控制帧可选 target 字段：浏览器画面通道携带，手机通道不受影响", () => {
  // 携带目标标签的 subscribe 往返保留 target。
  const withTarget = encodePhoneConnectVideoControl({ op: "subscribe", target: "tab-42" });
  const frames = collectFrames(new AuStreamAssembler(), [withTarget]);
  assert.deepEqual(parsePhoneConnectVideoControl(frames[0].payload), {
    op: "subscribe",
    target: "tab-42",
  });
  // 空 target 视为缺省目标，不进入解析结果。
  const emptyTarget = parsePhoneConnectVideoControl(
    new TextEncoder().encode(JSON.stringify({ op: "subscribe", target: "" })),
  );
  assert.deepEqual(emptyTarget, { op: "subscribe" });
  // 非 target 字段被忽略，解析结果不携带未知字段。
  const unknownField = parsePhoneConnectVideoControl(
    new TextEncoder().encode(JSON.stringify({ op: "subscribe", quality: 99 })),
  );
  assert.deepEqual(unknownField, { op: "subscribe" });
  // 手机通道形态不变：subscribe/unsubscribe 不携带 target。
  for (const op of ["subscribe", "unsubscribe"] as const) {
    const phoneFrames = collectFrames(new AuStreamAssembler(), [
      encodePhoneConnectVideoControl({ op }),
    ]);
    assert.deepEqual(parsePhoneConnectVideoControl(phoneFrames[0].payload), { op });
  }
});

test("指针事件帧解析：daemon JSON 归一为 monoMs", () => {
  const encodeRaw = (raw: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(raw));
  const raw = { type: "pointer", x: 540, y: 1200, client: "sandbox-abc", mono_ms: 12345 };
  const frames = collectFrames(new AuStreamAssembler(), [
    encodeAuStreamFrame({ kind: AU_KIND_EVENT, payload: encodeRaw(raw) }),
  ]);
  assert.equal(frames[0].kind, AU_KIND_EVENT);
  assert.deepEqual(parsePhoneConnectStreamEvent(frames[0].payload), {
    type: "pointer",
    x: 540,
    y: 1200,
    client: "sandbox-abc",
    monoMs: 12345,
  });
  // 必填字段缺失或非法一律拒绝。
  assert.equal(
    parsePhoneConnectStreamEvent(encodeRaw({ type: "pointer", x: 540, client: "c", mono_ms: 1 })),
    null,
  );
  assert.equal(
    parsePhoneConnectStreamEvent(
      encodeRaw({ type: "pointer", x: -1, y: 0, client: "c", mono_ms: 1 }),
    ),
    null,
  );
  assert.equal(
    parsePhoneConnectStreamEvent(
      encodeRaw({ type: "pointer", x: 1.5, y: 0, client: "c", mono_ms: 1 }),
    ),
    null,
  );
});

test("注入动作事件帧解析：坐标可选、text/key/nav 不携带内容", () => {
  const encodeRaw = (raw: unknown): Uint8Array => new TextEncoder().encode(JSON.stringify(raw));
  assert.deepEqual(
    parsePhoneConnectStreamEvent(
      encodeRaw({
        type: "input",
        kind: "swipe",
        x1: 1,
        y1: 2,
        x2: 3,
        y2: 4,
        ms: 250,
        client: "sandbox-abc",
        mono_ms: 9,
      }),
    ),
    {
      type: "input",
      kind: "swipe",
      x1: 1,
      y1: 2,
      x2: 3,
      y2: 4,
      ms: 250,
      client: "sandbox-abc",
      monoMs: 9,
    },
  );
  // tap 带坐标；text 只有 kind（daemon 不广播文本内容）。
  assert.deepEqual(
    parsePhoneConnectStreamEvent(
      encodeRaw({ type: "input", kind: "tap", x: 10, y: 20, client: "c", mono_ms: 1 }),
    ),
    { type: "input", kind: "tap", x: 10, y: 20, client: "c", monoMs: 1 },
  );
  assert.deepEqual(
    parsePhoneConnectStreamEvent(
      encodeRaw({ type: "input", kind: "text", client: "c", mono_ms: 1 }),
    ),
    { type: "input", kind: "text", client: "c", monoMs: 1 },
  );
  // 未知 kind、负数坐标与损坏 JSON 拒绝；未知字段忽略。
  assert.equal(
    parsePhoneConnectStreamEvent(
      encodeRaw({ type: "input", kind: "pinch", client: "c", mono_ms: 1 }),
    ),
    null,
  );
  assert.equal(
    parsePhoneConnectStreamEvent(
      encodeRaw({ type: "input", kind: "tap", x: -5, y: 0, client: "c", mono_ms: 1 }),
    ),
    null,
  );
  assert.equal(parsePhoneConnectStreamEvent(new TextEncoder().encode("{")), null);
  assert.deepEqual(
    parsePhoneConnectStreamEvent(
      encodeRaw({ type: "input", kind: "key", extra: "ignored", client: "c", mono_ms: 1 }),
    ),
    { type: "input", kind: "key", client: "c", monoMs: 1 },
  );
  // client/mono_ms 缺失或类型不对一律拒绝。
  assert.equal(parsePhoneConnectStreamEvent(encodeRaw({ type: "pointer", x: 1, y: 2 })), null);
  assert.equal(
    parsePhoneConnectStreamEvent(encodeRaw({ type: "pointer", x: 1, y: 2, client: 3, mono_ms: 1 })),
    null,
  );
});
