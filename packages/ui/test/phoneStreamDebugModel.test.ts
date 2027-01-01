import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
  AUTO_WEB_STREAM_CODEC_PRIORITY,
  CUSTOM_RESOLUTION_PRESET_ID,
  DEFAULT_STREAM_TARGET,
  draftFromTarget,
  draftResolutionPresetId,
  formatMeasured,
  parseStreamDraft,
  presetIdForResolution,
  sameStreamTarget,
  streamCodecCandidates,
} from "../src/phone-connect/phoneStreamDebugModel.js";

test("草稿与目标参数互转：默认 360×800 Web 压缩目标，自定义分辨率识别为自定义档", () => {
  const draft = draftFromTarget(DEFAULT_STREAM_TARGET);
  assert.deepEqual(draft, {
    width: "360",
    height: "800",
    bitrateKbps: "",
    codec: "auto",
    fps: "6",
  });
  assert.deepEqual(DEFAULT_STREAM_TARGET, {
    width: 360,
    height: 800,
    bitrateKbps: 0,
    codec: "auto",
    fps: 6,
  });
  assert.equal(presetIdForResolution(0, 0), "follow");
  assert.equal(presetIdForResolution(1080, 2400), "1080x2400");
  assert.equal(presetIdForResolution(720, 1600), "720x1600");
  assert.equal(presetIdForResolution(700, 1500), CUSTOM_RESOLUTION_PRESET_ID);
  assert.equal(sameStreamTarget(DEFAULT_STREAM_TARGET, { ...DEFAULT_STREAM_TARGET }), true);
  assert.equal(
    sameStreamTarget(DEFAULT_STREAM_TARGET, { ...DEFAULT_STREAM_TARGET, fps: 30 }),
    false,
  );
  assert.equal(draftResolutionPresetId(draft), "360x800");
  assert.equal(
    draftResolutionPresetId({ width: "700", height: "1500" }),
    CUSTOM_RESOLUTION_PRESET_ID,
  );
  assert.equal(
    draftResolutionPresetId({ width: "abc", height: "1500" }),
    CUSTOM_RESOLUTION_PRESET_ID,
  );

  const parsed = parseStreamDraft({
    width: "720",
    height: "1600",
    bitrateKbps: "2000",
    codec: "hevc",
    fps: "30",
  });
  assert.deepEqual(parsed, {
    config: { width: 720, height: 1600, bitrateKbps: 2000, codec: "hevc", fps: 30 },
    errorId: null,
  });
  // 宽高同时为 0 = 保持原始分辨率，仅自定义帧率也合法。
  const follow = parseStreamDraft({
    width: "0",
    height: "0",
    bitrateKbps: "",
    codec: "auto",
    fps: "30",
  });
  assert.deepEqual(follow, {
    config: { width: 0, height: 0, bitrateKbps: 0, codec: "auto", fps: 30 },
    errorId: null,
  });
});

test("校验错误与桌面 Host 规则一致并给出明确错误 key", () => {
  const base = draftFromTarget({
    width: 720,
    height: 1600,
    bitrateKbps: 0,
    codec: "auto",
    fps: 30,
  });
  const check = (patch: Partial<typeof base>, errorId: string) => {
    assert.deepEqual(parseStreamDraft({ ...base, ...patch }).errorId, errorId);
  };
  check({ width: "" }, "phoneStreamDebug.error.integer");
  check({ height: "12.5" }, "phoneStreamDebug.error.integer");
  check({ fps: "abc" }, "phoneStreamDebug.error.integer");
  check({ bitrateKbps: "many" }, "phoneStreamDebug.error.integer");
  check({ width: "0" }, "phoneStreamDebug.error.sizePair");
  check({ height: "0" }, "phoneStreamDebug.error.sizePair");
  check({ width: "239" }, "phoneStreamDebug.error.widthRange");
  check({ width: "2401" }, "phoneStreamDebug.error.widthRange");
  check({ height: "239" }, "phoneStreamDebug.error.heightRange");
  check({ width: "841" }, "phoneStreamDebug.error.even");
  check({ width: "2400", height: "2000" }, "phoneStreamDebug.error.pixels");
  check({ bitrateKbps: "100" }, "phoneStreamDebug.error.bitrateRange");
  check({ bitrateKbps: "20001" }, "phoneStreamDebug.error.bitrateRange");
  check({ fps: "0" }, "phoneStreamDebug.error.fpsRange");
  check({ fps: "61" }, "phoneStreamDebug.error.fpsRange");
  assert.equal(parseStreamDraft({ ...base, fps: "1" }).errorId, null);
  assert.equal(parseStreamDraft({ ...base, fps: "60" }).errorId, null);

  const auto = parseStreamDraft({ ...base, bitrateKbps: "" });
  assert.equal(auto.config?.bitrateKbps, 0);
  const zero = parseStreamDraft({ ...base, bitrateKbps: "0" });
  assert.equal(zero.config?.bitrateKbps, 0);
  assert.equal(formatMeasured(30.04), "30");
  assert.equal(formatMeasured(1141.84), "1141.8");
});

test("Web 压缩编码支持 AV1，自动按 AV1、HEVC、H.264 顺序选择且不使用 VP8", () => {
  const base = draftFromTarget(DEFAULT_STREAM_TARGET);
  assert.deepEqual(AUTO_WEB_STREAM_CODEC_PRIORITY, ["av1", "hevc", "h264"]);
  assert.deepEqual(streamCodecCandidates("auto"), ["av1", "hevc", "h264"]);
  assert.deepEqual(streamCodecCandidates("av1"), ["av1"]);
  assert.deepEqual(streamCodecCandidates("hevc"), ["hevc"]);
  assert.deepEqual(streamCodecCandidates("h264"), ["h264"]);
  const av1 = parseStreamDraft({ ...base, codec: "av1" });
  assert.deepEqual(av1.config, {
    width: 360,
    height: 800,
    bitrateKbps: 0,
    codec: "av1",
    fps: 6,
  });
  assert.equal(
    parseStreamDraft({ ...base, codec: "vp8" as never }).errorId,
    "phoneStreamDebug.error.codec",
  );
  const encoderSource = readFileSync(
    new URL("../src/phone-connect/phoneWebEncoderSelection.ts", import.meta.url),
    "utf8",
  );
  const hookSource = readFileSync(
    new URL("../src/phone-connect/usePhoneWebEncoder.ts", import.meta.url),
    "utf8",
  );
  assert.match(encoderSource, /streamCodecCandidates\(target\.codec\)/);
  assert.match(encoderSource, /av01\.0\.12M\.08/);
  assert.match(hookSource, /createPhoneWebEncoder\(/);
  assert.doesNotMatch(encoderSource, /vp8/i, "Web 压缩编码器不得再使用 VP8");
});
