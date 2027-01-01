import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { DesktopPhoneWebEncoderActivity } from "../src/main/desktopPhoneWebEncoderActivity.js";

function createContents(id: number) {
  let destroyed = false;
  const throttling: boolean[] = [];
  return {
    id,
    isDestroyed: () => destroyed,
    setBackgroundThrottling: (allowed: boolean) => throttling.push(allowed),
    destroy: () => {
      destroyed = true;
    },
    throttling,
  };
}

test("远端观看压缩期间关闭后台节流，订阅归零或窗口销毁后恢复", () => {
  const activity = new DesktopPhoneWebEncoderActivity();
  const contents = createContents(7);
  activity.setActive(contents, true);
  activity.setActive(contents, true);
  assert.deepEqual(contents.throttling, [false]);
  assert.equal(activity.isActive(7), true);

  activity.setActive(contents, false);
  assert.deepEqual(contents.throttling, [false, true]);
  assert.equal(activity.isActive(7), false);

  activity.setActive(contents, true);
  contents.destroy();
  activity.release(7);
  assert.equal(activity.isActive(7), false);
  assert.deepEqual(contents.throttling, [false, true, false]);
});

test("主窗口生命周期与平台桥已接上编码活跃信号", () => {
  const indexSource = readFileSync(new URL("../src/main/index.ts", import.meta.url), "utf8");
  assert.match(indexSource, /function setPhoneWebEncoderActive/);
  assert.match(
    indexSource,
    /render-process-gone", \(\) => \{[\s\S]*?phoneWebEncoderActivity\.release/,
  );
  assert.match(
    indexSource,
    /did-start-navigation", \([^)]*\) => \{[\s\S]*?phoneWebEncoderActivity\.release/,
  );
  const hookSource = readFileSync(
    new URL("../../ui/src/phone-connect/usePhoneWebEncoder.ts", import.meta.url),
    "utf8",
  );
  assert.match(hookSource, /platform\.setPhoneWebEncoderActive\?\.\(active\)/);
  assert.match(hookSource, /setBackgroundActivity\(control\.running\)/);
  assert.match(hookSource, /setBackgroundActivity\(false\)/);
});
