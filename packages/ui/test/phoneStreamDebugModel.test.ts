import assert from "node:assert/strict";
import test from "node:test";
import {
  CUSTOM_RESOLUTION_PRESET_ID,
  DEFAULT_STREAM_TARGET,
  draftFromTarget,
  draftResolutionPresetId,
  formatMeasured,
  parseStreamDraft,
  presetIdForResolution,
  sameStreamTarget,
} from "../src/phone-connect/phoneStreamDebugModel.js";

test("草稿与目标参数互转：默认 360×800 Web 压缩目标，自定义分辨率识别为自定义档", () => {
  const draft = draftFromTarget(DEFAULT_STREAM_TARGET);
  assert.deepEqual(draft, {
    width: "360",
    height: "800",
    bitrateKbps: "",
    codec: "auto",
    fps: "60",
  });
  assert.deepEqual(DEFAULT_STREAM_TARGET, {
    width: 360,
    height: 800,
    bitrateKbps: 0,
    codec: "auto",
    fps: 60,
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
